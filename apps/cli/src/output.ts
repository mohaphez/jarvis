import { constants, openSync, write, writeSync } from "node:fs";

import { hasControlCharacters } from "@jarvis/sdk";

/** Most text queued for one descriptor, in UTF-8 bytes. Older text is dropped first. */
const MAX_QUEUED_BYTES = 64 * 1024;
/** Retry delay after a nonblocking descriptor reported that it is full. */
const RETRY_MS = 25;
/** Largest private block written in one direct attempt. */
const MAX_DIRECT_BYTES = 8 * 1024;

/** A direct attempt wrote everything, part of it (the rest is dropped) or nothing. */
export type DirectWrite = "written" | "partial" | "refused";

/** Standard output or error as Node provides it. */
export interface OutputStream extends NodeJS.WritableStream {
  readonly fd: number;
  readonly isTTY?: boolean;
  readonly columns?: number;
}

/** Writes one chunk and reports whether it reached the descriptor. */
type ChunkWriter = (chunk: Buffer, done: (written: boolean) => void) => void;

/**
 * Terminal output that never blocks the event loop or grows without bound.
 *
 * At most one chunk is in flight; everything else waits in a bounded queue whose oldest text
 * is dropped. A reader that goes away (`EPIPE`) disables the output instead of
 * crashing the process.
 * - Terminal: Node writes to a terminal synchronously, and a blocking write on the thread pool
 *   keeps process exit waiting, so a paused terminal (Ctrl-S) would hold shutdown or exit.
 *   The terminal is opened again as a separate nonblocking file description: a full or
 *   paused terminal answers `EAGAIN`, the chunk is retried on a timer that does not keep the
 *   process alive, and nothing ever waits in the kernel. The shared descriptor, its flags and
 *   the terminal's settings stay untouched. When that reopen fails, the output is
 *   unavailable: it writes nothing at all, never through Node's synchronous terminal writer.
 *   Interactive commands refuse to start on it (see `available`).
 * - Pipe or file: Node's own asynchronous stream. A stalled pipe holds one chunk in memory
 *   and never delays exit.
 */
export class TerminalOutput {
  readonly #stream: OutputStream;
  /** Writing to a terminal: transcript text and line editing are shown only then. */
  readonly interactive: boolean;
  /**
   * `false` for a terminal that could not be opened nonblocking. Such an output drops
   * everything, so nothing that depends on the person seeing a prompt may run on it.
   */
  readonly available: boolean;
  readonly #writeChunk: ChunkWriter;
  /** The separate nonblocking terminal description, or `null` for a pipe, a file or a failed reopen. */
  readonly #terminal: number | null;
  readonly #queue: Buffer[] = [];
  readonly #drained: (() => void)[] = [];
  #queuedBytes = 0;
  #writing = false;
  #closed = false;

  constructor(stream: OutputStream) {
    this.#stream = stream;
    this.interactive = stream.isTTY === true;
    const terminal = this.interactive ? reopenNonblocking(stream.fd) : null;
    this.#terminal = terminal;
    this.available = !this.interactive || terminal !== null;
    if (this.interactive) {
      this.#closed = terminal === null;
      this.#writeChunk = (chunk, done) => {
        if (terminal === null) {
          done(false);
        } else {
          writeDescriptor(terminal, chunk, done);
        }
      };
    } else {
      stream.on("error", () => {
        this.#close();
      });
      this.#writeChunk = (chunk, done) => {
        stream.write(chunk, (error) => {
          done(error === undefined || error === null);
        });
      };
    }
  }

  get columns(): number {
    const width = this.#stream.columns;
    return width !== undefined && Number.isInteger(width) && width >= 20 ? Math.min(width, 120) : 80;
  }

  write(text: string): void {
    if (this.#closed || text === "") {
      return;
    }
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > MAX_QUEUED_BYTES) {
      return;
    }
    while (this.#queuedBytes + bytes.length > MAX_QUEUED_BYTES) {
      const oldest = this.#queue.shift();
      if (oldest === undefined) {
        break;
      }
      this.#queuedBytes -= oldest.length;
    }
    this.#queue.push(bytes);
    this.#queuedBytes += bytes.length;
    this.#pump();
  }

  line(text = ""): void {
    this.write(`${text}\n`);
  }

  get privateTerminal(): boolean {
    return this.#terminal !== null && !this.#closed;
  }

  /**
   * One immediate nonblocking attempt for private text, outside the queue. Only an open
   * terminal with nothing queued or in flight accepts it; a pipe, file, closed or busy output
   * refuses. Nothing is retried or queued: after a partial write the rest is dropped.
   */
  writeNow(text: string): DirectWrite {
    const terminal = this.#terminal;
    const bytes = Buffer.from(text, "utf8");
    if (terminal === null || this.#closed || this.#writing || this.#queue.length > 0 || bytes.length === 0 || bytes.length > MAX_DIRECT_BYTES) {
      return "refused";
    }
    let written: number;
    try {
      written = writeSync(terminal, bytes, 0, bytes.length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") {
        this.#close();
      }
      return "refused";
    }
    return written === bytes.length ? "written" : written === 0 ? "refused" : "partial";
  }

  /** Resolves `true` once everything queued was written, or `false` at the deadline. */
  drain(timeoutMs: number): Promise<boolean> {
    if (this.#idle()) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      // Referenced on purpose: it keeps the caller's await alive until the deadline. If the
      // loop emptied instead, Node would print an unsettled-await warning with a synchronous
      // write to a possibly paused terminal and hang there.
      const timer = setTimeout(() => {
        resolve(false);
      }, timeoutMs);
      this.#drained.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  #idle(): boolean {
    return this.#closed || (!this.#writing && this.#queue.length === 0);
  }

  #pump(): void {
    if (this.#writing || this.#closed || this.#queue.length === 0) {
      return;
    }
    const chunk = Buffer.concat(this.#queue.splice(0), this.#queuedBytes);
    this.#queuedBytes = 0;
    this.#writing = true;
    this.#writeChunk(chunk, (written) => {
      if (!written) {
        this.#close();
        return;
      }
      this.#writing = false;
      if (this.#queue.length > 0) {
        this.#pump();
      } else {
        this.#settleDrained();
      }
    });
  }

  #close(): void {
    this.#closed = true;
    this.#writing = false;
    this.#queue.length = 0;
    this.#queuedBytes = 0;
    this.#settleDrained();
  }

  #settleDrained(): void {
    for (const settle of this.#drained.splice(0)) {
      settle();
    }
  }
}

/**
 * A separate nonblocking open of the terminal behind `fd`, or `null` when it cannot be opened
 * (then the output is unavailable). Opening `/proc/self/fd/N` creates a new file description,
 * so `O_NONBLOCK` never reaches the descriptor shared with the shell.
 */
function reopenNonblocking(fd: number): number | null {
  try {
    return openSync(`/proc/self/fd/${String(fd)}`, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch {
    return null;
  }
}

/** Write all of `chunk` to `fd` on the thread pool, retrying while a nonblocking descriptor is full. */
function writeDescriptor(fd: number, chunk: Buffer, done: (written: boolean) => void): void {
  write(fd, chunk, 0, chunk.length, null, (error, written) => {
    if (error !== null) {
      if (error.code === "EAGAIN") {
        setTimeout(() => {
          writeDescriptor(fd, chunk, done);
        }, RETRY_MS).unref();
      } else {
        done(false);
      }
      return;
    }
    if (written < chunk.length) {
      writeDescriptor(fd, chunk.subarray(written), done);
    } else {
      done(true);
    }
  });
}

/**
 * Text from outside the CLI (provider transcripts) made safe for a terminal: control
 * characters, line separators and bidirectional overrides become spaces, so it cannot move the
 * cursor, rewrite earlier lines or reorder a prompt.
 */
export function terminalSafe(text: string): string {
  if (!hasControlCharacters(text)) {
    return text;
  }
  let safe = "";
  for (const character of text) {
    safe += hasControlCharacters(character) ? " " : character;
  }
  return safe;
}
