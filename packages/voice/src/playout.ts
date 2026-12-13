import { AUDIO_FORMAT } from "@jarvis/core";

import { FRAME_SAMPLES, SILENCE } from "./pcm.js";

const framesFor = (ms: number): number => ms / AUDIO_FORMAT.frameMs;

/**
 * Playback timing. The reserve starts at 100 ms, adapts by one frame per underrun up to
 * 200 ms, and the queue holds at most 240 ms, so playback latency never exceeds that.
 */
export const PLAYOUT = {
  initialReserveFrames: framesFor(100),
  maxReserveFrames: framesFor(200),
  capacityFrames: framesFor(240),
} as const;

const CAPACITY_SAMPLES = PLAYOUT.capacityFrames * FRAME_SAMPLES;

/**
 * - `silence`: nothing queued, or waiting for the startup reserve.
 * - `audio`: a queued frame (zero-padded when the tail is shorter than a frame).
 * - `ended`: the queue stayed empty past the largest reserve, so the burst is over; silence.
 */
export type RenderKind = "silence" | "audio" | "ended";

export interface Rendered {
  readonly kind: RenderKind;
  readonly samples: Int16Array;
  /** Queued samples this render consumed (0 for silence). */
  readonly consumed: number;
}

const SILENT: Rendered = Object.freeze({ kind: "silence", samples: SILENCE, consumed: 0 });
const ENDED: Rendered = Object.freeze({ kind: "ended", samples: SILENCE, consumed: 0 });

/**
 * Clocks playback from the device tick with a bounded reserve (ported from the preview's
 * PlayoutBuffer). A burst starts after the reserve fills or after as many ticks as the reserve
 * holds. A short gap inside a burst counts one underrun when audio returns and raises the
 * reserve; a gap longer than the largest reserve ends the burst and restores the initial
 * reserve. A push that does not fit is refused whole: order is kept and nothing already
 * queued is replaced.
 */
export class PlayoutBuffer {
  readonly #ring = new Int16Array(CAPACITY_SAMPLES);
  #head = 0;
  #size = 0;
  #playing = false;
  #primingTicks = 0;
  #emptyTicks = 0;
  #target: number = PLAYOUT.initialReserveFrames;
  #underruns = 0;

  get bufferedSamples(): number {
    return this.#size;
  }

  get targetFrames(): number {
    return this.#target;
  }

  /** Underruns since construction. */
  get underruns(): number {
    return this.#underruns;
  }

  /** Queue samples; `false` when they do not fit in the remaining capacity. */
  push(samples: Int16Array): boolean {
    if (samples.length > CAPACITY_SAMPLES - this.#size) {
      return false;
    }
    const tail = (this.#head + this.#size) % CAPACITY_SAMPLES;
    const first = Math.min(samples.length, CAPACITY_SAMPLES - tail);
    this.#ring.set(samples.subarray(0, first), tail);
    if (first < samples.length) {
      this.#ring.set(samples.subarray(first), 0);
    }
    this.#size += samples.length;
    return true;
  }

  /** Drop everything queued and restart priming. The retained samples are zeroed. */
  clear(): void {
    this.#ring.fill(0);
    this.#head = 0;
    this.#size = 0;
    this.#playing = false;
    this.#primingTicks = 0;
    this.#emptyTicks = 0;
    this.#target = PLAYOUT.initialReserveFrames;
  }

  /** Produce the frame for one device tick. */
  render(): Rendered {
    if (this.#size === 0) {
      if (this.#playing) {
        this.#emptyTicks++;
        if (this.#emptyTicks > PLAYOUT.maxReserveFrames) {
          this.#playing = false;
          this.#emptyTicks = 0;
          this.#target = PLAYOUT.initialReserveFrames;
          return ENDED;
        }
      }
      return SILENT;
    }

    if (this.#emptyTicks > 0) {
      const emptyTicks = this.#emptyTicks;
      this.#emptyTicks = 0;
      this.#underruns++;
      if (this.#target < PLAYOUT.maxReserveFrames) {
        this.#target++;
        // One missed tick: give a lone returning frame one tick to build a reserve.
        if (emptyTicks === 1 && this.#size < 2 * FRAME_SAMPLES) {
          return SILENT;
        }
      }
    }

    if (!this.#playing) {
      const afterRender = this.#size - FRAME_SAMPLES;
      if (afterRender < this.#target * FRAME_SAMPLES && this.#primingTicks < this.#target) {
        this.#primingTicks++;
        return SILENT;
      }
      this.#playing = true;
      this.#primingTicks = 0;
    }

    const frame = new Int16Array(FRAME_SAMPLES);
    const take = Math.min(FRAME_SAMPLES, this.#size);
    const first = Math.min(take, CAPACITY_SAMPLES - this.#head);
    frame.set(this.#ring.subarray(this.#head, this.#head + first));
    this.#ring.fill(0, this.#head, this.#head + first);
    if (first < take) {
      frame.set(this.#ring.subarray(0, take - first), first);
      this.#ring.fill(0, 0, take - first);
    }
    this.#head = (this.#head + take) % CAPACITY_SAMPLES;
    this.#size -= take;
    return { kind: "audio", samples: frame, consumed: take };
  }
}
