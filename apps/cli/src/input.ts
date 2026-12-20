import { StringDecoder } from "node:string_decoder";

import { hasControlCharacters } from "@jarvis/sdk";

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

export type MenuKey = "up" | "down" | "enter" | "back" | "quit" | "help" | "invalid" | "end" | number;

/** Longest accepted line, in UTF-8 bytes. Commands and answers are short. */
const MAX_LINE_BYTES = 512;
const FRESH_QUIET_MS = 20;
const FRESH_MAX_WAIT_MS = 250;
const ENTER = new Set(["\r", "\n"]);
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const ESCAPE = "\u001b";
const BACKSPACE = new Set(["\u007f", "\b"]);

interface SecretState {
  readonly mode: "key" | "strict";
  readonly maxBytes: number;
  readonly finish: (entry: SecretEntry) => void;
  characters: string[];
  bytes: number;
  tooLong: boolean;
  rejected: boolean;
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
  #menu: { readonly receive: (text: string) => void; readonly finish: (key: MenuKey) => void } | undefined;
  #buffer = "";
  #overlong = false;
  #inputActivity = 0;
  #rawDraining = false;
  #rawCancelled = false;
  #attached = false;
  #ended = false;
  #closed = false;

  constructor(stream: InputStream) {
    this.#stream = stream;
    this.interactive = stream.isTTY === true && typeof stream.setRawMode === "function";
  }

  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Start a fresh trusted-question boundary. Clear older partial input and wait for a short
   * quiet period before installing the answer receiver, so already-queued canonical terminal
   * lines cannot answer. Continuous input fails closed within a fixed bound. Urgent owner
   * commands keep their normal priority while the barrier drains.
   */
  async fresh(): Promise<boolean> {
    this.#attach();
    this.#buffer = "";
    this.#overlong = false;
    this.#rawCancelled = false;
    const setRawMode = this.#stream.setRawMode?.bind(this.#stream);
    if (this.interactive && setRawMode !== undefined) {
      try {
        // Canonical terminals withhold a queued partial line until a later newline. Raw mode
        // releases those bytes to the drain; restore canonical echo before the visible prompt.
        this.#rawDraining = true;
        setRawMode(true);
      } catch {
        try {
          setRawMode(false);
        } catch {
          // A lost terminal may refuse both mode changes.
        }
        this.#rawDraining = false;
        return false;
      }
    }
    let quiet = false;
    try {
      const deadline = Date.now() + FRESH_MAX_WAIT_MS;
      while (!this.#isRawCancelled() && Date.now() < deadline) {
        const activity = this.#inputActivity;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, FRESH_QUIET_MS);
        });
        if (this.#inputActivity === activity) {
          quiet = true;
          break;
        }
      }
    } finally {
      this.#buffer = "";
      this.#overlong = false;
      if (this.interactive && setRawMode !== undefined) {
        try {
          setRawMode(false);
        } catch {
          quiet = false;
        }
      }
      this.#rawDraining = false;
    }
    return quiet && !this.#isRawCancelled();
  }

  /** One fresh navigation key, with no echo or line receiver active. */
  async menuKey(signal: AbortSignal, showPrompt?: () => boolean): Promise<MenuKey> {
    if (!this.interactive || this.#closed || this.#ended || signal.aborted || this.#secret !== undefined || this.#receiver !== undefined) {
      return "end";
    }
    if (!(await this.fresh()) || this.#menuEnded(signal)) {
      return "end";
    }
    const setRawMode = this.#stream.setRawMode?.bind(this.#stream);
    if (setRawMode === undefined) return "end";
    return new Promise((resolve) => {
      let sequence = "";
      let pasting = false;
      let pasteTail = "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (key: MenuKey): void => {
        if (this.#menu !== state) return;
        this.#menu = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        try {
          setRawMode(false);
        } catch {
          key = "end";
        }
        resolve(key);
      };
      const onAbort = (): void => { finish("end"); };
      const receive = (text: string): void => {
        if (pasting) {
          if (text === CTRL_C || text === CTRL_D) { finish("end"); return; }
          pasteTail = (pasteTail + text).slice(-16);
          if (pasteTail.includes(`${ESCAPE}[201~`)) finish("invalid");
          return;
        }
        sequence += text;
        clearTimeout(timer);
        if (sequence.startsWith(`${ESCAPE}[200~`)) {
          pasting = true;
          pasteTail = sequence.slice(-16);
          if (sequence.includes(`${ESCAPE}[201~`)) finish("invalid");
          return;
        }
        if (sequence === ESCAPE || sequence === `${ESCAPE}[` || sequence === `${ESCAPE}O` || `${ESCAPE}[200~`.startsWith(sequence)) {
          timer = setTimeout(() => { finish(sequence === ESCAPE ? "back" : "invalid"); }, 80);
          return;
        }
        switch (sequence) {
          case `${ESCAPE}[A`:
          case `${ESCAPE}OA`: finish("up"); return;
          case `${ESCAPE}[B`:
          case `${ESCAPE}OB`: finish("down"); return;
          case "\r":
          case "\n": finish("enter"); return;
          case "b": finish("back"); return;
          case "q": finish("quit"); return;
          case "?": finish("help"); return;
          case CTRL_C:
          case CTRL_D: finish("end"); return;
          default:
            if (/^[1-9]$/.test(sequence)) finish(Number(sequence));
            else finish("invalid");
        }
      };
      const state = { receive, finish };
      this.#menu = state;
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        setRawMode(true);
        // Show a confirmation only after the input drain and receiver setup. A fresh
        // key typed immediately after seeing the prompt must reach this receiver.
        if (showPrompt !== undefined && !showPrompt()) finish("invalid");
      } catch {
        finish("end");
      }
    });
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
      const done = (event: LineEvent): void => {
        if (this.#receiver === done) this.#receiver = undefined;
        signal.removeEventListener("abort", onAbort);
        resolve(event);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.listen(done);
    });
  }

  /**
   * Read one line without echo, for a key. Enter finishes, Ctrl-C or Ctrl-D cancels, Backspace
   * deletes. Nothing typed is ever echoed or stored outside the returned value.
   * Strict entry cancels on controls, escapes or multiline chunks instead of discarding them.
   */
  secret(signal: AbortSignal, maxBytes: number, mode: "key" | "strict" = "key"): Promise<SecretEntry> {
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
      const state: SecretState = { mode, maxBytes, finish, characters: [], bytes: 0, tooLong: false, rejected: false, escape: "none" };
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
    this.#ended = true;
    this.#menu?.finish("end");
    this.#secret?.finish({ kind: "cancelled" });
    this.#receiver?.({ kind: "end" });
    this.#receiver = undefined;
    if (this.#rawDraining) {
      this.#rawCancelled = true;
      try {
        this.#stream.setRawMode?.(false);
      } catch {
        // The terminal is no longer available.
      }
    }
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
    this.#inputActivity++;
    const text = typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
    if (this.#menu !== undefined) {
      this.#menu.receive(text);
      return;
    }
    if (this.#secret?.mode === "strict" && /[\r\n]./s.test(text)) {
      this.#secret.rejected = true;
    }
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
    this.#menu?.finish("end");
    this.#secret?.finish({ kind: "cancelled" });
    this.#receiver?.({ kind: "end" });
  };

  #isRawCancelled(): boolean {
    return this.#rawCancelled;
  }

  #menuEnded(signal: AbortSignal): boolean {
    return this.#closed || this.#ended || signal.aborted;
  }

  #lineCharacter(character: string): void {
    if (this.#rawDraining && (character === CTRL_C || character === CTRL_D)) {
      this.#rawCancelled = true;
      this.#buffer = "";
      this.#overlong = false;
      this.#receiver?.({ kind: "end" });
      return;
    }
    const enter = character === "\n" || (this.#rawDraining && character === "\r");
    if (!enter) {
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
    if (state.mode === "strict") {
      if (ENTER.has(character)) {
        state.finish(state.rejected ? { kind: "cancelled" } : state.tooLong ? { kind: "too_long" } : { kind: "secret", value: state.characters.join("") });
        return;
      }
      if (character === CTRL_C || character === CTRL_D) {
        state.finish({ kind: "cancelled" });
        return;
      }
      if (!BACKSPACE.has(character) && hasControlCharacters(character)) {
        state.rejected = true;
        return;
      }
    }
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
