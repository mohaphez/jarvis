import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readlink, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

import type { ValidationIssue } from "@jarvis/sdk";

import { defaultProfile, parseProfile, parseProfileJson, PROFILE_MAX_BYTES, type Profile } from "./profile.js";

/**
 * Why a profile file was refused. Codes and error numbers only: never file contents, field
 * values or system messages, so a refusal is safe to show and log.
 */
export type ProfileFileError =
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
  | { readonly code: "invalid_profile"; readonly issues: readonly ValidationIssue[] }
  | { readonly code: "io_error"; readonly errno: string };

export type LoadProfileResult =
  | { readonly ok: true; readonly profile: Profile; readonly source: "file" | "absent" }
  | { readonly ok: false; readonly error: ProfileFileError };

export type SaveProfileResult = { readonly ok: true } | { readonly ok: false; readonly error: ProfileFileError };

const PROFILE_DIRECTORY = "jarvis";
const PROFILE_FILE = "profile.json";
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const GROUP_OR_OTHER = 0o077;
const GROUP_OR_OTHER_WRITE = 0o022;
const STICKY = 0o1000;
const MAX_SYMLINK_HOPS = 16;
const MAX_COMPONENTS = 64;
const ROOT_UID = 0;

/**
 * The profile path under the XDG configuration directory, or `null` when neither an absolute
 * `XDG_CONFIG_HOME` nor an absolute `HOME` is available.
 */
export function profilePath(environment: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const configHome = environment["XDG_CONFIG_HOME"];
  if (configHome !== undefined && isAbsolute(configHome)) {
    return join(configHome, PROFILE_DIRECTORY, PROFILE_FILE);
  }
  const home = environment["HOME"];
  return home !== undefined && isAbsolute(home) ? join(home, ".config", PROFILE_DIRECTORY, PROFILE_FILE) : null;
}

/**
 * Read and validate the profile at `file`. A missing file or directory yields the default
 * profile with `source: "absent"`. The whole directory chain must be trusted (see
 * {@link trustedDirectory}). The file must be a regular file owned by the current user,
 * unreadable by others and within the size bound. Any other outcome is an error; a malformed
 * profile never falls back to defaults.
 */
export async function loadProfile(file: string): Promise<LoadProfileResult> {
  const location = splitProfilePath(file);
  if (location === null) {
    return failure({ code: "relative_path" });
  }
  const directory = await trustedDirectory(location.directory, "inspect");
  if (directory === "absent") {
    return { ok: true, profile: defaultProfile(), source: "absent" };
  }
  if (!("path" in directory)) {
    return failure(directory);
  }

  let handle;
  try {
    handle = await open(
      join(directory.path, location.name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY,
    );
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === "ENOENT") {
      return { ok: true, profile: defaultProfile(), source: "absent" };
    }
    return failure(errno === "ELOOP" ? { code: "symlink" } : { code: "io_error", errno });
  }

  try {
    const fileError = ownershipError(await handle.stat(), "file");
    if (fileError !== null) {
      return failure(fileError);
    }
    const buffer = Buffer.alloc(PROFILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > PROFILE_MAX_BYTES) {
      return failure({ code: "too_large" });
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
    } catch {
      return failure({ code: "invalid_utf8" });
    }
    const parsed = parseProfileJson(text);
    return parsed.ok
      ? { ok: true, profile: parsed.value, source: "file" }
      : failure({ code: "invalid_profile", issues: parsed.issues });
  } catch (error) {
    return failure({ code: "io_error", errno: errnoOf(error) });
  } finally {
    await handle.close();
  }
}

/**
 * Validate `profile` and replace `file` atomically with an owner-only copy. The directory
 * chain is verified before anything is created; missing directories are then created one at a
 * time, owner-only, and verified. The write goes to a fresh temporary file in the verified
 * directory, is synced, then renamed over the destination. Never follows a symbolic link at
 * the destination.
 */
export async function saveProfile(file: string, profile: Profile): Promise<SaveProfileResult> {
  const location = splitProfilePath(file);
  if (location === null) {
    return failure({ code: "relative_path" });
  }
  const validated = parseProfile(profile);
  if (!validated.ok) {
    return failure({ code: "invalid_profile", issues: validated.issues });
  }
  const trusted = await trustedDirectory(location.directory, "create");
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
      await handle.writeFile(`${JSON.stringify(validated.value, null, 2)}\n`, "utf8");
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
): Promise<{ readonly path: string } | "absent" | ProfileFileError> {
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
function ancestorError(stats: Stats, uid: number): ProfileFileError | null {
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

function ownershipError(stats: Stats, kind: "file" | "directory"): ProfileFileError | null {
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

function failure(error: ProfileFileError): { ok: false; error: ProfileFileError } {
  return { ok: false, error };
}
