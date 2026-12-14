import { StringDecoder } from "node:string_decoder";

/** Standard input as Node provides it; a terminal also has `isTTY` and `setRawMode`. */
export interface InputStream extends NodeJS.ReadableStream {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
}

export type LineEvent =
  | { readonly kind: "line"; readonly text: string }
  /** A line longer than the bound. Its text is discarded, never shown or interpreted. */
  | { readonly kind: "overlong" }
  /** End of input (Ctrl-D on an empty line, or a closed pipe). */
  | { readonly kind: "end" };

export type SecretEntry =
  | { readonly kind: "secret"; readonly value: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "too_long" }
  /** Hidden entry needs a terminal. */
  | { readonly kind: "unavailable" };

export type LineReceiver = (event: LineEvent) => void;

/** Longest accepted line, in UTF-8 bytes. Commands and answers are short. */
const MAX_LINE_BYTES = 512;
const ENTER = new Set(["\r", "\n"]);
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const ESCAPE = "\u001b";
const BACKSPACE = new Set(["\u007f", "\b"]);

interface SecretState {
  readonly maxBytes: number;
  readonly finish: (entry: SecretEntry) => void;
  characters: string[];
  bytes: number;
  tooLong: boolean;
  /** Inside a terminal escape sequence (arrow keys and similar), which is skipped. */
  escape: "none" | "start" | "sequence";
}

/**
 * Terminal input with one consumer at a time.
 *
 * - Lines go to the current receiver only. A line that arrives while nobody is waiting is
 *   discarded, so text typed before a question can never answer it.
 * - Lines are bounded; a longer line is reported as `overlong` without its text.
 * - Hidden entry switches the terminal to raw mode without echo, and always restores it.
 */
export class TerminalInput {
  /** Standard input is a terminal that supports hidden entry. */
  readonly interactive: boolean;
  readonly #stream: InputStream;
  readonly #decoder = new StringDecoder("utf8");
  #receiver: LineReceiver | undefined;
  #secret: SecretState | undefined;
  #buffer = "";
  #overlong = false;
  #attached = false;
  #ended = false;
  #closed = false;

  constructor(stream: InputStream) {
    this.#stream = stream;
    this.interactive = stream.isTTY === true && typeof stream.setRawMode === "function";
  }

  /** Deliver every line to `receiver` until the returned function is called. */
  listen(receiver: LineReceiver): () => void {
    this.#attach();
    this.#receiver = receiver;
    if (this.#ended) {
      receiver({ kind: "end" });
    }
    return () => {
      if (this.#receiver === receiver) {
        this.#receiver = undefined;
      }
    };
  }

  /** The next line that arrives from now on; `end` when input ends or `signal` aborts. */
  next(signal: AbortSignal): Promise<LineEvent> {
    if (this.#ended || signal.aborted) {
      return Promise.resolve({ kind: "end" });
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        done({ kind: "end" });
      };
      const stop = this.listen((event) => {
        done(event);
      });
      const done = (event: LineEvent): void => {
        stop();
        signal.removeEventListener("abort", onAbort);
        resolve(event);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Read one line without echo, for a key. Enter finishes, Ctrl-C or Ctrl-D cancels, Backspace
   * deletes. Nothing typed is ever echoed or stored outside the returned value.
   */
  secret(signal: AbortSignal, maxBytes: number): Promise<SecretEntry> {
    const setRawMode = this.#stream.setRawMode?.bind(this.#stream);
    if (!this.interactive || setRawMode === undefined) {
      return Promise.resolve({ kind: "unavailable" });
    }
    if (this.#ended || signal.aborted) {
      return Promise.resolve({ kind: "cancelled" });
    }
    this.#attach();
    return new Promise((resolve) => {
      const onAbort = (): void => {
        finish({ kind: "cancelled" });
      };
      const finish = (entry: SecretEntry): void => {
        if (this.#secret !== state) {
          return;
        }
        this.#secret = undefined;
        state.characters.fill("");
        state.characters.length = 0;
        signal.removeEventListener("abort", onAbort);
        try {
          setRawMode(false);
        } catch {
          // The terminal went away; there is nothing left to restore.
        }
        resolve(entry);
      };
      const state: SecretState = { maxBytes, finish, characters: [], bytes: 0, tooLong: false, escape: "none" };
      this.#buffer = "";
      this.#overlong = false;
      this.#secret = state;
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        setRawMode(true);
      } catch {
        finish({ kind: "unavailable" });
      }
    });
  }

  /** Stop reading and restore the terminal. Idempotent. */
  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#secret?.finish({ kind: "cancelled" });
    this.#receiver = undefined;
    if (this.#attached) {
      this.#stream.removeListener("data", this.#onData);
      this.#stream.removeListener("end", this.#onEnd);
      this.#stream.pause();
    }
  }

  #attach(): void {
    if (this.#attached || this.#closed) {
      return;
    }
    this.#attached = true;
    this.#stream.on("data", this.#onData);
    this.#stream.once("end", this.#onEnd);
    this.#stream.resume();
  }

  readonly #onData = (chunk: Buffer | string): void => {
    const text = typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
    for (const character of text) {
      if (this.#secret === undefined) {
        this.#lineCharacter(character);
      } else {
        this.#secretCharacter(this.#secret, character);
      }
    }
  };

  readonly #onEnd = (): void => {
    this.#ended = true;
    this.#secret?.finish({ kind: "cancelled" });
    this.#receiver?.({ kind: "end" });
  };

  #lineCharacter(character: string): void {
    if (character !== "\n") {
      if (!this.#overlong) {
        this.#buffer += character;
        if (Buffer.byteLength(this.#buffer, "utf8") > MAX_LINE_BYTES) {
          this.#buffer = "";
          this.#overlong = true;
        }
      }
      return;
    }
    const event: LineEvent = this.#overlong
      ? { kind: "overlong" }
      : { kind: "line", text: this.#buffer.endsWith("\r") ? this.#buffer.slice(0, -1) : this.#buffer };
    this.#buffer = "";
    this.#overlong = false;
    this.#receiver?.(event);
  }

  #secretCharacter(state: SecretState, character: string): void {
    if (state.escape === "start") {
      state.escape = character === "[" ? "sequence" : "none";
      return;
    }
    if (state.escape === "sequence") {
      // A control sequence ends with a byte in @..~.
      if (character >= "@" && character <= "~") {
        state.escape = "none";
      }
      return;
    }
    if (ENTER.has(character)) {
      state.finish(state.tooLong ? { kind: "too_long" } : { kind: "secret", value: state.characters.join("") });
      return;
    }
    if (character === CTRL_C || character === CTRL_D) {
      state.finish({ kind: "cancelled" });
      return;
    }
    if (character === ESCAPE) {
      state.escape = "start";
      return;
    }
    if (BACKSPACE.has(character)) {
      const removed = state.characters.pop();
      state.bytes -= removed === undefined ? 0 : Buffer.byteLength(removed, "utf8");
      return;
    }
    if (character < " ") {
      return;
    }
    state.bytes += Buffer.byteLength(character, "utf8");
    if (state.bytes > state.maxBytes) {
      state.tooLong = true;
      return;
    }
    state.characters.push(character);
  }
}

/** Only an explicit "y" or "yes" (any case) agrees; everything else, including silence, declines. */
export function isYes(text: string): boolean {
  const answer = text.trim().toLowerCase();
  return answer === "y" || answer === "yes";
}
