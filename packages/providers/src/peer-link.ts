/**
 * Binary framing between the provider (parent) and the WebRTC peer child over its stdin and
 * stdout pipes: `[u32 big-endian payload length][u8 kind][payload]`. Both directions are
 * bounded; a frame over {@link LINK_MAX_PAYLOAD} or of an unknown kind is a link failure.
 */
export const LINK_MAX_PAYLOAD = 40 * 1024;
const HEADER_BYTES = 5;

/** Parent to child. */
export const TO_PEER = {
  /** JSON `PeerStart`. Exactly once, first. */
  start: 1,
  /** UTF-8 answer SDP. */
  answer: 2,
  /** `[f64 big-endian capture stamp, see {@link monotonicMs}][PCM frame]`, only after start. */
  audio: 3,
  /** UTF-8 data-channel text. */
  send: 4,
  /** Close the peer and exit. */
  close: 5,
  /** Stop all outbound media now: drop queued frames and refuse later ones. Acknowledged. */
  revoke: 6,
} as const;

/** Child to parent. */
export const FROM_PEER = {
  /** UTF-8 offer SDP after ICE gathering completed. */
  offer: 101,
  /** The data channel opened. */
  open: 102,
  /** UTF-8 data-channel text, already bounded by the child. */
  message: 103,
  /** One engine frame of decoded remote PCM. */
  audio: 104,
  /** ASCII failure code; the child exits after sending it. */
  failed: 105,
  /**
   * Outbound media is revoked; nothing more will be sent. Payload: f64 big-endian
   * {@link monotonicMs} of the last RTP packet handed to the sender, or -1 if none.
   */
  revoked: 106,
} as const;

/** Bytes before the PCM in an outbound audio frame. */
export const AUDIO_STAMP_BYTES = 8;

/**
 * Milliseconds on the system monotonic clock (`CLOCK_MONOTONIC` through libuv), which parent
 * and child share, unlike `performance.now()` whose origin is per process.
 */
export function monotonicMs(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

/**
 * Sent once by the parent. The child imports nothing from the engine, so the parent passes
 * the engine frame size from `AUDIO_FORMAT`.
 */
export interface PeerStart {
  /** Data-channel messages above this many bytes fail the peer. */
  readonly maxMessageBytes: number;
  /** Samples in one engine frame (48 kHz mono). */
  readonly samplesPerFrame: number;
}

export function encodeFrame(kind: number, payload: Uint8Array): Buffer {
  if (payload.byteLength > LINK_MAX_PAYLOAD) {
    throw new RangeError("peer link frame too large");
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength);
  frame.writeUInt32BE(payload.byteLength, 0);
  frame.writeUInt8(kind, 4);
  frame.set(payload, HEADER_BYTES);
  return frame;
}

/**
 * Incremental decoder. Holds at most one partial frame, so its memory is bounded by
 * {@link LINK_MAX_PAYLOAD}. Returns `false` once the stream is invalid; feed nothing after.
 */
export class FrameReader {
  #pending: Buffer = Buffer.alloc(0);
  readonly #kinds: ReadonlySet<number>;
  readonly #onFrame: (kind: number, payload: Buffer) => void;

  constructor(kinds: Readonly<Record<string, number>>, onFrame: (kind: number, payload: Buffer) => void) {
    this.#kinds = new Set(Object.values(kinds));
    this.#onFrame = onFrame;
  }

  push(chunk: Buffer): boolean {
    let buffer = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    while (buffer.length >= HEADER_BYTES) {
      const length = buffer.readUInt32BE(0);
      const kind = buffer.readUInt8(4);
      if (length > LINK_MAX_PAYLOAD || !this.#kinds.has(kind)) {
        this.#pending = Buffer.alloc(0);
        return false;
      }
      if (buffer.length < HEADER_BYTES + length) {
        break;
      }
      this.#onFrame(kind, buffer.subarray(HEADER_BYTES, HEADER_BYTES + length));
      buffer = buffer.subarray(HEADER_BYTES + length);
    }
    // Copy the remainder so a retained partial frame never pins a large chunk.
    this.#pending = buffer.length === 0 ? Buffer.alloc(0) : Buffer.from(buffer);
    return true;
  }
}
