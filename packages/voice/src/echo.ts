import { AUDIO_FORMAT } from "@jarvis/core";

import { FRAME_SAMPLES, energy, isSilent, toSample } from "./pcm.js";

/** Longest speaker-to-microphone delay searched: 250 ms. */
const MAX_DELAY = AUDIO_FORMAT.sampleRate / 4;
const HISTORY = MAX_DELAY + FRAME_SAMPLES;
/** Frames the reference stays live after the last audible render: the whole history. */
const HOLD_FRAMES = Math.ceil(HISTORY / FRAME_SAMPLES);
/** Coarse search runs on 4 kHz block sums; the fine search refines within one block. */
const DECIMATION = 12;
const COARSE_FRAME = FRAME_SAMPLES / DECIMATION;
const COARSE_HISTORY = HISTORY / DECIMATION;
const COARSE_LAGS = MAX_DELAY / DECIMATION;
/** Normalized correlation that proposes a path, and that keeps a confirmed path. */
const ACQUIRE_CORRELATION = 0.9;
const TRACK_CORRELATION = 0.2;
/** Samples a path may move between frames and still confirm or track. */
const DELAY_TOLERANCE = 2;
const MAX_ECHO_GAIN = 0.95;
/** Frames a confirmed path is kept with its frozen gain while correlation stays low (double talk): 500 ms. */
const DOUBLE_TALK_FRAMES = 25;

export interface EchoResult {
  /** Capture with the echo estimate removed, or the capture itself when nothing was removed. */
  readonly samples: Int16Array;
  /** Rendered audio from the last 270 ms may be in this capture. */
  readonly referenceActive: boolean;
  /** An echo path is confirmed and its estimate was removed. */
  readonly cancelled: boolean;
  /** Largest rendered frame energy still in the reference window. */
  readonly referenceEnergy: number;
}

/**
 * Single-path echo removal using the rendered PCM as reference (a simplified port of the
 * preview's CaptureProcessor). A delay is proposed when the capture correlates at least 0.9
 * with one window of the reference, confirmed when the next frame proposes the same delay,
 * and tracked within two samples. The gain is the least-squares fit, capped at 0.95, and is
 * updated only while the capture is mostly echo (correlation at least 0.9). Below that the
 * frame is treated as double talk: the gain stays frozen, the estimate is still removed, and
 * after 500 ms without correlation above 0.2 the path is dropped and searched again.
 *
 * Cost per frame is bounded: tracking is five dot products over one frame; acquisition adds a
 * coarse search over 1,001 lags of 80 block sums and a fine search over 25 offsets. Reference
 * samples live only in this object and are zeroed once playback has been silent for the whole
 * window or on `clear`.
 */
export class EchoCanceller {
  readonly #history = new Float64Array(HISTORY);
  readonly #coarseHistory = new Float64Array(COARSE_HISTORY);
  readonly #frameEnergies = new Float64Array(HOLD_FRAMES);
  readonly #coarseCapture = new Float64Array(COARSE_FRAME);
  #frameIndex = 0;
  #holdFrames = 0;
  #path: number | undefined;
  #gain = 0;
  #misses = 0;
  #candidate: number | undefined;

  clear(): void {
    this.#history.fill(0);
    this.#coarseHistory.fill(0);
    this.#frameEnergies.fill(0);
    this.#holdFrames = 0;
    this.#path = undefined;
    this.#gain = 0;
    this.#misses = 0;
    this.#candidate = undefined;
  }

  /** Pair one captured frame with the frame rendered on the same device tick. */
  process(capture: Int16Array, rendered: Int16Array): EchoResult {
    if (!this.#record(rendered)) {
      return { samples: capture, referenceActive: false, cancelled: false, referenceEnergy: 0 };
    }
    const referenceEnergy = Math.max(...this.#frameEnergies);
    const captureEnergy = energy(capture);
    if (captureEnergy === 0) {
      this.#candidate = undefined;
      return { samples: capture, referenceActive: true, cancelled: false, referenceEnergy };
    }

    if (this.#path !== undefined) {
      const tracked = this.#bestNear(capture, captureEnergy, this.#path);
      const correlation = Math.abs(tracked?.correlation ?? 0);
      if (tracked !== undefined && correlation >= ACQUIRE_CORRELATION) {
        this.#path = tracked.offset;
        this.#gain = tracked.gain;
      }
      if (correlation > TRACK_CORRELATION) {
        this.#misses = 0;
      } else if (++this.#misses > DOUBLE_TALK_FRAMES) {
        this.#path = undefined;
      }
    }
    if (this.#path === undefined) {
      const proposed = this.#acquire(capture, captureEnergy);
      const previous = this.#candidate;
      this.#candidate = proposed?.offset;
      if (proposed !== undefined && previous !== undefined && Math.abs(proposed.offset - previous) <= DELAY_TOLERANCE) {
        this.#path = proposed.offset;
        this.#gain = proposed.gain;
        this.#misses = 0;
        this.#candidate = undefined;
      }
    }
    if (this.#path === undefined) {
      return { samples: capture, referenceActive: true, cancelled: false, referenceEnergy };
    }
    const gain = this.#gain;

    const residual = new Int16Array(FRAME_SAMPLES);
    const start = this.#path;
    for (let index = 0; index < FRAME_SAMPLES; index++) {
      residual[index] = toSample((capture[index] ?? 0) - gain * (this.#history[start + index] ?? 0));
    }
    return { samples: residual, referenceActive: true, cancelled: true, referenceEnergy };
  }

  /** Shift the rendered frame into the reference. `false` when the reference is inactive. */
  #record(rendered: Int16Array): boolean {
    const audible = !isSilent(rendered);
    if (audible) {
      this.#holdFrames = HOLD_FRAMES;
    } else if (this.#holdFrames === 0) {
      return false;
    } else if (--this.#holdFrames === 0) {
      this.clear();
      return false;
    }
    this.#history.copyWithin(0, FRAME_SAMPLES);
    this.#history.set(rendered, HISTORY - FRAME_SAMPLES);
    this.#coarseHistory.copyWithin(0, COARSE_FRAME);
    blockSums(rendered, this.#coarseHistory, COARSE_HISTORY - COARSE_FRAME);
    this.#frameEnergies[this.#frameIndex] = audible ? energy(rendered) : 0;
    this.#frameIndex = (this.#frameIndex + 1) % HOLD_FRAMES;
    return true;
  }

  #fit(capture: Int16Array, captureEnergy: number, start: number): Fit | undefined {
    let cross = 0;
    let windowEnergy = 0;
    for (let index = 0; index < FRAME_SAMPLES; index++) {
      const reference = this.#history[start + index] ?? 0;
      cross += (capture[index] ?? 0) * reference;
      windowEnergy += reference * reference;
    }
    if (windowEnergy === 0) {
      return undefined;
    }
    const raw = cross / windowEnergy;
    return {
      offset: start,
      correlation: cross / Math.sqrt(windowEnergy * captureEnergy),
      gain: Math.max(-MAX_ECHO_GAIN, Math.min(MAX_ECHO_GAIN, raw)),
    };
  }

  #bestNear(capture: Int16Array, captureEnergy: number, center: number): Fit | undefined {
    let best: Fit | undefined;
    const from = Math.max(0, center - DELAY_TOLERANCE);
    const to = Math.min(MAX_DELAY, center + DELAY_TOLERANCE);
    for (let start = from; start <= to; start++) {
      const fit = this.#fit(capture, captureEnergy, start);
      if (fit !== undefined && (best === undefined || Math.abs(fit.correlation) > Math.abs(best.correlation))) {
        best = fit;
      }
    }
    return best;
  }

  #acquire(capture: Int16Array, captureEnergy: number): Fit | undefined {
    blockSums(capture, this.#coarseCapture, 0);
    const captureCoarseEnergy = energy(this.#coarseCapture);
    if (captureCoarseEnergy === 0) {
      return undefined;
    }
    // Sliding window energy over the coarse reference.
    let windowEnergy = energy(this.#coarseHistory, 0, COARSE_FRAME);
    let bestLag = -1;
    let bestScore = 0;
    for (let lag = 0; lag <= COARSE_LAGS; lag++) {
      if (lag > 0) {
        const leaving = this.#coarseHistory[lag - 1] ?? 0;
        const entering = this.#coarseHistory[lag + COARSE_FRAME - 1] ?? 0;
        windowEnergy += entering * entering - leaving * leaving;
      }
      if (windowEnergy <= 0) {
        continue;
      }
      let cross = 0;
      for (let index = 0; index < COARSE_FRAME; index++) {
        cross += (this.#coarseCapture[index] ?? 0) * (this.#coarseHistory[lag + index] ?? 0);
      }
      const score = Math.abs(cross) / Math.sqrt(windowEnergy * captureCoarseEnergy);
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }
    if (bestLag < 0) {
      return undefined;
    }
    const center = bestLag * DECIMATION;
    let best: Fit | undefined;
    for (let start = Math.max(0, center - DECIMATION); start <= Math.min(MAX_DELAY, center + DECIMATION); start++) {
      const fit = this.#fit(capture, captureEnergy, start);
      if (fit !== undefined && (best === undefined || Math.abs(fit.correlation) > Math.abs(best.correlation))) {
        best = fit;
      }
    }
    return best !== undefined && Math.abs(best.correlation) >= ACQUIRE_CORRELATION ? best : undefined;
  }
}

interface Fit {
  readonly offset: number;
  readonly correlation: number;
  readonly gain: number;
}

function blockSums(samples: ArrayLike<number>, target: Float64Array, at: number): void {
  for (let block = 0; block < COARSE_FRAME; block++) {
    let sum = 0;
    for (let index = block * DECIMATION; index < (block + 1) * DECIMATION; index++) {
      sum += samples[index] ?? 0;
    }
    target[at + block] = sum;
  }
}
