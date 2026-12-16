import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, unlink } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { isAbsolute, join, normalize } from "node:path";

import { errnoOf, type LocalPathError, verifiedDirectory } from "./local-paths.js";

export type OwnershipError = LocalPathError | { readonly code: "contended" | "not_running" };

export type OwnershipResult =
  | { readonly ok: true; readonly ownership: ProfileOwnership }
  | { readonly ok: false; readonly error: OwnershipError };

export type ControlLocation =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly error: OwnershipError };

/**
 * Exclusive ownership of one profile by one Jarvis process. Hold it for the engine's whole
 * life and release it last, after revocation finished.
 */
export interface ProfileOwnership {
  /** Filesystem socket path for same-user control of this process (see `serveControl`). */
  readonly controlPath: string;
  /** Idempotent. Returns once the lock is released and the control path is removed. */
  release(): Promise<void>;
}

/** An unforgeable, revocable lease for one of the owner's single-writer slots. */
export interface WriterLease {
  readonly signal: AbortSignal;
  release(): void;
}

/** The independent checkpoint writer's lease. */
export type IndependentWriterLease = WriterLease;

/** One writer per slot and profile. Slots never contend with each other. */
type WriterSlot = "independent" | "memory";

interface WriterState {
  readonly abort: AbortController;
  readonly done: Promise<void>;
  readonly finish: () => void;
}

interface OwnerState {
  readonly profile: string;
  readonly abort: AbortController;
  readonly writers: Map<WriterSlot, WriterState>;
}

const owners = new WeakMap<ProfileOwnership, OwnerState>();
const writers = new Set<string>();

/** Only a live owner returned here can open one writer for its exact profile spelling. */
export function claimIndependentWriter(owner: ProfileOwnership, profile: string): IndependentWriterLease | null {
  return claimWriter(owner, profile, "independent");
}

/**
 * The reviewed-memory vault's writer, a slot separate from the independent writer. Same rules:
 * only the live owner, only its exact profile spelling, one at a time, revoked on release.
 */
export function claimMemoryWriter(owner: ProfileOwnership, profile: string): WriterLease | null {
  return claimWriter(owner, profile, "memory");
}

function claimWriter(owner: ProfileOwnership, profile: string, slot: WriterSlot): WriterLease | null {
  const state = owners.get(owner);
  const key = `${slot}\0${profile}`;
  if (state?.profile !== profile || state.abort.signal.aborted || state.writers.has(slot) || writers.has(key)) {
    return null;
  }
  const abort = new AbortController();
  let finish: () => void = () => undefined;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const writer: WriterState = { abort, done, finish };
  state.writers.set(slot, writer);
  writers.add(key);
  return Object.freeze({
    signal: AbortSignal.any([state.abort.signal, abort.signal]),
    release: () => {
      if (state.writers.get(slot) === writer) {
        state.writers.delete(slot);
        writers.delete(key);
        abort.abort();
        writer.finish();
      }
    },
  });
}

const TOKEN_FILE = "instance-token";
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const FILE_MODE = 0o600;
/** sun_path holds 108 bytes including the terminator. */
const MAX_SOCKET_PATH_BYTES = 107;

/**
 * Take exclusive ownership of `profilePath` within the private runtime directory returned
 * by `privateRuntimeDirectory`.
 *
 * The lock is a Linux abstract socket whose name derives from a random per-user token kept in
 * the owner-only runtime directory. The kernel releases it when the process dies, so a crash
 * leaves no stale lock, and other users cannot read the token to squat the name. While owning
 * the lock, the process may safely replace a stale control socket left by a crashed owner.
 *
 * `profilePath` must be absolute and normalized; it identifies the profile as spelled, so all
 * callers use `profilePath()` from `@jarvis/configuration/files`.
 */
export async function acquireProfileOwnership(runtimeDirectory: string, profilePath: string): Promise<OwnershipResult> {
  const names = await ownershipNames(runtimeDirectory, profilePath, "create");
  if (!names.ok) {
    return names;
  }
  const lock = await listenExclusive(names.lockName);
  if ("errno" in lock) {
    return { ok: false, error: lock.errno === "EADDRINUSE" ? { code: "contended" } : { code: "io_error", errno: lock.errno } };
  }
  // We hold the lock: any socket at the control path is a leftover of a crashed owner.
  const stale = await removeOwnSocket(names.controlPath);
  if (stale !== null) {
    await closeServer(lock);
    return { ok: false, error: stale };
  }
  let released: Promise<void> | undefined;
  const state: OwnerState = { profile: profilePath, abort: new AbortController(), writers: new Map() };
  const ownership: ProfileOwnership = {
    controlPath: names.controlPath,
    release: () => {
      state.abort.abort();
      return (released ??= (async () => {
        // A revoked writer may already be inside rename/fsync. Keep the kernel lock until every
        // slot's serialized writes drain, so a new owner cannot be overwritten by that tail.
        await Promise.all([...state.writers.values()].map((writer) => writer.done));
        await removeOwnSocket(names.controlPath);
        await closeServer(lock);
      })());
    },
  };
  owners.set(ownership, state);
  return { ok: true, ownership };
}

/**
 * The control socket path of the process owning `profilePath`, for a CLI client. Never
 * creates anything; `not_running` when no owner ever ran in this login session.
 */
export async function locateControl(runtimeDirectory: string, profilePath: string): Promise<ControlLocation> {
  const names = await ownershipNames(runtimeDirectory, profilePath, "inspect");
  return names.ok ? { ok: true, path: names.controlPath } : names;
}

async function ownershipNames(
  runtimeDirectory: string,
  profilePath: string,
  mode: "create" | "inspect",
): Promise<{ ok: true; lockName: string; controlPath: string } | { ok: false; error: OwnershipError }> {
  if (!isAbsolute(profilePath) || normalize(profilePath) !== profilePath) {
    return { ok: false, error: { code: "relative_path" } };
  }
  const directory = await verifiedDirectory(runtimeDirectory, "private");
  if (!directory.ok) {
    return directory;
  }
  const token = await instanceToken(directory.path, mode);
  if (typeof token !== "string") {
    return { ok: false, error: token };
  }
  const digest = createHash("sha256").update(token).update("\0").update(profilePath).digest("hex");
  const controlPath = join(directory.path, `${digest.slice(0, 16)}.sock`);
  if (Buffer.byteLength(controlPath) > MAX_SOCKET_PATH_BYTES) {
    return { ok: false, error: { code: "path_too_long" } };
  }
  return { ok: true, lockName: `\0jarvis/${digest}`, controlPath };
}

/** Read the per-user token, creating it atomically (write a temporary file, then link). */
async function instanceToken(directory: string, mode: "create" | "inspect"): Promise<string | OwnershipError> {
  const path = join(directory, TOKEN_FILE);
  const existing = await readToken(path);
  if (existing !== "absent" || mode === "inspect") {
    return existing === "absent" ? { code: "not_running" } : tokenOrError(existing);
  }
  const temporary = join(directory, `.${TOKEN_FILE}.${randomBytes(8).toString("hex")}`);
  try {
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, FILE_MODE);
    try {
      await handle.writeFile(randomBytes(TOKEN_BYTES).toString("hex"), "ascii");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temporary, path);
    } catch (error) {
      // Another process created the token first; use theirs.
      if (errnoOf(error) !== "EEXIST") {
        return { code: "io_error", errno: errnoOf(error) };
      }
    }
  } catch (error) {
    return { code: "io_error", errno: errnoOf(error) };
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  const created = await readToken(path);
  return created === "absent" ? { code: "io_error", errno: "ENOENT" } : tokenOrError(created);
}

function tokenOrError(read: { readonly token: string } | OwnershipError): string | OwnershipError {
  return "token" in read ? read.token : read;
}

async function readToken(path: string): Promise<{ readonly token: string } | "absent" | OwnershipError> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const errno = errnoOf(error);
    return errno === "ENOENT" ? "absent" : errno === "ELOOP" ? { code: "symlink" } : { code: "io_error", errno };
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return { code: "not_regular_file" };
    }
    if (stats.uid !== process.getuid?.()) {
      return { code: "wrong_owner" };
    }
    if ((stats.mode & 0o077) !== 0) {
      return { code: "insecure_permissions" };
    }
    const buffer = Buffer.alloc(TOKEN_BYTES * 2 + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const token = buffer.toString("ascii", 0, bytesRead);
    return TOKEN_PATTERN.test(token) ? { token } : { code: "insecure_permissions" };
  } finally {
    await handle.close();
  }
}

function listenExclusive(name: string): Promise<Server | { readonly errno: string }> {
  return new Promise((resolve) => {
    // Nothing is served on the lock; any connection is closed at once.
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error) => {
      resolve({ errno: errnoOf(error) });
    });
    server.listen({ path: name, exclusive: true }, () => {
      server.unref();
      resolve(server);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

/** Remove a socket at `path` when it is ours; refuse anything else. Absent is fine. */
async function removeOwnSocket(path: string): Promise<OwnershipError | null> {
  try {
    const stats = await lstat(path);
    if (!stats.isSocket()) {
      return { code: "not_regular_file" };
    }
    if (stats.uid !== process.getuid?.()) {
      return { code: "wrong_owner" };
    }
    await unlink(path);
    return null;
  } catch (error) {
    const errno = errnoOf(error);
    return errno === "ENOENT" ? null : { code: "io_error", errno };
  }
}
