import { AUDIO_FORMAT } from "@jarvis/core";

/** Samples in one engine frame (20 ms at 48 kHz mono). */
export const FRAME_SAMPLES = AUDIO_FORMAT.samplesPerFrame;
/** Bytes in one engine frame of signed 16-bit little-endian PCM. */
export const FRAME_BYTES = FRAME_SAMPLES * Int16Array.BYTES_PER_ELEMENT;

/**
 * Largest absolute sample still treated as silence (about -72 dBFS). Frames at or below it
 * never count as audible playback or speech.
 */
export const SILENCE_PEAK = 8;

/** One frame of digital silence. Shared and never written to. */
export const SILENCE: Int16Array = new Int16Array(FRAME_SAMPLES);

export function isSilent(samples: Int16Array): boolean {
  for (const sample of samples) {
    if (sample > SILENCE_PEAK || sample < -SILENCE_PEAK) {
      return false;
    }
  }
  return true;
}

/** Sum of squared samples over `[start, start + length)`. */
export function energy(samples: ArrayLike<number>, start = 0, length = samples.length - start): number {
  let total = 0;
  for (let index = start; index < start + length; index++) {
    const value = samples[index] ?? 0;
    total += value * value;
  }
  return total;
}

/** Round and clip to the signed 16-bit range. */
export function toSample(value: number): number {
  return Math.max(-32_768, Math.min(32_767, Math.round(value)));
}

/**
 * Reassembles a byte stream into whole frames. Holds at most one partial frame; every complete
 * frame is handed to `onFrame` synchronously, in order, as a new array the receiver owns.
 */
export class FrameAssembler {
  readonly #partial = new Uint8Array(FRAME_BYTES);
  #filled = 0;
  readonly #onFrame: (frame: Int16Array) => void;

  constructor(onFrame: (frame: Int16Array) => void) {
    this.#onFrame = onFrame;
  }

  push(chunk: Uint8Array): void {
    let offset = 0;
    while (offset < chunk.length) {
      const take = Math.min(FRAME_BYTES - this.#filled, chunk.length - offset);
      this.#partial.set(chunk.subarray(offset, offset + take), this.#filled);
      this.#filled += take;
      offset += take;
      if (this.#filled === FRAME_BYTES) {
        this.#filled = 0;
        // A copy: the receiver may keep the frame while the next one assembles.
        this.#onFrame(new Int16Array(this.#partial.buffer.slice(0)));
      }
    }
  }
}
