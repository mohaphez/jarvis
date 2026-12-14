/**
 * MCP stdio framing: one JSON-RPC message per line, UTF-8, separated by `\n`, no embedded
 * newlines. Both directions are bounded so a module server cannot grow engine memory.
 */

/** Largest single message in either direction, in UTF-8 bytes, newline excluded. */
export const MAX_FRAME_BYTES = 256 * 1024;

const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;

export type FrameFailure = "frame_too_large" | "invalid_utf8";

/**
 * Splits a byte stream into complete lines, in arrival order. Holds at most one partial line
 * of {@link MAX_FRAME_BYTES}; a longer line is a failure, never a larger buffer.
 */
export class LineDecoder {
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  #pending: Buffer[] = [];
  #pendingBytes = 0;

  /** Complete lines in `chunk`, or the failure that ends the stream. */
  push(chunk: Buffer): string[] | FrameFailure {
    const lines: string[] = [];
    let start = 0;
    for (let index = chunk.indexOf(NEWLINE); index !== -1; index = chunk.indexOf(NEWLINE, start)) {
      const piece = chunk.subarray(start, index);
      if (this.#pendingBytes + piece.length > MAX_FRAME_BYTES) {
        return "frame_too_large";
      }
      const line = this.#take(piece);
      if (line === null) {
        return "invalid_utf8";
      }
      if (line.length > 0) {
        lines.push(line);
      }
      start = index + 1;
    }
    const rest = chunk.subarray(start);
    if (this.#pendingBytes + rest.length > MAX_FRAME_BYTES) {
      return "frame_too_large";
    }
    if (rest.length > 0) {
      // Copy: the stream may reuse its chunk buffers.
      this.#pending.push(Buffer.from(rest));
      this.#pendingBytes += rest.length;
    }
    return lines;
  }

  #take(piece: Buffer): string | null {
    let bytes = this.#pendingBytes === 0 ? piece : Buffer.concat([...this.#pending, piece]);
    this.#pending = [];
    this.#pendingBytes = 0;
    if (bytes.length > 0 && bytes[bytes.length - 1] === CARRIAGE_RETURN) {
      bytes = bytes.subarray(0, -1);
    }
    try {
      return this.#decoder.decode(bytes);
    } catch {
      return null;
    }
  }
}

/** One outgoing line, or `null` when the message exceeds {@link MAX_FRAME_BYTES}. */
export function encodeFrame(message: object): Buffer | null {
  // JSON.stringify escapes every control character, so the text holds no raw newline.
  const bytes = Buffer.from(JSON.stringify(message), "utf8");
  return bytes.length > MAX_FRAME_BYTES ? null : Buffer.concat([bytes, Buffer.of(NEWLINE)]);
}
