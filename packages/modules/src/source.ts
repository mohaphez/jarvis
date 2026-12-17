import { mkdir, opendir } from "node:fs/promises";
import { join } from "node:path";

import {
  type Compatibility,
  checkEngineCompatibility,
  ENGINE_VERSION,
  isSemanticVersion,
  MANIFEST_VERSION,
  type ModuleManifest,
  parseModuleManifest,
} from "@jarvis/sdk";

import { checkModuleContent, MANIFEST_FILE, type ModuleContent, MODULE_LIMITS, type ModuleMember } from "./content.js";
import { isNormalizedAbsolute, listTree, lstatOrNull, readBoundedFile, writeNewFile } from "./files.js";
import { errnoOf, failure, ioFailure, type Result, success } from "./result.js";

const SOURCE_DIRECTORY_MODE = 0o755;
const SOURCE_FILE_MODE = 0o644;
const SCAFFOLD_SKILL = "skills/overview.md";

export interface SourceModule {
  readonly content: ModuleContent;
  readonly members: readonly ModuleMember[];
}

export interface SourceReport {
  readonly manifest: ModuleManifest;
  readonly files: ModuleContent["files"];
  /** Compatibility with this engine. Installation refuses an incompatible module. */
  readonly compatibility: Compatibility;
}

/**
 * Read a developer module directory with the bounds and checks installation applies. Entries
 * whose name starts with `.` (such as `.git`) are left out at every level; every other entry
 * must be a regular file or directory with a portable name. A file counts as executable when
 * any execute bit is set. Nothing in the directory is run.
 */
export async function readSourceModule(directory: string): Promise<Result<SourceModule>> {
  if (!isNormalizedAbsolute(directory)) {
    return failure("relative_path");
  }
  const root = await lstatOrNull(directory);
  if (root === null) {
    return failure("not_found");
  }
  if (typeof root === "string") {
    return failure("io_error", { errno: root });
  }
  if (root.isSymbolicLink()) {
    return failure("symlink");
  }
  if (!root.isDirectory()) {
    return failure("not_directory");
  }
  const tree = await listTree(directory, {
    skipHidden: true,
    maxFiles: MODULE_LIMITS.maxFiles,
    maxEntries: MODULE_LIMITS.maxEntries,
    maxFileBytes: MODULE_LIMITS.maxFileBytes,
    maxTotalBytes: MODULE_LIMITS.maxUnpackedBytes,
  });
  if (!tree.ok) {
    return tree;
  }
  const members: ModuleMember[] = [];
  for (const entry of tree.value) {
    // A file replaced by a link or resized after listing is refused here.
    const read = await readBoundedFile(entry.absolute, MODULE_LIMITS.maxFileBytes);
    if (!read.ok) {
      return failure(read.error.code, { path: entry.path });
    }
    if (read.value.bytes.length !== entry.stats.size) {
      return failure("integrity_failed", { path: entry.path });
    }
    members.push({ path: entry.path, executable: entry.executable, bytes: read.value.bytes });
  }
  const content = checkModuleContent(members);
  return content.ok ? success({ content: content.value, members }) : content;
}

/** Validate a developer module directory and report its manifest, files and compatibility. */
export async function validateModuleDirectory(
  directory: string,
  engineVersion: string = ENGINE_VERSION,
): Promise<Result<SourceReport>> {
  if (!isSemanticVersion(engineVersion)) {
    return failure("incompatible_engine");
  }
  const source = await readSourceModule(directory);
  if (!source.ok) {
    return source;
  }
  const { manifest, files } = source.value.content;
  return success({ manifest, files, compatibility: checkEngineCompatibility(manifest, engineVersion) });
}

export interface ScaffoldRequest {
  /** Module id, for example `example.timer`. */
  readonly id: string;
  readonly name: string;
  readonly summary: string;
}

/**
 * Create a minimal skill-only module in `directory`, which must be missing or empty. It
 * requests no capability, starts no server and supports this engine's release line. The
 * result passes {@link validateModuleDirectory} unchanged.
 */
export async function scaffoldModule(directory: string, request: ScaffoldRequest): Promise<Result<ModuleManifest>> {
  if (!isNormalizedAbsolute(directory)) {
    return failure("relative_path");
  }
  const manifest = parseModuleManifest({
    manifestVersion: MANIFEST_VERSION,
    id: request.id,
    version: "0.1.0",
    name: request.name,
    summary: request.summary,
    engine: { minimum: ENGINE_VERSION, below: nextReleaseLine(ENGINE_VERSION) },
    skills: [{ id: "overview", path: SCAFFOLD_SKILL, summary: `When to use ${request.name}.` }],
    capabilities: [],
    mcpServers: [],
    settings: [],
    limits: { callTimeoutSeconds: 10, maxResultBytes: 16 * 1024, maxConcurrentCalls: 1 },
  });
  if (!manifest.ok) {
    return failure("invalid_manifest", { issues: manifest.issues });
  }
  const empty = await ensureEmptyDirectory(directory);
  if (!empty.ok) {
    return empty;
  }
  const skill = [
    `# ${request.name}`,
    "",
    "Describe when the assistant should use this module and what it should say.",
    "Skill text guides the conversation only. It cannot grant a permission or start a tool.",
    "",
  ].join("\n");
  try {
    await mkdir(join(directory, "skills"), { mode: SOURCE_DIRECTORY_MODE });
    await writeNewFile(join(directory, SCAFFOLD_SKILL), skill, SOURCE_FILE_MODE);
    await writeNewFile(join(directory, MANIFEST_FILE), `${JSON.stringify(manifest.value, null, 2)}\n`, SOURCE_FILE_MODE);
  } catch (error) {
    return ioFailure(error);
  }
  return success(manifest.value);
}

async function ensureEmptyDirectory(directory: string): Promise<Result<void>> {
  try {
    await mkdir(directory, { mode: SOURCE_DIRECTORY_MODE });
    return success(undefined);
  } catch (error) {
    if (errnoOf(error) !== "EEXIST") {
      return ioFailure(error);
    }
  }
  const stats = await lstatOrNull(directory);
  if (stats === null || typeof stats === "string" || stats.isSymbolicLink() || !stats.isDirectory()) {
    return failure("not_directory");
  }
  try {
    const listing = await opendir(directory);
    const first = await listing.read();
    await listing.close();
    return first === null ? success(undefined) : failure("not_empty");
  } catch (error) {
    return ioFailure(error);
  }
}

/** First version outside this engine's compatible line: next minor below 1.0, else next major. */
function nextReleaseLine(version: string): string {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major === 0 ? `0.${String(minor + 1)}.0` : `${String(major + 1)}.0.0`;
}
