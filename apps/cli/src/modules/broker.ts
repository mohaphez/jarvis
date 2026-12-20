import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";

import {
  openLocalActionsSession,
  type LocalActionsCallOutcome,
  type LocalActionsSession,
  type LocalEvent,
} from "@jarvis/mcp";
import { ModuleStore, type ActiveModule } from "@jarvis/modules";
import type { ModuleManifest } from "@jarvis/sdk";
import { ModuleLauncher } from "@jarvis/security";

/** Exact reviewed identity for one local-actions module server. */
export interface ReviewedModulePin {
  readonly module: string;
  readonly version: string;
  readonly sha256: string;
  readonly capability: string;
  readonly server: string;
  readonly actions: readonly string[];
  readonly fingerprint: string;
}

export interface ModuleBrokerOptions {
  readonly storePath: string;
  readonly profilePath: string;
  readonly pin: ReviewedModulePin;
  /** Current owner permission, separate from transport and module installation. */
  readonly isAllowed: () => boolean;
  readonly onEvent: (event: LocalEvent) => void;
  /** Upper bound for one sandbox process; durable state remains in the private work dir. */
  readonly lifetimeMs?: number;
}

export type BrokerErrorCode = "unavailable" | "missing" | "disabled" | "pin_mismatch" | "capability_not_approved" | "damaged" | "incompatible" | "isolation_unavailable" | "fingerprint_mismatch" | "launch_refused" | "discovery_refused" | "setup_failed";
export type BrokerOpenResult =
  | { readonly ok: true; readonly session: LocalActionsSession }
  | { readonly ok: false; readonly code: BrokerErrorCode };

const WORK_PREFIX = ".module-state-";

/** Private owner-only work directory beside the profile. Never shared with standalone state. */
export async function moduleWorkDirectory(profilePath: string, module: string): Promise<string | null> {
  if (!profilePath.startsWith("/") || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(module)) return null;
  const path = join(`${profilePath}${WORK_PREFIX}${module}`);
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EEXIST")) return null;
  }
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return null;
    return path;
  } catch {
    return null;
  }
}

/**
 * One reviewed local-actions module server owned by the trusted host. The module stays
 * authoritative for state and events; the broker verifies the exact installed pin, launches
 * only through the Linux sandbox with a private work directory, rechecks authority at each
 * call, reconnects to durable state after a process end, and closes on withdrawal.
 */
export class ReviewedModuleBroker {
  readonly #options: ModuleBrokerOptions;
  #store: ModuleStore | undefined;
  #launcher: ModuleLauncher | null | undefined;
  #session: LocalActionsSession | undefined;
  #opening: Promise<BrokerOpenResult> | undefined;
  #closing: Promise<boolean> | undefined;
  #closed = false;
  #retired = false;
  #opened = 0;
  #disposed = false;
  #sessionModuleDirectory: string | undefined;
  #sessionSha256: string | undefined;

  constructor(options: ModuleBrokerOptions) { this.#options = options; }

  /** Increments whenever a fresh sandbox session opens; callers reconcile events on change. */
  get generation(): number { return this.#opened; }
  get hasSession(): boolean { return this.#session !== undefined && !this.#session.ended; }
  get closed(): boolean { return this.#closed; }

  #authority(): boolean {
    if (this.#closed) return false;
    try { return this.#options.isAllowed(); } catch { return false; }
  }

  /** Disk-only installation check; starts no process. */
  async verifyInstallation(): Promise<{ readonly ok: true; readonly active: ActiveModule; readonly manifest: ModuleManifest } | { readonly ok: false; readonly code: BrokerErrorCode }> {
    const pin = this.#options.pin;
    let store: ModuleStore;
    if (this.#store !== undefined) {
      store = this.#store;
      const refreshed = await store.refresh().catch(() => ({ ok: false as const }));
      if (!refreshed.ok) return { ok: false, code: "unavailable" };
    } else {
      const opened = await ModuleStore.open(this.#options.storePath);
      if (!opened.ok) return { ok: false, code: "unavailable" };
      store = opened.value;
      this.#store = store;
    }
    const verified = await store.verify(pin.module);
    if (!verified.ok) {
      const record = store.list().find((entry) => entry.id === pin.module);
      if (record === undefined) return { ok: false, code: "missing" };
      if (record.status === "damaged" || record.status === "incompatible") return { ok: false, code: record.status };
      return { ok: false, code: "unavailable" };
    }
    const record = verified.value;
    if (record.status !== "active" || !record.enabled || record.manifest === null) {
      return { ok: false, code: record.status === "disabled" || !record.enabled ? "disabled" : "damaged" };
    }
    if (record.id !== pin.module || record.version !== pin.version || record.sha256 !== pin.sha256) {
      return { ok: false, code: "pin_mismatch" };
    }
    const capability = record.capabilities.find((entry) => entry.capability.id === pin.capability && entry.capability.kind === "local" && entry.approved);
    if (capability === undefined) return { ok: false, code: "capability_not_approved" };
    const manifest = record.manifest;
    const cap = manifest.capabilities.find((entry) => entry.id === pin.capability);
    const server = manifest.mcpServers.find((entry) => entry.id === pin.server);
    if (cap?.kind !== "local" || server?.transport.type !== "stdio" ||
        server.tools.length !== pin.actions.length ||
        !pin.actions.every((action) => server.tools.some((tool) => tool.name === action && tool.capability === pin.capability)) ||
        !server.tools.every((tool) => pin.actions.includes(tool.name) && tool.capability === pin.capability)) {
      return { ok: false, code: "pin_mismatch" };
    }
    const active = store.snapshot().modules.find((entry) => entry.id === pin.module);
    if (active?.version !== pin.version || active.sha256 !== pin.sha256 || !store.isCurrent(active) || active.signal.aborted) {
      return { ok: false, code: "unavailable" };
    }
    return { ok: true, active, manifest };
  }

  async ensure(): Promise<BrokerOpenResult> {
    if (!this.#authority()) return { ok: false, code: "unavailable" };
    const existing = this.#session;
    if (existing !== undefined && !existing.ended) return { ok: true, session: existing };
    if (this.#opening !== undefined) return this.#opening;
    this.#opening = this.#open();
    try { return await this.#opening; } finally { this.#opening = undefined; }
  }

  async #open(): Promise<BrokerOpenResult> {
    if (!this.#authority()) return { ok: false, code: "unavailable" };
    const pin = this.#options.pin;
    const checked = await this.verifyInstallation().catch(() => ({ ok: false as const, code: "setup_failed" as const }));
    if (!checked.ok) return checked;
    const active = checked.active;
    const manifest = checked.manifest;
    const workDirectory = await moduleWorkDirectory(this.#options.profilePath, pin.module);
    if (workDirectory === null) return { ok: false, code: "setup_failed" };
    if (this.#launcher === undefined) {
      try { this.#launcher = await ModuleLauncher.detect(); } catch { this.#launcher = null; }
    }
    const launcher = this.#launcher;
    if (launcher === null) return { ok: false, code: "isolation_unavailable" };
    if (!this.#authority()) return { ok: false, code: "unavailable" };
    const store = this.#store;
    const live = (): boolean => {
      // During stop(), #closed rejects new broker work but cleanup calls on the existing
      // session stay authorized until pending Jarvis-owned timers are cancelled.
      if (this.#retired || store === undefined || active.signal.aborted) return false;
      return store.snapshot().modules.some((entry) => entry.id === pin.module && entry.signal === active.signal && entry.sha256 === pin.sha256) && store.isCurrent(active);
    };
    const opened = await openLocalActionsSession({
      installation: { manifest, moduleDirectory: active.moduleDirectory },
      server: pin.server,
      approvedCapability: pin.capability,
      launcher,
      workDirectory,
      isCurrent: live,
      signal: active.signal,
      lifetimeMs: this.#options.lifetimeMs ?? 86_700_000,
      onEvent: this.#options.onEvent,
      onEnd: () => { if (this.#session !== undefined) this.#session = undefined; },
    });
    if (!opened.ok) {
      const error = opened.error;
      const code = error.code === "launch_refused" ? "launch_refused"
        : error.code === "fingerprint_mismatch" ? "fingerprint_mismatch"
          : error.code === "discovery_failed" || error.code === "contract_unsupported" || error.code === "side_effect_refused" || error.code === "handshake_failed" || error.code === "unsupported_protocol_version" ? "discovery_refused"
            : error.code === "aborted" || error.code === "authority_unavailable" ? "unavailable" : "setup_failed";
      return { ok: false, code };
    }
    const session = opened.session;
    if (session.fingerprint !== pin.fingerprint) {
      await session.close().catch(() => undefined);
      return { ok: false, code: "fingerprint_mismatch" };
    }
    if (!this.#authority() || this.#closed) {
      await session.close().catch(() => undefined);
      return { ok: false, code: "unavailable" };
    }
    this.#session = session;
    this.#sessionModuleDirectory = active.moduleDirectory;
    this.#sessionSha256 = active.sha256;
    this.#opened++;
    return { ok: true, session };
  }

  async #stillCurrent(session: LocalActionsSession): Promise<boolean> {
    const checked = await this.verifyInstallation().catch(() => ({ ok: false as const, code: "unavailable" as const }));
    if (!checked.ok) {
      await this.disconnect();
      return false;
    }
    if (checked.active.moduleDirectory !== this.#sessionModuleDirectory ||
        checked.active.sha256 !== this.#sessionSha256 || session.ended) {
      await this.disconnect();
      return false;
    }
    return true;
  }

  /**
   * Typed call; authority is checked before opening and again before returning the outcome.
   * Effectful calls revalidate the exact installed pin/approval on disk after a cached session
   * would otherwise be reused, and run `beforeEffect` (host lock/abort/origin/identity guard)
   * immediately before writing to the module.
   */
  async call(
    action: string,
    argumentsValue: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    options: { readonly effect?: boolean; readonly beforeEffect?: () => boolean } = {},
  ): Promise<LocalActionsCallOutcome | { readonly kind: "unauthorized" }> {
    if (!this.#authority()) return { kind: "unauthorized" };
    if (!this.#options.pin.actions.includes(action)) {
      return { kind: "receipt", receipt: { contract: "jarvis.local-actions/1", module: this.#options.pin.module, moduleVersion: this.#options.pin.version, action, accepted: false, state: "refused", code: "unknown_action" } };
    }
    if (options.effect === true) {
      const cached = this.#session;
      if (cached !== undefined && !(await this.#stillCurrent(cached))) return { kind: "not_sent", code: "server_unavailable" };
    }
    const opened = await this.ensure();
    if (!opened.ok) return { kind: "not_sent", code: "server_unavailable" };
    if (options.effect === true && !(await this.#stillCurrent(opened.session))) {
      return { kind: "not_sent", code: "server_unavailable" };
    }
    if (!this.#authority() || signal.aborted) return { kind: "not_sent", code: "server_unavailable" };
    if (options.beforeEffect !== undefined) {
      let allowed = false;
      try { allowed = options.beforeEffect(); } catch { allowed = false; }
      if (!allowed) return { kind: "not_sent", code: "server_unavailable" };
    }
    const outcome = await opened.session.call(action, argumentsValue, signal);
    if (!this.#authority()) return { kind: "unauthorized" };
    return outcome;
  }

  /** Close and drop the sandbox without cancelling durable timers (used on reconnect/expiry). */
  async disconnect(): Promise<void> {
    const session = this.#session;
    this.#session = undefined;
    this.#sessionModuleDirectory = undefined;
    this.#sessionSha256 = undefined;
    if (session !== undefined) await session.close().catch(() => undefined);
  }

  /**
   * Owner withdrawal, lock or shutdown: stop access, let `cancelPending` remove this run's
   * Jarvis-owned pending work while the session is still alive, then close the sandbox. The
   * cleanup never touches standalone state directories.
   */
  stop(cancelPending?: (session: LocalActionsSession, signal: AbortSignal) => Promise<void>): Promise<boolean> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    const session = this.#session;
    this.#session = undefined;
    this.#sessionModuleDirectory = undefined;
    this.#sessionSha256 = undefined;
    this.#closing = (async () => {
      let cleanupOk = true;
      const pending = this.#opening;
      if (pending !== undefined) await pending.catch(() => { cleanupOk = false; });
      const live = this.#session ?? session;
      if (live !== undefined && !live.ended) {
        if (cancelPending !== undefined) {
          const abort = new AbortController();
          const timer = setTimeout(() => { abort.abort(); }, 2500);
          timer.unref();
          try { await cancelPending(live, abort.signal); } catch { cleanupOk = false; }
          clearTimeout(timer);
        }
        const closedCleanly = await live.close().then(() => true, () => false);
        if (!closedCleanly) cleanupOk = false;
      }
      this.#session = undefined;
      this.#store = undefined;
      this.#retired = true;
      this.#disposed = true;
      return cleanupOk;
    })();
    return this.#closing;
  }

  get disposed(): boolean { return this.#disposed; }
}
