import { createHash, randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, opendir, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";

import { isSafeModulePath } from "@jarvis/sdk";

import { failure, ioFailure, type ModuleError, type Result, success, errnoOf } from "./result.js";

export const PRIVATE_DIRECTORY_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_EXECUTABLE_MODE = 0o700;
const GROUP_OR_OTHER = 0o077;
const GROUP_OR_OTHER_WRITE = 0o022;
const ANY_EXECUTE = 0o111;
const STICKY = 0o1000;
const ROOT_UID = 0;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Absolute, already normalized, no trailing slash: no `.`/`..` or duplicate separators. */
export function isNormalizedAbsolute(path: string): boolean {
  return isAbsolute(path) && normalize(path) === path && (path === "/" || !path.endsWith("/"));
}

export interface FileRead {
  readonly bytes: Buffer;
  readonly stats: Stats;
}

/**
 * Read a regular file without following a final symbolic link, refusing anything larger than
 * `maxBytes` before reading it whole. The size is checked on the open descriptor and the read
 * stops one byte past the bound, so a file that grows meanwhile is still refused.
 */
export async function readBoundedFile(path: string, maxBytes: number): Promise<Result<FileRead>> {
  let handle;
  try {
    handle = await open(path, READ_FLAGS);
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === "ENOENT") {
      return failure("not_found");
    }
    return errno === "ELOOP" ? failure("symlink") : ioFailure(error);
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return failure("special_file");
    }
    if (stats.size > maxBytes) {
      return failure("too_large");
    }
    const buffer = Buffer.alloc(Math.min(stats.size, maxBytes) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    if (length > maxBytes) {
      return failure("too_large");
    }
    return success({ bytes: buffer.subarray(0, length), stats });
  } catch (error) {
    return ioFailure(error);
  } finally {
    await handle.close();
  }
}

/** Create `path`, which must not exist, write `data`, flush it and close. Throws on failure. */
export async function writeNewFile(path: string, data: string | Uint8Array, mode: number): Promise<void> {
  const handle = await open(path, CREATE_FLAGS, mode);
  try {
    await handle.writeFile(data);
    // The umask may have narrowed the mode; owner-only modes are applied exactly.
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Replace `directory/name` atomically with an owner-only file. Throws on failure. */
export async function replaceFileAtomically(directory: string, name: string, data: string | Uint8Array): Promise<void> {
  const temporary = join(directory, `.${name}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeNewFile(temporary, data, PRIVATE_FILE_MODE);
    await rename(temporary, join(directory, name));
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await syncDirectory(directory);
}

/**
 * Publish a new file at `path` without ever replacing an existing one: write a temporary file
 * beside it, then hard-link it into place, which fails when `path` already exists.
 */
export async function publishNewFile(directory: string, name: string, data: Uint8Array, mode: number): Promise<void> {
  const temporary = join(directory, `.${name}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeNewFile(temporary, data, mode);
    await link(temporary, join(directory, name));
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  await syncDirectory(directory);
}

export async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Verify, and in `create` mode create, a private directory at a physical absolute path. No
 * component may be a symbolic link: callers resolve links first. Every ancestor must belong to
 * root or the current user and be writable by nobody else unless sticky. Missing components
 * are created one at a time with mode 0700 after their parent passed. The directory itself
 * must belong to the current user and grant nothing to group or others.
 */
export async function privateDirectory(path: string, mode: "create" | "inspect"): Promise<Result<string>> {
  if (!isNormalizedAbsolute(path)) {
    return failure("relative_path");
  }
  const uid = process.getuid?.();
  if (uid === undefined) {
    return failure("wrong_owner");
  }
  const parts = path.split("/").filter((part) => part !== "");
  let current = "/";
  for (let index = 0; index <= parts.length; index++) {
    if (index > 0) {
      current = join(current, parts[index - 1] ?? "");
    }
    let stats = await lstatOrNull(current);
    if (stats === null && mode === "create") {
      try {
        await mkdir(current, { mode: PRIVATE_DIRECTORY_MODE });
      } catch (error) {
        if (errnoOf(error) !== "EEXIST") {
          return ioFailure(error);
        }
      }
      stats = await lstatOrNull(current);
    }
    if (stats === null) {
      return failure("not_found");
    }
    if (typeof stats === "string") {
      return failure("io_error", { errno: stats });
    }
    if (stats.isSymbolicLink()) {
      return failure("symlink");
    }
    if (!stats.isDirectory()) {
      return failure("not_directory");
    }
    if (index < parts.length) {
      const ancestorError = trustedAncestor(stats, uid);
      if (ancestorError !== null) {
        return { ok: false, error: ancestorError };
      }
    } else {
      const ownError = privateEntryError(stats, uid);
      if (ownError !== null) {
        return { ok: false, error: ownError };
      }
    }
  }
  return success(path);
}

/** A private entry inside the store: the current user's and inaccessible to anyone else. */
export function privateEntryError(stats: Stats, uid: number): ModuleError | null {
  if (stats.uid !== uid) {
    return { code: "wrong_owner" };
  }
  return (stats.mode & GROUP_OR_OTHER) === 0 ? null : { code: "insecure_permissions" };
}

function trustedAncestor(stats: Stats, uid: number): ModuleError | null {
  if (stats.uid !== uid && stats.uid !== ROOT_UID) {
    return { code: "untrusted_ancestor" };
  }
  const othersMayWrite = (stats.mode & GROUP_OR_OTHER_WRITE) !== 0;
  return othersMayWrite && (stats.mode & STICKY) === 0 ? { code: "untrusted_ancestor" } : null;
}

export async function lstatOrNull(path: string): Promise<Stats | string | null> {
  try {
    return await lstat(path);
  } catch (error) {
    const errno = errnoOf(error);
    return errno === "ENOENT" ? null : errno;
  }
}

export interface TreeEntry {
  /** Module-relative path accepted by `isSafeModulePath`. */
  readonly path: string;
  readonly absolute: string;
  readonly stats: Stats;
  readonly executable: boolean;
}

export interface TreePolicy {
  /** Leave out entries whose name starts with `.` (developer metadata such as `.git`). */
  readonly skipHidden: boolean;
  readonly maxFiles: number;
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

/**
 * List every regular file below `root` in sorted order without following links. Refuses
 * symbolic links, devices, sockets and pipes, unsafe names, too many entries and oversized
 * files before reading any content. Directory listings are streamed and counted, so a huge
 * directory is refused without being loaded.
 */
export async function listTree(root: string, policy: TreePolicy): Promise<Result<readonly TreeEntry[]>> {
  const files: TreeEntry[] = [];
  const pending: string[] = [""];
  let entries = 0;
  let totalBytes = 0;
  while (pending.length > 0) {
    const relativeDirectory = pending.pop() ?? "";
    const names: string[] = [];
    try {
      const directory = await opendir(relativeDirectory === "" ? root : join(root, relativeDirectory));
      for await (const entry of directory) {
        if (++entries > policy.maxEntries) {
          return failure("too_many_files");
        }
        if (policy.skipHidden && entry.name.startsWith(".")) {
          continue;
        }
        names.push(entry.name);
      }
    } catch (error) {
      return ioFailure(error);
    }
    names.sort();
    for (const name of names) {
      const path = relativeDirectory === "" ? name : `${relativeDirectory}/${name}`;
      if (!isSafeModulePath(path)) {
        return failure("unsafe_path");
      }
      const absolute = join(root, path);
      const stats = await lstatOrNull(absolute);
      if (stats === null || typeof stats === "string") {
        return failure("io_error", { errno: stats ?? "ENOENT" });
      }
      if (stats.isSymbolicLink()) {
        return failure("symlink", { path });
      }
      if (stats.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!stats.isFile()) {
        return failure("special_file", { path });
      }
      if (files.length >= policy.maxFiles) {
        return failure("too_many_files");
      }
      if (stats.size > policy.maxFileBytes || (totalBytes += stats.size) > policy.maxTotalBytes) {
        return failure("too_large", { path });
      }
      files.push({ path, absolute, stats, executable: (stats.mode & ANY_EXECUTE) !== 0 });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return success(files);
}
