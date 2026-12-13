import type { Stats } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";

/**
 * Why a local path was refused. Codes and error numbers only, safe to show and log.
 */
export type LocalPathError =
  | {
      readonly code:
        | "unavailable"
        | "relative_path"
        | "symlink"
        | "untrusted_ancestor"
        | "not_directory"
        | "not_regular_file"
        | "wrong_owner"
        | "insecure_permissions"
        | "path_too_long";
    }
  | { readonly code: "io_error"; readonly errno: string };

export type PathResult = { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: LocalPathError };

const GROUP_OR_OTHER = 0o077;
const GROUP_OR_OTHER_WRITE = 0o022;
const STICKY = 0o1000;
const PRIVATE_DIRECTORY_MODE = 0o700;
const ROOT_UID = 0;
const RUNTIME_SUBDIRECTORY = "jarvis";

/**
 * The private Jarvis runtime directory, `$XDG_RUNTIME_DIR/jarvis`, created owner-only when
 * missing. The XDG runtime directory must be absolute, normalized, owned by the current user
 * and accessible by nobody else, as the XDG Base Directory specification requires.
 *
 * Stricter than the profile directory walk in `@jarvis/configuration/files`: no symbolic link
 * may appear anywhere in the path, so the check needs no link resolution. Every ancestor must
 * belong to root or the current user and be writable by nobody else unless sticky.
 */
export async function privateRuntimeDirectory(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<PathResult> {
  const runtime = environment["XDG_RUNTIME_DIR"];
  if (runtime === undefined || runtime === "") {
    return refused({ code: "unavailable" });
  }
  const base = await verifiedDirectory(runtime, "private");
  if (!base.ok) {
    return base;
  }
  const own = join(base.path, RUNTIME_SUBDIRECTORY);
  try {
    await mkdir(own, { mode: PRIVATE_DIRECTORY_MODE });
  } catch (error) {
    if (errnoOf(error) !== "EEXIST") {
      return refused({ code: "io_error", errno: errnoOf(error) });
    }
  }
  return verifiedDirectory(own, "private");
}

/**
 * Verify an existing absolute directory without following links: every component from `/`
 * is a real directory owned by root or the current user and not writable by others (unless
 * sticky). The final directory must belong to the current user; `private` also forbids any
 * group or other access, `owned` only forbids group or other writes.
 */
export async function verifiedDirectory(path: string, strictness: "private" | "owned"): Promise<PathResult> {
  if (!isAbsolute(path) || normalize(path) !== path || (path.endsWith("/") && path !== "/")) {
    return refused({ code: "relative_path" });
  }
  const uid = process.getuid?.();
  if (uid === undefined) {
    return refused({ code: "wrong_owner" });
  }
  const parts = path.split("/").filter((part) => part !== "");
  let current = "/";
  for (let index = 0; index <= parts.length; index++) {
    if (index > 0) {
      current = join(current, parts[index - 1] ?? "");
    }
    const stats = await lstatOrError(current);
    if (!("mode" in stats)) {
      return refused(stats);
    }
    if (stats.isSymbolicLink()) {
      return refused({ code: "symlink" });
    }
    if (!stats.isDirectory()) {
      return refused({ code: "not_directory" });
    }
    if (index < parts.length) {
      const error = ancestorError(stats, uid);
      if (error !== null) {
        return refused(error);
      }
    } else {
      if (stats.uid !== uid) {
        return refused({ code: "wrong_owner" });
      }
      const forbidden = strictness === "private" ? GROUP_OR_OTHER : GROUP_OR_OTHER_WRITE;
      if ((stats.mode & forbidden) !== 0) {
        return refused({ code: "insecure_permissions" });
      }
    }
  }
  return { ok: true, path };
}

/**
 * Verify a regular file below an already verified directory: `relative` is split on `/`, and
 * every intermediate entry must be a real directory owned by the current user (or root) and
 * not writable by others. The file must be regular, not a link, and not writable by others.
 */
export async function verifiedFileBelow(directory: string, relative: string): Promise<PathResult> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    return refused({ code: "wrong_owner" });
  }
  const parts = relative.split("/");
  let current = directory;
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index] ?? "");
    const stats = await lstatOrError(current);
    if (!("mode" in stats)) {
      return refused(stats);
    }
    if (stats.isSymbolicLink()) {
      return refused({ code: "symlink" });
    }
    const last = index === parts.length - 1;
    if (!last) {
      const error = ancestorError(stats, uid);
      if (error !== null) {
        return refused(error);
      }
      continue;
    }
    if (!stats.isFile()) {
      return refused({ code: "not_regular_file" });
    }
    if (stats.uid !== uid && stats.uid !== ROOT_UID) {
      return refused({ code: "wrong_owner" });
    }
    if ((stats.mode & GROUP_OR_OTHER_WRITE) !== 0) {
      return refused({ code: "insecure_permissions" });
    }
  }
  return { ok: true, path: current };
}

function ancestorError(stats: Stats, uid: number): LocalPathError | null {
  if (!stats.isDirectory()) {
    return { code: "not_directory" };
  }
  if (stats.uid !== uid && stats.uid !== ROOT_UID) {
    return { code: "untrusted_ancestor" };
  }
  const othersMayWrite = (stats.mode & GROUP_OR_OTHER_WRITE) !== 0;
  return othersMayWrite && (stats.mode & STICKY) === 0 ? { code: "untrusted_ancestor" } : null;
}

async function lstatOrError(path: string): Promise<Stats | LocalPathError> {
  try {
    return await lstat(path);
  } catch (error) {
    const errno = errnoOf(error);
    return errno === "ENOENT" ? { code: "unavailable" } : { code: "io_error", errno };
  }
}

export function errnoOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return /^E[A-Z0-9]{1,15}$/.test(error.code) ? error.code : "EUNKNOWN";
  }
  return "EUNKNOWN";
}

function refused(error: LocalPathError): { ok: false; error: LocalPathError } {
  return { ok: false, error };
}
