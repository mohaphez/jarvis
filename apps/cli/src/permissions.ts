import {
  connectionSaved,
  emptyPermissions,
  type MicrophoneUse,
  type PermissionDuration,
  type ProviderDestination,
  type SavedPermissions,
  withConnection,
} from "@jarvis/configuration";
import { loadPermissions, savePermissions } from "@jarvis/configuration/files";

/** A persistent choice could not be written, so the requested access stays denied. */
export class PermissionStorageError extends Error {
  override readonly name = "PermissionStorageError";
}

export type PermissionAnswer = PermissionDuration | false;
type AuthorizationResult =
  | { readonly allowed: true; readonly saved: boolean; readonly newOnce: boolean }
  | { readonly allowed: false };

/**
 * Saved and temporary permissions for one process holding the profile ownership lock.
 *
 * Local microphone scopes never cover one another or a hosted connection. Temporary choices
 * live only here; `once` is ended by the caller when its capture session ends. An `always`
 * choice takes effect only after the complete validated file is replaced successfully. A
 * malformed or unsafe existing file stays untouched: the process asks, but cannot save.
 */
export class PermissionStore {
  readonly #file: string;
  readonly #process = new Set<MicrophoneUse>();
  readonly #once = new Set<MicrophoneUse>();
  readonly #pending = new Set<Promise<unknown>>();
  #saved: SavedPermissions;
  #writable: boolean;

  private constructor(file: string, saved: SavedPermissions, writable: boolean) {
    this.#file = file;
    this.#saved = saved;
    this.#writable = writable;
  }

  static async open(file: string): Promise<PermissionStore> {
    const loaded = await loadPermissions(file);
    return loaded.ok
      ? new PermissionStore(file, loaded.permissions, true)
      : new PermissionStore(file, emptyPermissions(), false);
  }

  /** False when the existing file was unsafe or invalid and must not be replaced. */
  get readable(): boolean {
    return this.#writable;
  }

  /** Exact hosted voice destinations saved for reuse. Copies keep the store private. */
  get connections(): ProviderDestination[] {
    return this.#saved.connections.map((entry) => Object.freeze({ ...entry }));
  }

  saved(destination: ProviderDestination): boolean {
    return connectionSaved(this.#saved, destination);
  }

  /**
   * Allow `use` under an existing grant, or ask for one explicit lifetime. Only the named
   * scope is changed. Storage failure throws before any access is granted.
   */
  authorize(
    use: MicrophoneUse,
    signal: AbortSignal,
    ask: (signal: AbortSignal) => Promise<PermissionAnswer>,
  ): Promise<AuthorizationResult> {
    return this.#track(this.#authorize(use, signal, ask));
  }

  async #authorize(
    use: MicrophoneUse,
    signal: AbortSignal,
    ask: (signal: AbortSignal) => Promise<PermissionAnswer>,
  ): Promise<AuthorizationResult> {
    if (signal.aborted) {
      return { allowed: false };
    }
    if (this.#saved[use] || this.#process.has(use) || this.#once.has(use)) {
      return { allowed: true, saved: false, newOnce: false };
    }
    let answer: PermissionAnswer;
    try {
      answer = await ask(signal);
    } catch {
      return { allowed: false };
    }
    if (answer === false || isAborted(signal)) {
      return { allowed: false };
    }
    if (answer === "always") {
      const previous = this.#saved;
      if (!(await this.#replaceCancellable({ ...previous, [use]: true }, previous, signal))) {
        if (isAborted(signal)) {
          return { allowed: false };
        }
        throw new PermissionStorageError();
      }
    } else if (answer === "process") {
      this.#process.add(use);
    } else {
      this.#once.add(use);
    }
    return isAborted(signal)
      ? { allowed: false }
      : { allowed: true, saved: answer === "always", newOnce: answer === "once" };
  }

  /** A background start must never ask for or reuse a one-time microphone grant. */
  reusable(use: MicrophoneUse): boolean {
    return this.#saved[use] || this.#process.has(use);
  }

  /** End a one-use grant. Returns true only when this call removed that grant. */
  finish(use: MicrophoneUse): boolean {
    return this.#once.delete(use);
  }

  /** Save one exact hosted voice route. False means no current consent was saved. */
  rememberConnection(destination: ProviderDestination, signal: AbortSignal): Promise<boolean> {
    return this.#track(this.#rememberConnection(destination, signal));
  }

  async #rememberConnection(destination: ProviderDestination, signal: AbortSignal): Promise<boolean> {
    if (isAborted(signal)) {
      return false;
    }
    if (this.saved(destination)) {
      return true;
    }
    const previous = this.#saved;
    const next = withConnection(previous, destination);
    return next !== null && (await this.#replaceCancellable(next, previous, signal));
  }

  /** Roll back a just-completed choice when a newer urgent command cancelled its pending action. */
  async #replaceCancellable(next: SavedPermissions, previous: SavedPermissions, signal: AbortSignal): Promise<boolean> {
    if (isAborted(signal) || !(await this.#replace(next))) {
      return false;
    }
    if (!isAborted(signal)) {
      return true;
    }
    await this.#replace(previous, previous);
    return false;
  }

  /** Wait for complete operations, including cancellation recovery, not just their first write. */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.allSettled([...this.#pending]);
    }
  }

  #track<T>(operation: Promise<T>): Promise<T> {
    this.#pending.add(operation);
    const removed = operation.finally(() => {
      this.#pending.delete(operation);
    });
    removed.catch(() => undefined);
    return operation;
  }

  async #replace(next: SavedPermissions, recovery?: SavedPermissions): Promise<boolean> {
    if (!this.#writable) {
      return false;
    }
    const saved =
      recovery === undefined
        ? await savePermissions(this.#file, next)
        : await savePermissions(this.#file, next, { recovery });
    if (!saved.ok) {
      this.#writable = false;
      return false;
    }
    this.#saved = next;
    return true;
  }
}

/** Read after an await without control-flow narrowing hiding a concurrent abort. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** Parse a typed answer. Legacy yes remains temporary and has the caller's documented meaning. */
export function permissionAnswer(text: string, yes: "once" | "process"): PermissionAnswer {
  switch (text.trim().toLowerCase()) {
    case "once":
      return "once";
    case "process":
      return "process";
    case "always":
      return "always";
    case "y":
    case "yes":
      return yes;
    default:
      return false;
  }
}
