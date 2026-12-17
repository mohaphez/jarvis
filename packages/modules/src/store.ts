import { randomBytes } from "node:crypto";
import { mkdir, opendir, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  checkEngineCompatibility,
  ENGINE_VERSION,
  isSafeModulePath,
  isSemanticVersion,
  type McpServerDeclaration,
  type ModuleLimits,
  type ModuleManifest,
  type ModuleSetting,
  type RequestedCapability,
} from "@jarvis/sdk";
import { parseJsonText, validate } from "@jarvis/sdk/validation";
import { z } from "zod";

import { type ArtifactPin, encodeArtifact, readArtifact } from "./artifact.js";
import type { CatalogSource } from "./catalog.js";
import { checkModuleContent, type ModuleContent, type ModuleFile, MODULE_LIMITS, type ModuleMember } from "./content.js";
import {
  listTree,
  lstatOrNull,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_EXECUTABLE_MODE,
  PRIVATE_FILE_MODE,
  privateDirectory,
  privateEntryError,
  readBoundedFile,
  replaceFileAtomically,
  sha256Hex,
  syncDirectory,
  writeNewFile,
} from "./files.js";
import { errnoOf, failure, ioFailure, type Result, success } from "./result.js";

/** Most modules one profile may have installed. */
export const MAX_INSTALLED_MODULES = 32;
const MAX_LISTENERS = 64;
const STATE_FILE = "state.json";
const LOCK_FILE = "lock";
const PACKAGES = "packages";
const STAGING = "staging";
const STATE_VERSION = 1;
const STATE_MAX_BYTES = 4 * 1024 * 1024;
const OWNER_EXECUTE = 0o100;
const SHA256 = /^[0-9a-f]{64}$/;

const sha256 = z.string().regex(SHA256);

const installRequestSchema = z.strictObject({
  module: z.string().max(64),
  version: z.string().refine(isSemanticVersion, { error: "invalid_version" }),
  sha256,
  artifactFile: z.string(),
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("local") }),
    z.strictObject({
      kind: z.literal("catalog"),
      catalogSha256: sha256,
      engine: z.strictObject({
        minimum: z.string().refine(isSemanticVersion, { error: "invalid_version" }),
        below: z.string().refine(isSemanticVersion, { error: "invalid_version" }),
      }),
    }),
  ]),
});

const recordSchema = z.strictObject({
  id: z.string().max(64).refine((id) => isSafeModulePath(id) && !id.includes("/"), { error: "unsafe_path" }),
  version: z.string().refine(isSemanticVersion, { error: "invalid_version" }),
  /** Digest of the installed artifact; also the name of the module's package directory. */
  sha256,
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("local") }),
    z.strictObject({ kind: z.literal("catalog"), catalogSha256: sha256 }),
  ]),
  enabled: z.boolean(),
  /** Capability ids the person approved for exactly this artifact. */
  approvals: z.array(z.string().max(48)).max(32),
  files: z
    .array(
      z.strictObject({
        path: z.string().max(255).refine(isSafeModulePath, { error: "unsafe_path" }),
        size: z.int().min(0).max(MODULE_LIMITS.maxFileBytes),
        sha256,
        executable: z.boolean(),
      }),
    )
    .min(1)
    .max(MODULE_LIMITS.maxFiles),
});

const stateSchema = z
  .strictObject({
    stateVersion: z.literal(STATE_VERSION),
    modules: z.array(recordSchema).max(MAX_INSTALLED_MODULES),
  })
  .refine((state) => new Set(state.modules.map((record) => record.id)).size === state.modules.length, {
    error: "duplicate_id",
  });

type StoreState = z.output<typeof stateSchema>;
type InstalledRecord = StoreState["modules"][number];

export type ModuleSource = InstalledRecord["source"];

/** Install or update from one pinned artifact file. {@link CatalogInstall} satisfies it. */
export interface InstallRequest extends ArtifactPin {
  readonly artifactFile: string;
  readonly source: { readonly kind: "local" } | CatalogSource;
}

/**
 * - `disabled`: installed and verified, not in the active snapshot.
 * - `active`: enabled, verified and compatible; in the active snapshot.
 * - `incompatible`: verified but does not support this engine; never active.
 * - `damaged`: installed files no longer match the verified artifact; never active.
 */
export type ModuleStatus = "disabled" | "active" | "incompatible" | "damaged";

export interface InstalledModule {
  readonly id: string;
  readonly version: string;
  readonly sha256: string;
  readonly source: ModuleSource;
  readonly enabled: boolean;
  readonly status: ModuleStatus;
  /** `null` when the module is damaged: its manifest is no longer trusted. */
  readonly manifest: ModuleManifest | null;
  /** Each requested capability and whether the person approved it for this artifact. */
  readonly capabilities: readonly { readonly capability: RequestedCapability; readonly approved: boolean }[];
}

/** A skill of an active module. `untrustedText` is module-written guidance, never authority. */
export interface ActiveSkill {
  readonly id: string;
  readonly summary: string;
  readonly untrustedText: string;
}

/**
 * One enabled, verified, compatible module as the host may use it. `mcpServers` lists only
 * tools whose capability the person approved; a server without such a tool is left out. The
 * full manifest is deliberately absent, so unapproved tools cannot reach model context.
 * Approval is not a runtime grant: the executor still issues grants and confirmations.
 * `signal` aborts as soon as this entry stops being current (disable, removal, update,
 * revocation, integrity failure); a user must stop then and take a fresh snapshot.
 */
export interface ActiveModule {
  readonly id: string;
  readonly version: string;
  readonly sha256: string;
  readonly name: string;
  readonly summary: string;
  /** Absolute, normalized, owner-only directory holding the installed files. */
  readonly moduleDirectory: string;
  readonly skills: readonly ActiveSkill[];
  readonly approvedCapabilities: readonly RequestedCapability[];
  readonly mcpServers: readonly McpServerDeclaration[];
  readonly settings: readonly ModuleSetting[];
  readonly limits: ModuleLimits;
  readonly signal: AbortSignal;
}

export interface ModuleSnapshot {
  /** Increases on every change to the set of active modules. */
  readonly generation: number;
  readonly modules: readonly ActiveModule[];
}

export interface ModuleStoreOptions {
  /** Engine version used for compatibility checks. Defaults to this SDK's engine. */
  readonly engineVersion?: string;
}

interface Entry {
  readonly record: InstalledRecord;
  readonly content: ModuleContent | null;
  readonly controller: AbortController;
  /** Withdrawn from the snapshot ahead of a pending change. */
  readonly withheld: boolean;
}

/**
 * The private, offline module store of one profile.
 *
 * Layout below the owner-only root: `state.json` (installed records, replaced atomically),
 * `lock` (cross-process mutation lock holding the owner's process id), `packages/<id>/<sha256>/`
 * (immutable extracted files, owner-only) and `staging/` (extraction in progress, removed on
 * recovery). Every mutation runs serialized, under the lock, against freshly read state, and
 * first removes leftovers of interrupted operations.
 *
 * Nothing here downloads, executes module files or grants a runtime permission. Installation
 * and update leave the module disabled with no approvals. Every change that narrows what a
 * module may do aborts the affected snapshot entry synchronously before the change is written.
 */
export class ModuleStore {
  readonly #root: string;
  readonly #engineVersion: string;
  readonly #listeners = new Set<(snapshot: ModuleSnapshot) => void>();
  #entries = new Map<string, Entry>();
  #snapshot: ModuleSnapshot = Object.freeze({ generation: 0, modules: Object.freeze([]) });
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(root: string, engineVersion: string) {
    this.#root = root;
    this.#engineVersion = engineVersion;
  }

  /**
   * Open or create the store at `root`, an absolute physical path (no symbolic links) whose
   * ancestors only the current user or root can modify. Recovers interrupted operations and
   * verifies every installed module before returning.
   */
  static async open(root: string, options: ModuleStoreOptions = {}): Promise<Result<ModuleStore>> {
    const engineVersion = options.engineVersion ?? ENGINE_VERSION;
    if (!isSemanticVersion(engineVersion)) {
      return failure("incompatible_engine");
    }
    const directory = await privateDirectory(root, "create");
    if (!directory.ok) {
      return directory;
    }
    for (const name of [PACKAGES, STAGING]) {
      const child = await privateDirectory(join(root, name), "create");
      if (!child.ok) {
        return child;
      }
    }
    const store = new ModuleStore(root, engineVersion);
    const loaded = await store.refresh();
    return loaded.ok ? success(store) : loaded;
  }

  // Reading ---------------------------------------------------------------------------------

  /** The current active modules. Synchronous, never touches disk or a catalog. */
  snapshot(): ModuleSnapshot {
    return this.#snapshot;
  }

  /** Whether `module` is still the current entry for its id. */
  isCurrent(module: ActiveModule): boolean {
    const entry = this.#entries.get(module.id);
    return entry !== undefined && !entry.withheld && entry.controller.signal === module.signal && !module.signal.aborted;
  }

  /**
   * Call `listener` synchronously with every new snapshot, including the invalidation that
   * precedes a disable, removal, update or revocation. Returns the unsubscribe function.
   */
  subscribe(listener: (snapshot: ModuleSnapshot) => void): Result<() => void> {
    if (this.#listeners.size >= MAX_LISTENERS) {
      return failure("capacity");
    }
    this.#listeners.add(listener);
    return success(() => this.#listeners.delete(listener));
  }

  list(): readonly InstalledModule[] {
    return [...this.#entries.values()].map((entry) => this.#describe(entry)).sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  // Mutations -------------------------------------------------------------------------------

  /** Re-read state written by another process and re-verify every installed module. */
  refresh(): Promise<Result<readonly InstalledModule[]>> {
    return this.#exclusive(async (state) => {
      await this.#apply(state, () => true);
      return success(this.list());
    });
  }

  /** Re-verify one module's installed files. A mismatch withdraws it and reports `damaged`. */
  verify(id: string): Promise<Result<InstalledModule>> {
    return this.#exclusive(async (state) => {
      if (!this.#entries.has(id)) {
        return failure("not_installed");
      }
      await this.#apply(state, (candidate) => candidate === id);
      return this.#describeId(id);
    });
  }

  /** Install a pinned artifact, disabled and without approvals. */
  install(input: InstallRequest): Promise<Result<InstalledModule>> {
    const parsed = validate(installRequestSchema, input);
    if (!parsed.ok) {
      return Promise.resolve(failure("invalid_artifact", { issues: parsed.issues }));
    }
    const request = parsed.value;
    return this.#exclusive(async (state) => {
      if (state.modules.some((record) => record.id === request.module)) {
        return failure("already_installed");
      }
      if (state.modules.length >= MAX_INSTALLED_MODULES) {
        return failure("capacity");
      }
      const staged = await this.#stage(request);
      if (!staged.ok) {
        return staged;
      }
      const next: StoreState = { stateVersion: STATE_VERSION, modules: [...state.modules, staged.value] };
      const written = await this.#writeState(next);
      if (!written.ok) {
        return written;
      }
      await this.#apply(next, () => false);
      return this.#describeId(request.module);
    });
  }

  /**
   * Replace an installed module with another pinned version (newer or older, for rollback).
   * The new artifact is verified and extracted first; any failure leaves the current install,
   * its approvals and its snapshot entry untouched. On success the module is disabled and
   * every approval is cleared: changed content needs a fresh enable and fresh approvals.
   */
  update(input: InstallRequest): Promise<Result<InstalledModule>> {
    const parsed = validate(installRequestSchema, input);
    if (!parsed.ok) {
      return Promise.resolve(failure("invalid_artifact", { issues: parsed.issues }));
    }
    const request = parsed.value;
    return this.#exclusive(async (state) => {
      const current = state.modules.find((record) => record.id === request.module);
      if (current === undefined) {
        return failure("not_installed");
      }
      if (current.version === request.version || current.sha256 === request.sha256) {
        return failure("same_version");
      }
      const staged = await this.#stage(request);
      if (!staged.ok) {
        return staged;
      }
      const next = replaceRecord(state, staged.value);
      this.#withhold(request.module);
      const written = await this.#writeState(next);
      if (!written.ok) {
        return written;
      }
      await this.#removePackage(current);
      await this.#apply(next, () => false);
      return this.#describeId(request.module);
    });
  }

  /** Verify the installed files and compatibility, then add the module's skills to the snapshot. */
  enable(id: string): Promise<Result<InstalledModule>> {
    return this.#exclusive(async (state) => {
      const record = state.modules.find((candidate) => candidate.id === id);
      if (record === undefined) {
        return failure("not_installed");
      }
      const content = await this.#verifyRecord(record);
      if (!content.ok) {
        await this.#apply(state, (candidate) => candidate === id);
        return content;
      }
      if (!checkEngineCompatibility(content.value.manifest, this.#engineVersion).compatible) {
        return failure("incompatible_engine");
      }
      const next = replaceRecord(state, { ...record, enabled: true });
      const written = await this.#writeState(next);
      if (!written.ok) {
        return written;
      }
      await this.#apply(next, () => false);
      return this.#describeId(id);
    });
  }

  /** Withdraw the module from the snapshot, aborting current users, then record it disabled. */
  disable(id: string): Promise<Result<InstalledModule>> {
    return this.#exclusive(async (state) => {
      const record = state.modules.find((candidate) => candidate.id === id);
      if (record === undefined) {
        return failure("not_installed");
      }
      return this.#narrow(replaceRecord(state, { ...record, enabled: false }), id);
    });
  }

  /** Withdraw and abort the module's users, forget it, then delete its files. */
  remove(id: string): Promise<Result<void>> {
    return this.#exclusive(async (state) => {
      const record = state.modules.find((candidate) => candidate.id === id);
      if (record === undefined) {
        return failure("not_installed");
      }
      const next: StoreState = { stateVersion: STATE_VERSION, modules: state.modules.filter((candidate) => candidate !== record) };
      const narrowed = await this.#narrow(next, id);
      if (!narrowed.ok && narrowed.error.code !== "not_installed") {
        return narrowed;
      }
      // Every version directory of a removed module goes; a failure is cleaned up by recovery.
      await rm(join(this.#root, PACKAGES, record.id), { recursive: true, force: true }).catch(() => undefined);
      return success(undefined);
    });
  }

  /**
   * Record the person's approval of one requested capability. `sha256` must be the artifact
   * digest the approving interface displayed, so an approval never carries over to content the
   * person did not see. Approval lets the module's tools appear in the snapshot; it is not a
   * runtime grant.
   */
  approve(id: string, capability: string, sha256: string): Promise<Result<InstalledModule>> {
    return this.#exclusive(async (state) => {
      await this.#apply(state, (candidate) => candidate === id);
      const record = state.modules.find((candidate) => candidate.id === id);
      const entry = this.#entries.get(id);
      if (record === undefined || entry === undefined) {
        return failure("not_installed");
      }
      if (record.sha256 !== sha256) {
        return failure("stale_approval");
      }
      if (entry.content === null) {
        return failure("integrity_failed");
      }
      if (!entry.content.manifest.capabilities.some((item) => item.id === capability)) {
        return failure("unknown_capability");
      }
      if (record.approvals.includes(capability)) {
        return this.#describeId(id);
      }
      const next = replaceRecord(state, { ...record, approvals: [...record.approvals, capability] });
      const written = await this.#writeState(next);
      if (!written.ok) {
        return written;
      }
      await this.#apply(next, () => false);
      return this.#describeId(id);
    });
  }

  /** Withdraw a capability approval. Current users of the module are aborted first. */
  revoke(id: string, capability: string): Promise<Result<InstalledModule>> {
    return this.#exclusive(async (state) => {
      const record = state.modules.find((candidate) => candidate.id === id);
      if (record === undefined) {
        return failure("not_installed");
      }
      if (!record.approvals.includes(capability)) {
        return this.#describeId(id);
      }
      const next = replaceRecord(state, { ...record, approvals: record.approvals.filter((item) => item !== capability) });
      return this.#narrow(next, id);
    });
  }

  // Internals -------------------------------------------------------------------------------

  /** Withhold `id` synchronously, write `next`, and on a failed write restore the disk state. */
  async #narrow(next: StoreState, id: string): Promise<Result<InstalledModule>> {
    this.#withhold(id);
    const written = await this.#writeState(next);
    if (!written.ok) {
      return written;
    }
    await this.#apply(next, () => false);
    return this.#describeId(id);
  }

  /** Serialize within this process, then across processes with the lock file. */
  #exclusive<T>(operation: (state: StoreState) => Promise<Result<T>>): Promise<Result<T>> {
    const run = this.#queue.then(async (): Promise<Result<T>> => {
      for (const directory of [this.#root, join(this.#root, PACKAGES), join(this.#root, STAGING)]) {
        const checked = await privateDirectory(directory, "inspect");
        if (!checked.ok) {
          this.#invalidateAll();
          return checked;
        }
      }
      const release = await acquireLock(this.#root);
      if (!release.ok) {
        return release;
      }
      try {
        const state = await this.#readState();
        if (!state.ok) {
          this.#invalidateAll();
          return state;
        }
        const recovered = await this.#recover(state.value);
        if (!recovered.ok) {
          this.#invalidateAll();
          return recovered;
        }
        // Another process may have changed the store: changed modules are invalidated first.
        await this.#apply(state.value, () => false);
        return await operation(state.value);
      } catch (error) {
        this.#invalidateAll();
        return ioFailure(error);
      } finally {
        await release.value();
      }
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #readState(): Promise<Result<StoreState>> {
    const read = await readBoundedFile(join(this.#root, STATE_FILE), STATE_MAX_BYTES);
    if (!read.ok) {
      return read.error.code === "not_found" ? success({ stateVersion: STATE_VERSION, modules: [] }) : read;
    }
    const uid = process.getuid?.() ?? -1;
    const ownership = privateEntryError(read.value.stats, uid);
    if (ownership !== null) {
      return { ok: false, error: ownership };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(read.value.bytes);
    } catch {
      return failure("state_corrupt");
    }
    const json = parseJsonText(text, STATE_MAX_BYTES);
    const parsed = json.ok ? validate(stateSchema, json.value) : json;
    return parsed.ok ? success(parsed.value) : failure("state_corrupt", { issues: parsed.issues });
  }

  async #writeState(state: StoreState): Promise<Result<void>> {
    try {
      await replaceFileAtomically(this.#root, STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
      return success(undefined);
    } catch (error) {
      const readback = await this.#readState();
      if (readback.ok && JSON.stringify(readback.value) === JSON.stringify(state)) {
        return success(undefined);
      }
      if (readback.ok) {
        await this.#apply(readback.value, () => true);
      } else {
        this.#invalidateAll();
      }
      return ioFailure(error);
    }
  }

  /**
   * Remove what interrupted operations left behind: staging directories, temporary state
   * files and package directories no record references.
   */
  async #recover(state: StoreState): Promise<Result<void>> {
    const referenced = new Map(state.modules.map((record) => [record.id, record.sha256]));
    for (const name of await childNames(join(this.#root, STAGING))) {
      await rm(join(this.#root, STAGING, name), { recursive: true, force: true });
    }
    for (const name of await childNames(this.#root)) {
      if (name.startsWith(`.${STATE_FILE}.`) && name.endsWith(".tmp")) {
        await unlink(join(this.#root, name)).catch(() => undefined);
      }
    }
    const packages = join(this.#root, PACKAGES);
    for (const id of await childNames(packages)) {
      const keep = referenced.get(id);
      if (keep === undefined) {
        await rm(join(packages, id), { recursive: true, force: true });
        continue;
      }
      const directory = await privateDirectory(join(packages, id), "inspect");
      if (!directory.ok) {
        return directory;
      }
      for (const name of await childNames(join(packages, id))) {
        if (name !== keep) {
          await rm(join(packages, id, name), { recursive: true, force: true });
        }
      }
    }
    return success(undefined);
  }

  /** Verify a pinned artifact and extract it into its package directory. */
  async #stage(request: InstallRequest): Promise<Result<InstalledRecord>> {
    const artifact = await readArtifact(request.artifactFile, request);
    if (!artifact.ok) {
      return artifact;
    }
    const { manifest } = artifact.value.content;
    if (
      request.source.kind === "catalog" &&
      (manifest.engine.minimum !== request.source.engine.minimum || manifest.engine.below !== request.source.engine.below)
    ) {
      return failure("identity_mismatch");
    }
    if (!checkEngineCompatibility(manifest, this.#engineVersion).compatible) {
      return failure("incompatible_engine");
    }
    const record: InstalledRecord = {
      id: manifest.id,
      version: manifest.version,
      sha256: artifact.value.sha256,
      source: request.source.kind === "catalog" ? { kind: "catalog", catalogSha256: request.source.catalogSha256 } : { kind: "local" },
      enabled: false,
      approvals: [],
      files: artifact.value.content.files.map((file) => ({ ...file })),
    };
    const extracted = await this.#extract(record, artifact.value.members);
    if (!extracted.ok) {
      return extracted;
    }
    const readback = await this.#verifyRecord(record);
    if (!readback.ok) {
      await this.#removePackage(record);
      return readback;
    }
    return success(record);
  }

  async #extract(record: InstalledRecord, members: readonly ModuleMember[]): Promise<Result<void>> {
    const staging = join(this.#root, STAGING, randomBytes(12).toString("hex"));
    const parent = join(this.#root, PACKAGES, record.id);
    const destination = this.#packageDirectory(record);
    try {
      await mkdir(staging, { mode: PRIVATE_DIRECTORY_MODE });
      const directories = new Set<string>();
      for (const member of members) {
        const target = join(staging, member.path);
        const directory = dirname(target);
        if (!directories.has(directory) && directory !== staging) {
          await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
          directories.add(directory);
        }
        await writeNewFile(target, member.bytes, member.executable ? PRIVATE_EXECUTABLE_MODE : PRIVATE_FILE_MODE);
      }
      for (const directory of directories) {
        await syncDirectory(directory);
      }
      await syncDirectory(staging);
      try {
        await mkdir(parent, { mode: PRIVATE_DIRECTORY_MODE });
      } catch (error) {
        if (errnoOf(error) !== "EEXIST") {
          throw error;
        }
      }
      const verifiedParent = await privateDirectory(parent, "inspect");
      if (!verifiedParent.ok) {
        await rm(staging, { recursive: true, force: true });
        return verifiedParent;
      }
      await rename(staging, destination);
      await syncDirectory(parent);
      return success(undefined);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      return ioFailure(error);
    }
  }

  async #removePackage(record: InstalledRecord): Promise<void> {
    // A failure leaves an unreferenced directory that the next recovery removes.
    await rm(this.#packageDirectory(record), { recursive: true, force: true }).catch(() => undefined);
  }

  #packageDirectory(record: InstalledRecord): string {
    return join(this.#root, PACKAGES, record.id, record.sha256);
  }

  /**
   * Check the installed files against the record: exactly the recorded files, regular, owned
   * by this user, inaccessible to others, the recorded execute bit, size and digest. Then
   * validate the content again from those bytes, so the manifest and skills come only from
   * verified files.
   */
  async #verifyRecord(record: InstalledRecord): Promise<Result<ModuleContent>> {
    const directory = this.#packageDirectory(record);
    const root = await privateDirectory(directory, "inspect");
    if (!root.ok) {
      return failure("integrity_failed");
    }
    const tree = await listTree(directory, {
      skipHidden: false,
      maxFiles: MODULE_LIMITS.maxFiles,
      maxEntries: MODULE_LIMITS.maxEntries,
      maxFileBytes: MODULE_LIMITS.maxFileBytes,
      maxTotalBytes: MODULE_LIMITS.maxUnpackedBytes,
    });
    if (!tree.ok || tree.value.length !== record.files.length) {
      return failure("integrity_failed");
    }
    const uid = process.getuid?.() ?? -1;
    const checkedDirectories = new Set<string>();
    const members: ModuleMember[] = [];
    for (const [index, entry] of tree.value.entries()) {
      const expected: ModuleFile | undefined = record.files[index];
      if (
        expected?.path !== entry.path ||
        expected.size !== entry.stats.size ||
        expected.executable !== ((entry.stats.mode & OWNER_EXECUTE) !== 0) ||
        privateEntryError(entry.stats, uid) !== null ||
        !(await privateParents(directory, entry.path, uid, checkedDirectories))
      ) {
        return failure("integrity_failed", { path: entry.path });
      }
      const read = await readBoundedFile(entry.absolute, expected.size);
      if (
        !read.ok ||
        read.value.stats.dev !== entry.stats.dev ||
        read.value.stats.ino !== entry.stats.ino ||
        privateEntryError(read.value.stats, uid) !== null ||
        read.value.stats.mode !== entry.stats.mode ||
        sha256Hex(read.value.bytes) !== expected.sha256
      ) {
        return failure("integrity_failed", { path: entry.path });
      }
      members.push({ path: entry.path, executable: expected.executable, bytes: read.value.bytes });
    }
    const content = checkModuleContent(members);
    if (!content.ok || content.value.manifest.id !== record.id || content.value.manifest.version !== record.version) {
      return failure("integrity_failed");
    }
    if (sha256Hex(Buffer.from(encodeArtifact(content.value, members), "utf8")) !== record.sha256) {
      return failure("integrity_failed");
    }
    return content;
  }

  /**
   * Bring the in-memory entries in line with `state`. Entries whose record changed, that were
   * withheld, or whose re-verification (`reverify`) failed get a new abort controller and the
   * old one is aborted; unchanged entries keep theirs, so current users stay valid.
   */
  async #apply(state: StoreState, reverify: (id: string) => boolean): Promise<void> {
    const next = new Map<string, Entry>();
    let changed = false;
    for (const record of state.modules) {
      const current = this.#entries.get(record.id);
      const sameRecord = current !== undefined && JSON.stringify(current.record) === JSON.stringify(record);
      const sameContent = current?.content != null && current.record.sha256 === record.sha256;
      let content = sameContent ? current.content : null;
      if (!sameContent || reverify(record.id)) {
        const verified = await this.#verifyRecord(record);
        content = verified.ok ? verified.value : null;
      }
      if (current !== undefined && sameRecord && !current.withheld && content !== null && current.content !== null) {
        next.set(record.id, current);
        continue;
      }
      current?.controller.abort();
      next.set(record.id, { record, content, controller: new AbortController(), withheld: false });
      changed = true;
    }
    for (const [id, entry] of this.#entries) {
      if (!next.has(id)) {
        entry.controller.abort();
        changed = true;
      }
    }
    this.#entries = next;
    if (changed) {
      this.#publish();
    }
  }

  /** Synchronously withdraw `id` from the snapshot and abort its users. */
  #withhold(id: string): void {
    const entry = this.#entries.get(id);
    if (entry === undefined || entry.withheld) {
      return;
    }
    entry.controller.abort();
    this.#entries.set(id, { ...entry, withheld: true });
    this.#publish();
  }

  #invalidateAll(): void {
    for (const [id, entry] of this.#entries) {
      entry.controller.abort();
      this.#entries.set(id, { ...entry, withheld: true });
    }
    this.#publish();
  }

  #publish(): void {
    const modules: ActiveModule[] = [];
    for (const entry of this.#entries.values()) {
      const active = this.#activeModule(entry);
      if (active !== null) {
        modules.push(active);
      }
    }
    modules.sort((a, b) => (a.id < b.id ? -1 : 1));
    this.#snapshot = Object.freeze({ generation: this.#snapshot.generation + 1, modules: Object.freeze(modules) });
    for (const listener of this.#listeners) {
      try {
        listener(this.#snapshot);
      } catch {
        // A failing listener must not stop invalidation of the others.
      }
    }
  }

  #activeModule(entry: Entry): ActiveModule | null {
    const { record, content } = entry;
    if (!record.enabled || entry.withheld || content === null || entry.controller.signal.aborted) {
      return null;
    }
    const { manifest } = content;
    if (!checkEngineCompatibility(manifest, this.#engineVersion).compatible) {
      return null;
    }
    const approved = manifest.capabilities.filter((capability) => record.approvals.includes(capability.id));
    const approvedIds = new Set(approved.map((capability) => capability.id));
    // Frozen at runtime like the manifest they come from; the SDK types arrays as mutable.
    const mcpServers = manifest.mcpServers
      .map((server) => ({ ...server, tools: Object.freeze(server.tools.filter((tool) => approvedIds.has(tool.capability))) as McpServerDeclaration["tools"] }))
      .filter((server) => server.tools.length > 0)
      .map((server) => Object.freeze(server));
    const skills = manifest.skills.map((skill) =>
      Object.freeze({ id: skill.id, summary: skill.summary, untrustedText: content.skills.get(skill.id) ?? "" }),
    );
    return Object.freeze({
      id: record.id,
      version: record.version,
      sha256: record.sha256,
      name: manifest.name,
      summary: manifest.summary,
      moduleDirectory: this.#packageDirectory(record),
      skills: Object.freeze(skills),
      approvedCapabilities: Object.freeze(approved),
      mcpServers: Object.freeze(mcpServers),
      settings: manifest.settings,
      limits: manifest.limits,
      signal: entry.controller.signal,
    });
  }

  #describeId(id: string): Result<InstalledModule> {
    const entry = this.#entries.get(id);
    return entry === undefined ? failure("not_installed") : success(this.#describe(entry));
  }

  #describe(entry: Entry): InstalledModule {
    const { record, content } = entry;
    const manifest = content?.manifest ?? null;
    let status: ModuleStatus;
    if (manifest === null) {
      status = "damaged";
    } else if (!checkEngineCompatibility(manifest, this.#engineVersion).compatible) {
      status = "incompatible";
    } else {
      status = record.enabled && !entry.withheld ? "active" : "disabled";
    }
    return Object.freeze({
      id: record.id,
      version: record.version,
      sha256: record.sha256,
      source: Object.freeze({ ...record.source }),
      enabled: record.enabled,
      status,
      manifest,
      capabilities: Object.freeze(
        (manifest?.capabilities ?? []).map((capability) =>
          Object.freeze({ capability, approved: record.approvals.includes(capability.id) }),
        ),
      ),
    });
  }
}

function replaceRecord(state: StoreState, record: InstalledRecord): StoreState {
  return {
    stateVersion: STATE_VERSION,
    modules: state.modules.map((candidate) => (candidate.id === record.id ? record : candidate)),
  };
}

async function privateParents(root: string, path: string, uid: number, checked: Set<string>): Promise<boolean> {
  let slash = path.indexOf("/");
  while (slash !== -1) {
    const directory = path.slice(0, slash);
    if (!checked.has(directory)) {
      const stats = await lstatOrNull(join(root, directory));
      if (stats === null || typeof stats === "string" || !stats.isDirectory() || privateEntryError(stats, uid) !== null) {
        return false;
      }
      checked.add(directory);
    }
    slash = path.indexOf("/", slash + 1);
  }
  return true;
}

/** Names directly inside `directory`, bounded; refuse unreadable or oversized directories. */
async function childNames(directory: string): Promise<string[]> {
  const names: string[] = [];
  const listing = await opendir(directory);
  for await (const entry of listing) {
    names.push(entry.name);
    if (names.length > MAX_INSTALLED_MODULES * 8) {
      throw new Error("directory_capacity");
    }
  }
  return names;
}

/**
 * Take the store's cross-process lock: a file created exclusively, holding this process id.
 * Existing locks always refuse with `busy`. Recovery after a crash requires an owner to
 * remove the lock while every store user is stopped; automatic takeover has an unlink race.
 */
async function acquireLock(root: string): Promise<Result<() => Promise<void>>> {
  const path = join(root, LOCK_FILE);
  try {
    await writeNewFile(path, `${String(process.pid)}\n`, PRIVATE_FILE_MODE);
    return success(() => unlink(path).catch(() => undefined));
  } catch (error) {
    return errnoOf(error) === "EEXIST" ? failure("busy") : ioFailure(error);
  }
}
