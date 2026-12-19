import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, opendir, readlink, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

import type { ValidationIssue } from "@jarvis/sdk";

import {
  emptyInputPreferences,
  INPUT_PREFERENCES_MAX_BYTES,
  parseInputPreferences,
  parseInputPreferencesJson,
  type SavedInputPreferences,
} from "./input-preferences.js";
import {
  emptyPermissions,
  parsePermissions,
  parsePermissionsJson,
  PERMISSIONS_MAX_BYTES,
  type SavedPermissions,
} from "./permissions.js";
import { defaultProfile, parseProfile, parseProfileJson, PROFILE_MAX_BYTES, type Profile } from "./profile.js";

/**
 * Why a private configuration file was refused. Codes and error numbers only: never file
 * contents, field values or system messages, so a refusal is safe to show and log.
 */
export type PrivateFileError =
  | {
      readonly code:
        | "relative_path"
        | "symlink"
        | "untrusted_ancestor"
        | "not_regular_file"
        | "not_directory"
        | "wrong_owner"
        | "insecure_permissions"
        | "too_large"
        | "invalid_utf8";
    }
  | { readonly code: "io_error"; readonly errno: string };

export type ProfileFileError = PrivateFileError | { readonly code: "invalid_profile"; readonly issues: readonly ValidationIssue[] };

export type PermissionsFileError =
  | PrivateFileError
  | { readonly code: "invalid_permissions"; readonly issues: readonly ValidationIssue[] };

export type LoadProfileResult =
  | { readonly ok: true; readonly profile: Profile; readonly source: "file" | "absent" }
  | { readonly ok: false; readonly error: ProfileFileError };

export type SaveProfileResult = { readonly ok: true } | { readonly ok: false; readonly error: ProfileFileError };

export type LoadPermissionsResult =
  | { readonly ok: true; readonly permissions: SavedPermissions; readonly source: "file" | "absent" }
  | { readonly ok: false; readonly error: PermissionsFileError };

export type InspectPermissionsResult =
  | { readonly ok: true; readonly permissions: SavedPermissions; readonly source: "file" | "absent" }
  | { readonly ok: false; readonly error: PermissionsFileError | { readonly code: "recovery_pending" } };

export type SavePermissionsResult = { readonly ok: true } | { readonly ok: false; readonly error: PermissionsFileError };

export type InputPreferencesFileError =
  | PrivateFileError
  | { readonly code: "invalid_input_preferences"; readonly issues: readonly ValidationIssue[] };
export type LoadInputPreferencesResult =
  | { readonly ok: true; readonly preferences: SavedInputPreferences; readonly source: "file" | "absent" }
  | { readonly ok: false; readonly error: InputPreferencesFileError };
export type SaveInputPreferencesResult = { readonly ok: true } | { readonly ok: false; readonly error: InputPreferencesFileError };

/** A file's text, `null` when it does not exist. */
type ReadResult = { readonly ok: true; readonly text: string | null } | { readonly ok: false; readonly error: PrivateFileError };
type WriteResult = { readonly ok: true } | { readonly ok: false; readonly error: PrivateFileError };
export type MemoryReadResult = ReadResult;
export type MemoryWriteResult = WriteResult;
export type MemoryListResult = { readonly ok: true; readonly ids: readonly string[] } | { readonly ok: false; readonly error: PrivateFileError };
export type MemoryScanResult =
  | { readonly ok: true; readonly records: readonly { readonly id: string; readonly read: MemoryReadResult }[] }
  | { readonly ok: false; readonly error: PrivateFileError };

const PROFILE_DIRECTORY = "jarvis";
const PROFILE_FILE = "profile.json";
const PERMISSIONS_FILE = "permissions.json";
const INPUT_PREFERENCES_FILE = "input-profiles.json";
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const GROUP_OR_OTHER = 0o077;
const GROUP_OR_OTHER_WRITE = 0o022;
const STICKY = 0o1000;
const MAX_SYMLINK_HOPS = 16;
const MAX_COMPONENTS = 64;
const ROOT_UID = 0;

export const INDEPENDENT_CHECKPOINT_MAX_BYTES = 256 * 1024;

type PreferenceFile = "verification" | "conversations" | "agent" | "desktop" | "reminders" | "connectors" | "connectors-journal" | "tray";
const PREFERENCE_BYTES = 16 * 1024;

export async function readPreferenceFile(profile: string, name: PreferenceFile): Promise<ReadResult> {
  if (splitProfilePath(profile) === null || !["verification", "conversations", "agent", "desktop", "reminders", "connectors", "connectors-journal", "tray"].includes(name)) return failure({ code: "relative_path" });
  return readPrivateFile(`${profile}.${name}.json`, PREFERENCE_BYTES, "refuse");
}

export async function writePreferenceFile(profile: string, name: PreferenceFile, text: string): Promise<WriteResult> {
  const previous = await readPreferenceFile(profile, name);
  if (!previous.ok) return previous;
  if (Buffer.byteLength(text) > PREFERENCE_BYTES) return failure({ code: "too_large" });
  return writePrivateFile(`${profile}.${name}.json`, text, "refuse");
}

export async function conversationDatabasePath(profile: string): Promise<string> {
  if (splitProfilePath(profile) === null) throw new Error("invalid_profile_path");
  const directory = await trustedDirectory(`${profile}.conversations`, "create", "refuse");
  if (directory === "absent" || !("path" in directory) || ((await lstat(directory.path)).mode & GROUP_OR_OTHER) !== 0) {
    throw new Error("unsafe_archive_directory");
  }
  const file = join(directory.path, "history.sqlite");
  const handle = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY, FILE_MODE);
  try {
    const stats = await handle.stat();
    if (ownershipError(stats, "file") !== null || stats.nlink !== 1) throw new Error("unsafe_archive_file");
  } finally { await handle.close(); }
  return file;
}

export async function reminderDatabasePath(profile: string): Promise<string> {
  if (splitProfilePath(profile) === null) throw new Error("invalid_profile_path");
  const directory = await trustedDirectory(`${profile}.reminders`, "create", "refuse");
  if (directory === "absent" || !("path" in directory) || ((await lstat(directory.path)).mode & GROUP_OR_OTHER) !== 0) {
    throw new Error("unsafe_reminder_directory");
  }
  const file = join(directory.path, "reminders.sqlite");
  const handle = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY, FILE_MODE);
  try {
    const stats = await handle.stat();
    if (ownershipError(stats, "file") !== null || stats.nlink !== 1) throw new Error("unsafe_reminder_file");
  } finally { await handle.close(); }
  return file;
}

/** Fixed sibling of the normalized, owned profile; never accepts a checkpoint destination. */
export function independentCheckpointPath(profile: string): string | null {
  const location = splitProfilePath(profile);
  return location === null ? null : join(location.directory, `${location.name}.independent-jobs.json`);
}

/** Schema validation and exclusive ownership belong to the agents writer. Missing is empty. */
export async function readIndependentCheckpoint(profile: string): Promise<ReadResult> {
  const file = independentCheckpointPath(profile);
  return file === null ? failure({ code: "relative_path" }) : readPrivateFile(file, INDEPENDENT_CHECKPOINT_MAX_BYTES, "refuse");
}

/** Any failure may follow rename: the caller must poison its writer until reopen. */
export async function writeIndependentCheckpoint(profile: string, text: string): Promise<WriteResult> {
  const file = independentCheckpointPath(profile);
  if (file === null) return failure({ code: "relative_path" });
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > INDEPENDENT_CHECKPOINT_MAX_BYTES) {
    return failure({ code: "too_large" });
  }
  // Refuse an unsafe existing destination, even though replacement itself never follows it.
  const existing = await readPrivateFile(file, INDEPENDENT_CHECKPOINT_MAX_BYTES, "refuse");
  return existing.ok ? writePrivateFile(file, text, "refuse") : existing;
}

export const MEMORY_RECORD_MAX_BYTES = 8 * 1024;
/** Directory entries examined by one listing, canonical or not. More is refused, never truncated. */
export const MEMORY_DIRECTORY_MAX_ENTRIES = 512;
const MEMORY_EXTENSION = ".md";

export function isMemoryId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

/** Fixed owner-only sibling directory of the normalized profile; never accepts a destination. */
export function memoryDirectoryPath(profile: string): string | null {
  const location = splitProfilePath(profile);
  return location === null ? null : join(location.directory, `${location.name}.memory`);
}

/**
 * Canonical record IDs in the memory directory, sorted. Temporary files and other names are not
 * records and are skipped; a directory holding more than the entry bound is refused. Absent is
 * empty. Schema validation and exclusive ownership belong to the memory vault.
 */
export async function listMemoryRecords(profile: string): Promise<MemoryListResult> {
  const directory = await memoryDirectory(profile, "inspect");
  if (directory === "absent") return { ok: true, ids: [] };
  if (!("path" in directory)) return failure(directory);
  return listIn(directory.path);
}

/**
 * Every canonical record's bounded text, in ID order, verifying the directory chain once. A file
 * that cannot be read carries its own error; only a refused directory fails the whole scan.
 */
export async function scanMemoryRecords(profile: string, maxRecords: number): Promise<MemoryScanResult> {
  const directory = await memoryDirectory(profile, "inspect");
  if (directory === "absent") return { ok: true, records: [] };
  if (!("path" in directory)) return failure(directory);
  const listed = await listIn(directory.path);
  if (!listed.ok) return listed;
  if (listed.ids.length > maxRecords) return failure({ code: "too_large" });
  const records: { id: string; read: MemoryReadResult }[] = [];
  for (const id of listed.ids) records.push({ id, read: await readFileIn(directory.path, `${id}${MEMORY_EXTENSION}`, MEMORY_RECORD_MAX_BYTES) });
  return { ok: true, records };
}

async function listIn(directory: string): Promise<MemoryListResult> {
  const ids: string[] = [];
  let entries = 0;
  try {
    for await (const entry of await opendir(directory, { bufferSize: 64 })) {
      if (++entries > MEMORY_DIRECTORY_MAX_ENTRIES) return failure({ code: "too_large" });
      if (!entry.name.endsWith(MEMORY_EXTENSION)) continue;
      const id = entry.name.slice(0, -MEMORY_EXTENSION.length);
      if (isMemoryId(id)) ids.push(id);
    }
  } catch (error) {
    return failure({ code: "io_error", errno: errnoOf(error) });
  }
  return { ok: true, ids: ids.sort() };
}

/** One record's bounded text by ID, `null` when absent. Any other ID is a refused path. */
export async function readMemoryRecord(profile: string, id: string): Promise<MemoryReadResult> {
  const file = memoryRecordPath(profile, id);
  return file === null ? failure({ code: "relative_path" }) : readPrivateFile(file, MEMORY_RECORD_MAX_BYTES, "refuse");
}

/** Atomically replace one record. Any failure may follow rename: the caller must stop writing until reopen. */
export async function writeMemoryRecord(profile: string, id: string, text: string): Promise<MemoryWriteResult> {
  const file = memoryRecordPath(profile, id);
  if (file === null) return failure({ code: "relative_path" });
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MEMORY_RECORD_MAX_BYTES) return failure({ code: "too_large" });
  const directory = await memoryDirectory(profile, "create");
  if (directory === "absent") return failure({ code: "not_directory" });
  if (!("path" in directory)) return failure(directory);
  // Refuse an unsafe existing destination, even though replacement itself never follows it.
  const existing = await readPrivateFile(file, MEMORY_RECORD_MAX_BYTES, "refuse");
  return existing.ok ? writePrivateFile(file, text, "refuse") : existing;
}

/** Remove one record and sync its directory. Absent is done. A failure after unlink is uncertain. */
export async function removeMemoryRecord(profile: string, id: string): Promise<MemoryWriteResult> {
  const file = memoryRecordPath(profile, id);
  if (file === null) return failure({ code: "relative_path" });
  const directory = await memoryDirectory(profile, "inspect");
  if (directory === "absent") return { ok: true };
  if (!("path" in directory)) return failure(directory);
  try {
    await unlink(join(directory.path, basename(file)));
  } catch (error) {
    return errnoOf(error) === "ENOENT" ? { ok: true } : failure({ code: "io_error", errno: errnoOf(error) });
  }
  try {
    const handle = await open(directory.path, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    return { ok: true };
  } catch (error) {
    return failure({ code: "io_error", errno: errnoOf(error) });
  }
}

function memoryRecordPath(profile: string, id: string): string | null {
  const directory = memoryDirectoryPath(profile);
  return directory === null || !isMemoryId(id) ? null : join(directory, `${id}${MEMORY_EXTENSION}`);
}

/** The trusted memory directory, without links, and closed to group and others entirely. */
async function memoryDirectory(profile: string, mode: "inspect" | "create"): Promise<{ readonly path: string } | "absent" | PrivateFileError> {
  const path = memoryDirectoryPath(profile);
  if (path === null) return { code: "relative_path" };
  const directory = await trustedDirectory(path, mode, "refuse");
  if (directory === "absent" || !("path" in directory)) return directory;
  const stats = await lstatOrNull(directory.path);
  if (stats === null || typeof stats === "string") return { code: "io_error", errno: stats ?? "ENOENT" };
  return (stats.mode & GROUP_OR_OTHER) === 0 ? directory : { code: "insecure_permissions" };
}

/**
 * The profile path under the XDG configuration directory, or `null` when neither an absolute
 * `XDG_CONFIG_HOME` nor an absolute `HOME` is available.
 */
export function profilePath(environment: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const directory = configurationDirectory(environment);
  return directory === null ? null : join(directory, PROFILE_FILE);
}

/**
 * The saved-permissions path, next to the profile in the same private directory, or `null`
 * under the same conditions as {@link profilePath}.
 */
export function permissionsPath(environment: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const directory = configurationDirectory(environment);
  return directory === null ? null : join(directory, PERMISSIONS_FILE);
}

/** Per-input levels and their separate automatic-application choice, beside the profile. */
export function inputPreferencesPath(environment: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const directory = configurationDirectory(environment);
  return directory === null ? null : join(directory, INPUT_PREFERENCES_FILE);
}

function configurationDirectory(environment: Readonly<Record<string, string | undefined>>): string | null {
  const configHome = environment["XDG_CONFIG_HOME"];
  if (configHome !== undefined && isAbsolute(configHome)) {
    return join(configHome, PROFILE_DIRECTORY);
  }
  const home = environment["HOME"];
  return home !== undefined && isAbsolute(home) ? join(home, ".config", PROFILE_DIRECTORY) : null;
}

/**
 * Read and validate the profile at `file`. A missing file or directory yields the default
 * profile with `source: "absent"`. The file must pass {@link readPrivateFile}. Any other
 * outcome is an error; a malformed profile never falls back to defaults.
 */
export async function loadProfile(file: string): Promise<LoadProfileResult> {
  const read = await readPrivateFile(file, PROFILE_MAX_BYTES);
  if (!read.ok) {
    return failure(read.error);
  }
  if (read.text === null) {
    return { ok: true, profile: defaultProfile(), source: "absent" };
  }
  const parsed = parseProfileJson(read.text);
  return parsed.ok ? { ok: true, profile: parsed.value, source: "file" } : failure({ code: "invalid_profile", issues: parsed.issues });
}

/**
 * Validate `profile` and replace `file` atomically with an owner-only copy (see
 * {@link writePrivateFile}).
 */
export async function saveProfile(file: string, profile: Profile): Promise<SaveProfileResult> {
  const validated = parseProfile(profile);
  if (!validated.ok) {
    return failure({ code: "invalid_profile", issues: validated.issues });
  }
  return writePrivateFile(file, `${JSON.stringify(validated.value, null, 2)}\n`);
}

/**
 * Read and validate saved permissions at `file`, with the same trust rules as the profile. A
 * missing file or directory means nothing is saved. A malformed, oversized or unsafe file is an
 * error and never falls back to defaults: callers then ask every time and save nothing.
 */
export async function loadPermissions(file: string): Promise<LoadPermissionsResult> {
  const recovered = await recoverPermissions(file);
  if (!recovered.ok) {
    return recovered;
  }
  const read = await readPrivateFile(file, PERMISSIONS_MAX_BYTES);
  if (!read.ok) {
    return failure(read.error);
  }
  if (read.text === null) {
    return { ok: true, permissions: emptyPermissions(), source: "absent" };
  }
  const parsed = parsePermissionsJson(read.text);
  return parsed.ok
    ? { ok: true, permissions: parsed.value, source: "file" }
    : failure({ code: "invalid_permissions", issues: parsed.issues });
}

/**
 * Inspect saved choices without recovery or any other write. Pending markers before or after
 * the read, and decisions that change during inspection, fail closed. Repeating the bounded
 * decisions read detects recovery that finishes between the two marker checks. Normal owners
 * still use {@link loadPermissions}, which performs recovery under their lock.
 */
export async function inspectPermissions(file: string): Promise<InspectPermissionsResult> {
  const pendingFile = pendingPermissionsPath(file);
  const pending = await readPrivateFile(pendingFile, PERMISSIONS_MAX_BYTES);
  if (!pending.ok) {
    return failure(pending.error);
  }
  if (pending.text !== null) {
    return failure({ code: "recovery_pending" });
  }
  const read = await readPrivateFile(file, PERMISSIONS_MAX_BYTES);
  if (!read.ok) {
    return failure(read.error);
  }
  let permissions: SavedPermissions;
  let source: "file" | "absent";
  if (read.text === null) {
    permissions = emptyPermissions();
    source = "absent";
  } else {
    const parsed = parsePermissionsJson(read.text);
    if (!parsed.ok) {
      return failure({ code: "invalid_permissions", issues: parsed.issues });
    }
    permissions = parsed.value;
    source = "file";
  }
  const confirmed = await readPrivateFile(file, PERMISSIONS_MAX_BYTES);
  if (!confirmed.ok) {
    return failure(confirmed.error);
  }
  if (confirmed.text !== read.text) {
    return failure({ code: "recovery_pending" });
  }
  const unchanged = await readPrivateFile(pendingFile, PERMISSIONS_MAX_BYTES);
  if (!unchanged.ok) {
    return failure(unchanged.error);
  }
  if (unchanged.text !== null) {
    return failure({ code: "recovery_pending" });
  }
  return { ok: true, permissions, source };
}

/**
 * Validate `permissions` and replace `file` atomically with an owner-only copy. A private
 * write-ahead marker preserves the complete prior decisions through uncertain errors and
 * process interruption; the next load restores them before exposing any grant. `recovery`
 * makes cancellation rollback fail closed to the same original snapshot. Callers hold the
 * profile's ownership lock, so a read-change-save never races another Jarvis process.
 */
export async function savePermissions(
  file: string,
  permissions: SavedPermissions,
  options: { readonly recovery?: SavedPermissions } = {},
): Promise<SavePermissionsResult> {
  const validated = parsePermissions(permissions);
  if (!validated.ok) {
    return failure({ code: "invalid_permissions", issues: validated.issues });
  }
  const recovered = await recoverPermissions(file);
  if (!recovered.ok) {
    return recovered;
  }
  let previous = options.recovery;
  if (previous !== undefined) {
    const validRecovery = parsePermissions(previous);
    if (!validRecovery.ok) {
      return failure({ code: "invalid_permissions", issues: validRecovery.issues });
    }
    previous = validRecovery.value;
  } else {
    const current = await readPrivateFile(file, PERMISSIONS_MAX_BYTES);
    if (!current.ok) {
      return failure(current.error);
    }
    if (current.text === null) {
      previous = emptyPermissions();
    } else {
      const parsed = parsePermissionsJson(current.text);
      if (!parsed.ok) {
        return failure({ code: "invalid_permissions", issues: parsed.issues });
      }
      previous = parsed.value;
    }
  }

  // A permissions-only write-ahead marker makes every uncertain outcome restore the last
  // complete decisions. Profile writes deliberately keep their existing semantics.
  const pending = pendingPermissionsPath(file);
  const marked = await writePrivateFile(pending, `${JSON.stringify(previous, null, 2)}\n`);
  if (!marked.ok) {
    return marked;
  }
  const written = await writePrivateFile(file, `${JSON.stringify(validated.value, null, 2)}\n`);
  if (!written.ok) {
    return written;
  }
  // No directory sync after unlink: if a crash resurrects the marker, recovery conservatively
  // restores `previous`. A reported failure can therefore never leave a new grant loadable.
  return removePendingPermissions(pending);
}

/** Load per-input choices only after restoring the last complete snapshot after an uncertain write. */
export async function loadInputPreferences(file: string): Promise<LoadInputPreferencesResult> {
  const recovered = await recoverInputPreferences(file);
  if (!recovered.ok) {
    return recovered;
  }
  const read = await readPrivateFile(file, INPUT_PREFERENCES_MAX_BYTES);
  if (!read.ok) {
    return failure(read.error);
  }
  if (read.text === null) {
    return { ok: true, preferences: emptyInputPreferences(), source: "absent" };
  }
  const parsed = parseInputPreferencesJson(read.text);
  return parsed.ok
    ? { ok: true, preferences: parsed.value, source: "file" }
    : failure({ code: "invalid_input_preferences", issues: parsed.issues });
}

/**
 * Validate the complete serialized file, then use the same write-ahead recovery rule as saved
 * permissions. A post-rename error leaves a marker that restores the prior choices on next load.
 */
export async function saveInputPreferences(
  file: string,
  preferences: SavedInputPreferences,
  options: { readonly recovery?: SavedInputPreferences } = {},
): Promise<SaveInputPreferencesResult> {
  const validated = parseInputPreferences(preferences);
  if (!validated.ok) {
    return failure({ code: "invalid_input_preferences", issues: validated.issues });
  }
  const text = `${JSON.stringify(validated.value, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > INPUT_PREFERENCES_MAX_BYTES) {
    return failure({ code: "too_large" });
  }
  const recovered = await recoverInputPreferences(file);
  if (!recovered.ok) {
    return recovered;
  }
  let previous = options.recovery;
  if (previous !== undefined) {
    const validRecovery = parseInputPreferences(previous);
    if (!validRecovery.ok) {
      return failure({ code: "invalid_input_preferences", issues: validRecovery.issues });
    }
    previous = validRecovery.value;
  } else {
    const current = await readPrivateFile(file, INPUT_PREFERENCES_MAX_BYTES);
    if (!current.ok) {
      return failure(current.error);
    }
    if (current.text === null) {
      previous = emptyInputPreferences();
    } else {
      const parsed = parseInputPreferencesJson(current.text);
      if (!parsed.ok) {
        return failure({ code: "invalid_input_preferences", issues: parsed.issues });
      }
      previous = parsed.value;
    }
  }
  const pending = pendingInputPreferencesPath(file);
  const marked = await writePrivateFile(pending, `${JSON.stringify(previous, null, 2)}\n`);
  if (!marked.ok) {
    return marked;
  }
  const written = await writePrivateFile(file, text);
  if (!written.ok) {
    return written;
  }
  return removePendingInputPreferences(pending);
}

function pendingInputPreferencesPath(file: string): string {
  return `${file}.pending`;
}

async function recoverInputPreferences(file: string): Promise<SaveInputPreferencesResult> {
  const pending = pendingInputPreferencesPath(file);
  const marker = await readPrivateFile(pending, INPUT_PREFERENCES_MAX_BYTES);
  if (!marker.ok) {
    return failure(marker.error);
  }
  if (marker.text === null) {
    return { ok: true };
  }
  const parsed = parseInputPreferencesJson(marker.text);
  if (!parsed.ok) {
    return failure({ code: "invalid_input_preferences", issues: parsed.issues });
  }
  const restored = await writePrivateFile(file, `${JSON.stringify(parsed.value, null, 2)}\n`);
  if (!restored.ok) {
    return restored;
  }
  return removePendingInputPreferences(pending);
}

async function removePendingInputPreferences(file: string): Promise<SaveInputPreferencesResult> {
  const location = splitProfilePath(file);
  if (location === null) {
    return failure({ code: "relative_path" });
  }
  const directory = await trustedDirectory(location.directory, "inspect");
  if (directory === "absent") {
    return { ok: true };
  }
  if (!("path" in directory)) {
    return failure(directory);
  }
  try {
    await unlink(join(directory.path, location.name));
    return { ok: true };
  } catch (error) {
    return errnoOf(error) === "ENOENT" ? { ok: true } : failure({ code: "io_error", errno: errnoOf(error) });
  }
}

type PermissionRecoveryResult = { readonly ok: true } | { readonly ok: false; readonly error: PermissionsFileError };

function pendingPermissionsPath(file: string): string {
  return `${file}.pending`;
}

/** Restore the complete pre-write snapshot before exposing any permissions after interruption. */
async function recoverPermissions(file: string): Promise<PermissionRecoveryResult> {
  const pending = pendingPermissionsPath(file);
  const marker = await readPrivateFile(pending, PERMISSIONS_MAX_BYTES);
  if (!marker.ok) {
    return failure(marker.error);
  }
  if (marker.text === null) {
    return { ok: true };
  }
  const parsed = parsePermissionsJson(marker.text);
  if (!parsed.ok) {
    return failure({ code: "invalid_permissions", issues: parsed.issues });
  }
  const restored = await writePrivateFile(file, `${JSON.stringify(parsed.value, null, 2)}\n`);
  if (!restored.ok) {
    return restored;
  }
  return removePendingPermissions(pending);
}

async function removePendingPermissions(file: string): Promise<PermissionRecoveryResult> {
  const location = splitProfilePath(file);
  if (location === null) {
    return failure({ code: "relative_path" });
  }
  const directory = await trustedDirectory(location.directory, "inspect");
  if (directory === "absent") {
    return { ok: true };
  }
  if (!("path" in directory)) {
    return failure(directory);
  }
  try {
    await unlink(join(directory.path, location.name));
    return { ok: true };
  } catch (error) {
    return errnoOf(error) === "ENOENT" ? { ok: true } : failure({ code: "io_error", errno: errnoOf(error) });
  }
}

/**
 * Read the private file at `file`, bounded to `maxBytes`. A missing file or directory yields
 * `text: null`. The whole directory chain must be trusted (see {@link trustedDirectory}). The
 * file must be a regular file owned by the current user, unreadable by others, within the size
 * bound and valid UTF-8.
 */
async function readPrivateFile(file: string, maxBytes: number, links: "trusted" | "refuse" = "trusted"): Promise<ReadResult> {
  const location = splitProfilePath(file);
  if (location === null) {
    return failure({ code: "relative_path" });
  }
  const directory = await trustedDirectory(location.directory, "inspect", links);
  if (directory === "absent") {
    return { ok: true, text: null };
  }
  if (!("path" in directory)) {
    return failure(directory);
  }
  return readFileIn(directory.path, location.name, maxBytes);
}

/** Read `name` inside an already verified directory, never following a link. */
async function readFileIn(directory: string, name: string, maxBytes: number): Promise<ReadResult> {
  let handle;
  try {
    handle = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === "ENOENT") {
      return { ok: true, text: null };
    }
    return failure(errno === "ELOOP" ? { code: "symlink" } : { code: "io_error", errno });
  }

  try {
    const fileError = ownershipError(await handle.stat(), "file");
    if (fileError !== null) {
      return failure(fileError);
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) {
      return failure({ code: "too_large" });
    }
    try {
      return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead)) };
    } catch {
      return failure({ code: "invalid_utf8" });
    }
  } catch (error) {
    return failure({ code: "io_error", errno: errnoOf(error) });
  } finally {
    await handle.close();
  }
}

/**
 * Replace `file` atomically with an owner-only file holding `text`. The directory chain is
 * verified before anything is created; missing directories are then created one at a time,
 * owner-only, and verified. The write goes to a fresh temporary file in the verified
 * directory, is synced, then renamed over the destination. Never follows a symbolic link at
 * the destination.
 */
async function writePrivateFile(file: string, text: string, links: "trusted" | "refuse" = "trusted"): Promise<WriteResult> {
  const location = splitProfilePath(file);
  if (location === null) {
    return failure({ code: "relative_path" });
  }
  const trusted = await trustedDirectory(location.directory, "create", links);
  if (trusted === "absent") {
    return failure({ code: "not_directory" });
  }
  if (!("path" in trusted)) {
    return failure(trusted);
  }

  const directory = trusted.path;
  const destination = join(directory, location.name);
  const temporary = join(directory, `.${location.name}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      FILE_MODE,
    );
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
    const directoryHandle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
    return { ok: true };
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    return failure({ code: "io_error", errno: errnoOf(error) });
  }
}

function splitProfilePath(file: string): { directory: string; name: string } | null {
  // Only absolute, already-normalized paths: no `.`/`..` segments, duplicate or trailing slashes.
  if (!isAbsolute(file) || normalize(file) !== file || file.endsWith("/")) {
    return null;
  }
  return { directory: dirname(file), name: basename(file) };
}

/**
 * Trusted-root strategy. Walk `directory` from `/` one component at a time without following
 * any link implicitly, and return its physical path. Every directory on the way must be owned
 * by root or the current user and writable by nobody else, except a sticky directory such as
 * `/tmp`, where others cannot rename or replace entries they do not own. Every entry, including
 * each symbolic link, must also be owned by root or the current user. A link is followed only
 * after that check, from inside an already-trusted directory, so nobody else can change where
 * it points. Since no other user can modify any part of the verified chain, later operations
 * on the returned physical path cannot be redirected by replacing a parent.
 *
 * The profile directory itself must be owned by the current user and writable by nobody else.
 * In `create` mode, missing directories are created only after their parent is verified, one
 * at a time with mode 0700, and then verified like existing ones. In `inspect` mode a missing
 * component yields `"absent"`. Nothing is created when any part of the chain is untrusted.
 */
async function trustedDirectory(
  directory: string,
  mode: "inspect" | "create",
  links: "trusted" | "refuse" = "trusted",
): Promise<{ readonly path: string } | "absent" | PrivateFileError> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    return { code: "wrong_owner" };
  }
  const root = await lstatOrNull("/");
  const rootError = root === null || typeof root === "string" ? { code: "not_directory" as const } : ancestorError(root, uid);
  if (rootError !== null) {
    return rootError;
  }

  const pending = components(directory).reverse();
  let current = "/";
  let hops = 0;
  let steps = 0;
  while (pending.length > 0) {
    const name = pending.pop();
    if (name === undefined || ++steps > MAX_COMPONENTS) {
      return { code: "symlink" };
    }
    if (name === "..") {
      // `current` is physical and every ancestor of it was verified on the way down.
      current = dirname(current);
      continue;
    }
    const next = join(current, name);
    let stats = await lstatOrNull(next);
    if (stats === null && mode === "create") {
      try {
        await mkdir(next, { mode: DIRECTORY_MODE });
      } catch (error) {
        // Someone else may have created it first; the entry is checked below either way.
        if (errnoOf(error) !== "EEXIST") {
          return { code: "io_error", errno: errnoOf(error) };
        }
      }
      stats = await lstatOrNull(next);
    }
    if (stats === null) {
      return mode === "inspect" ? "absent" : { code: "not_directory" };
    }
    if (typeof stats === "string") {
      return { code: "io_error", errno: stats };
    }
    // Every entry, link or directory, must belong to root or the current user. Inside a sticky
    // directory this is what stops another user's pre-created entry.
    if (!trustedOwner(stats, uid)) {
      return { code: "untrusted_ancestor" };
    }
    if (stats.isSymbolicLink()) {
      if (links === "refuse") return { code: "symlink" };
      if (++hops > MAX_SYMLINK_HOPS) {
        return { code: "symlink" };
      }
      let target: string;
      try {
        target = await readlink(next);
      } catch (error) {
        return { code: "io_error", errno: errnoOf(error) };
      }
      if (isAbsolute(target)) {
        current = "/";
      }
      pending.push(...components(target).reverse());
      continue;
    }
    // The profile directory itself is judged by the stricter final check below.
    const entryError = pending.length === 0 ? null : ancestorError(stats, uid);
    if (entryError !== null) {
      return entryError;
    }
    current = next;
  }

  // The profile directory itself: the current user's, writable by nobody else.
  const own = await lstatOrNull(current);
  if (own === null || typeof own === "string") {
    return { code: "io_error", errno: typeof own === "string" ? own : "ENOENT" };
  }
  return ownershipError(own, "directory") ?? { path: current };
}

/** An ancestor directory: root's or ours, and writable by nobody else unless sticky. */
function ancestorError(stats: Stats, uid: number): PrivateFileError | null {
  if (!stats.isDirectory()) {
    return { code: "not_directory" };
  }
  if (!trustedOwner(stats, uid)) {
    return { code: "untrusted_ancestor" };
  }
  const othersMayWrite = (stats.mode & GROUP_OR_OTHER_WRITE) !== 0;
  return othersMayWrite && (stats.mode & STICKY) === 0 ? { code: "untrusted_ancestor" } : null;
}

function components(path: string): string[] {
  return path.split("/").filter((part) => part !== "" && part !== ".");
}

function trustedOwner(stats: Stats, uid: number): boolean {
  return stats.uid === uid || stats.uid === ROOT_UID;
}

async function lstatOrNull(path: string): Promise<Stats | string | null> {
  try {
    return await lstat(path);
  } catch (error) {
    const errno = errnoOf(error);
    return errno === "ENOENT" ? null : errno;
  }
}

function ownershipError(stats: Stats, kind: "file" | "directory"): PrivateFileError | null {
  if (kind === "file" && !stats.isFile()) {
    return { code: "not_regular_file" };
  }
  if (kind === "directory" && !stats.isDirectory()) {
    return { code: "not_directory" };
  }
  if (stats.uid !== process.getuid?.()) {
    return { code: "wrong_owner" };
  }
  const forbidden = kind === "file" ? GROUP_OR_OTHER : GROUP_OR_OTHER_WRITE;
  return (stats.mode & forbidden) === 0 ? null : { code: "insecure_permissions" };
}

function errnoOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return /^E[A-Z0-9]{1,15}$/.test(error.code) ? error.code : "EUNKNOWN";
  }
  return "EUNKNOWN";
}

function failure<Error>(error: Error): { ok: false; error: Error } {
  return { ok: false, error };
}
