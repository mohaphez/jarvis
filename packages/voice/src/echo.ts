import { AUDIO_FORMAT } from "@jarvis/core";

import { FRAME_SAMPLES, energy, isSilent, toSample } from "./pcm.js";

/**
 * Longest speaker-to-microphone delay searched: 500 ms. Covers the playback pipe, PipeWire and
 * a Bluetooth link on top of the acoustic path.
 */
const MAX_DELAY = AUDIO_FORMAT.sampleRate / 2;
const HISTORY = MAX_DELAY + FRAME_SAMPLES;
/** Frames the reference stays live after the last audible render: the whole history. */
const HOLD_FRAMES = Math.ceil(HISTORY / FRAME_SAMPLES);
/** Rendered frames whose echo can reach one capture frame: the current one and the whole history. */
const ECHO_TAPS = HOLD_FRAMES + 1;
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
/** Largest echo gain removed: +12 dB, for a loud speaker close to a sensitive microphone. */
const MAX_ECHO_GAIN = 4;
/** Frames a confirmed path is kept with its frozen gain while correlation stays low (double talk): 500 ms. */
const DOUBLE_TALK_FRAMES = 25;
/**
 * Echo energy not yet learned, per rendered frame energy at each delay: -6 dB at the start.
 * The echo is assumed to come from one unknown delay, so the bounds are combined by their
 * largest product, never summed: before anything is learned a frame must be louder than the
 * loudest rendered frame of the last 520 ms to count as speech (the level the previous gate
 * required).
 */
const INITIAL_UNLEARNED = 1 / 4;
/** Learned echo energy per rendered frame energy at one delay: at most +12 dB. */
const MAX_COUPLING = 16;
const COUPLING_STEP = 0.3;
/** Correlation with the reference above which a capture frame is taken as mostly echo. */
const ECHO_DOMINANT_CORRELATION = 0.6;
/** Smoothing of the share of echo energy that path removal leaves: about 20 frames. */
const RESIDUAL_SMOOTHING = 0.05;

export interface EchoResult {
  /** Capture with the echo estimate removed, or the capture itself when nothing was removed. */
  readonly samples: Int16Array;
  /** Rendered audio from the last 520 ms may be in this capture. */
  readonly referenceActive: boolean;
  /** A confirmed or newly proposed echo path estimate was removed. */
  readonly cancelled: boolean;
  /** Estimated playback echo energy still in `samples`; 0 when the reference is inactive. */
  readonly echoEnergy: number;
}

/**
 * Echo removal and echo energy estimation using the rendered PCM as reference.
 *
 * Removal is single-path (a simplified port of the preview's CaptureProcessor). A delay up to
 * 500 ms is proposed when the capture correlates at least 0.9 with one window of the
 * reference and removed immediately, so the first echo does not reach speech detection for two
 * frames. A path is confirmed when the next frame proposes the same delay and tracked within
 * two samples. The gain is the least-squares fit, capped at +12 dB, and is updated only while the
 * capture is mostly echo (correlation at least 0.9). Below that the frame is treated as double
 * talk: the gain stays frozen, the estimate is still removed, and after 500 ms without
 * correlation above 0.2 the path is dropped and searched again.
 *
 * The echo energy estimate covers what single-path removal leaves: reflections, a room tail,
 * drift and a path not yet confirmed. It predicts the capture's echo energy from the energies
 * of the rendered frames at every delay up to 500 ms, one learned coefficient per 20 ms of
 * delay, plus one bound for echo not learned yet, applied once to the loudest rendered frame.
 * A frame with less energy than predicted always lowers the prediction: it proves the echo was
 * at most that loud. A frame with more raises it only when it correlates at least 0.6 with the
 * reference on a confirmed path or at the same delay as the previous frame, so independent
 * speech over playback, including chance matches at one of 2,001 lags, is not learned as echo. While a path is
 * removed, the prediction is scaled by the share of energy removal left on such frames,
 * smoothed over about 400 ms and restarted at 1 for each new path. During acquisition, the
 * coherent share of the current residual is also included once its delay repeats; this covers
 * the first reflected arrival without changing the detector's thresholds or its confirmed-path
 * double-talk rule. The coefficients are numbers derived from levels, never audio; they last
 * for the session and are reset on `clear`.
 *
 * Cost per frame is bounded: tracking is five dot products over one frame; acquisition adds a
 * coarse search over 2,001 lags of 80 block sums and a fine search over 25 offsets; the
 * energy estimate is a few passes over 27 coefficients. Reference samples live only in this
 * object and are zeroed once playback has been silent for the whole window or on `clear`.
 */
export class EchoCanceller {
  readonly #history = new Float64Array(HISTORY);
  readonly #coarseHistory = new Float64Array(COARSE_HISTORY);
  /** Rendered frame energies, newest at `#frameIndex`. */
  readonly #frameEnergies = new Float64Array(ECHO_TAPS);
  /** Echo energy per rendered frame energy, by delay in frames. */
  readonly #coupling = new Float64Array(ECHO_TAPS);
  /** Bound on echo not explained by `#coupling`, per rendered frame energy, by delay in frames. */
  readonly #unlearned = new Float64Array(ECHO_TAPS).fill(INITIAL_UNLEARNED);
  readonly #coarseCapture = new Float64Array(COARSE_FRAME);
  #frameIndex = 0;
  #holdFrames = 0;
  #path: number | undefined;
  #gain = 0;
  #misses = 0;
  #candidate: number | undefined;
  /** Delay of the previous acquisition's best correlation, whatever its value. */
  #lastBest: number | undefined;
  /** Smoothed residual and capture energy of mostly-echo frames since the path was confirmed. */
  #residualEnergy = 0;
  #echoCaptureEnergy = 0;

  /** Forget everything: reference audio, the path and the learned echo levels. */
  clear(): void {
    this.#clearReference();
    this.#coupling.fill(0);
    this.#unlearned.fill(INITIAL_UNLEARNED);
  }

  /** Pair one captured frame with the frame rendered on the same device tick. */
  process(capture: Int16Array, rendered: Int16Array): EchoResult {
    if (!this.#record(rendered)) {
      return { samples: capture, referenceActive: false, cancelled: false, echoEnergy: 0 };
    }
    const captureEnergy = energy(capture);
    const predicted = this.#predictEcho();
    if (captureEnergy === 0) {
      // Digital silence: no echo reached the capture at all.
      this.#candidate = undefined;
      this.#lastBest = undefined;
      this.#learnEcho(0, predicted, 0);
      return { samples: capture, referenceActive: true, cancelled: false, echoEnergy: predicted };
    }

    // Correlation that counts as echo evidence: a confirmed path's, or an acquisition best that
    // repeats the previous frame's delay. A one-off best over 2,001 lags can be chance.
    let correlation = 0;
    let acquiring = false;
    let estimate: Fit | undefined;
    if (this.#path !== undefined) {
      this.#lastBest = undefined;
      const tracked = this.#bestNear(capture, captureEnergy, this.#path);
      correlation = Math.abs(tracked?.correlation ?? 0);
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
      acquiring = true;
      const best = this.#acquire(capture, captureEnergy);
      const bestCorrelation = Math.abs(best?.correlation ?? 0);
      const lastBest = this.#lastBest;
      this.#lastBest = best?.offset;
      if (best !== undefined && lastBest !== undefined && Math.abs(best.offset - lastBest) <= DELAY_TOLERANCE) {
        correlation = bestCorrelation;
      }
      const proposed = bestCorrelation >= ACQUIRE_CORRELATION ? best : undefined;
      estimate = proposed;
      const previous = this.#candidate;
      this.#candidate = proposed?.offset;
      if (proposed !== undefined && previous !== undefined && Math.abs(proposed.offset - previous) <= DELAY_TOLERANCE) {
        this.#path = proposed.offset;
        this.#gain = proposed.gain;
        this.#misses = 0;
        this.#candidate = undefined;
        this.#residualEnergy = 0;
        this.#echoCaptureEnergy = 0;
      }
    }
    this.#learnEcho(captureEnergy, predicted, correlation);
    if (this.#path === undefined && estimate === undefined) {
      return { samples: capture, referenceActive: true, cancelled: false, echoEnergy: predicted };
    }

    const gain = this.#path === undefined ? (estimate?.gain ?? 0) : this.#gain;
    const residual = new Int16Array(FRAME_SAMPLES);
    const start = this.#path ?? estimate?.offset ?? 0;
    for (let index = 0; index < FRAME_SAMPLES; index++) {
      residual[index] = toSample((capture[index] ?? 0) - gain * (this.#history[start + index] ?? 0));
    }
    const residualEnergy = energy(residual);
    if (correlation >= ECHO_DOMINANT_CORRELATION) {
      this.#residualEnergy += (residualEnergy - this.#residualEnergy) * RESIDUAL_SMOOTHING;
      this.#echoCaptureEnergy += (captureEnergy - this.#echoCaptureEnergy) * RESIDUAL_SMOOTHING;
    }
    const residualShare = this.#echoCaptureEnergy > 0 ? Math.min(1, this.#residualEnergy / this.#echoCaptureEnergy) : 1;
    const acquisitionEcho = acquiring ? residualEnergy * correlation * correlation : 0;
    return { samples: residual, referenceActive: true, cancelled: true, echoEnergy: Math.max(predicted * residualShare, acquisitionEcho) };
  }

  /** Zero the reference and the path; the learned echo levels stay. */
  #clearReference(): void {
    this.#history.fill(0);
    this.#coarseHistory.fill(0);
    this.#frameEnergies.fill(0);
    this.#holdFrames = 0;
    this.#path = undefined;
    this.#gain = 0;
    this.#misses = 0;
    this.#candidate = undefined;
    this.#lastBest = undefined;
    this.#residualEnergy = 0;
    this.#echoCaptureEnergy = 0;
  }

  /** Shift the rendered frame into the reference. `false` when the reference is inactive. */
  #record(rendered: Int16Array): boolean {
    const audible = !isSilent(rendered);
    if (audible) {
      this.#holdFrames = HOLD_FRAMES;
    } else if (this.#holdFrames === 0) {
      return false;
    } else if (--this.#holdFrames === 0) {
      this.#clearReference();
      return false;
    }
    this.#history.copyWithin(0, FRAME_SAMPLES);
    this.#history.set(rendered, HISTORY - FRAME_SAMPLES);
    this.#coarseHistory.copyWithin(0, COARSE_FRAME);
    blockSums(rendered, this.#coarseHistory, COARSE_HISTORY - COARSE_FRAME);
    this.#frameIndex = (this.#frameIndex + 1) % ECHO_TAPS;
    this.#frameEnergies[this.#frameIndex] = audible ? energy(rendered) : 0;
    return true;
  }

  /** Learned echo summed over every delay, plus the largest unlearned bound of any one delay. */
  #predictEcho(): number {
    return this.#learnedEcho() + this.#unlearnedEcho();
  }

  #learnedEcho(): number {
    let learned = 0;
    for (let delay = 0; delay < ECHO_TAPS; delay++) {
      learned += (this.#coupling[delay] ?? 0) * renderedAt(this.#frameEnergies, this.#frameIndex, delay);
    }
    return learned;
  }

  #unlearnedEcho(): number {
    let largest = 0;
    for (let delay = 0; delay < ECHO_TAPS; delay++) {
      largest = Math.max(largest, (this.#unlearned[delay] ?? 0) * renderedAt(this.#frameEnergies, this.#frameIndex, delay));
    }
    return largest;
  }

  /**
   * Learn from one frame. The capture energy bounds the echo not yet explained: an echo at
   * delay `d` would bring at least its coupling times the frame rendered `d` frames ago, so
   * each delay's unlearned bound drops to what this frame allows. Bounds never rise. Then one
   * normalized least-squares step moves the learned coefficients from `predicted` towards the
   * capture energy: lowering is always allowed; raising needs the capture to be mostly echo
   * (evidence `correlation` with the reference at least 0.6).
   */
  #learnEcho(captureEnergy: number, predicted: number, correlation: number): void {
    const unexplained = Math.max(0, captureEnergy - this.#learnedEcho());
    for (let delay = 0; delay < ECHO_TAPS; delay++) {
      const rendered = renderedAt(this.#frameEnergies, this.#frameIndex, delay);
      if (rendered > 0) {
        this.#unlearned[delay] = Math.min(this.#unlearned[delay] ?? 0, unexplained / rendered);
      }
    }
    const error = captureEnergy - predicted;
    if (error > 0 && correlation < ECHO_DOMINANT_CORRELATION) {
      return;
    }
    const norm = energy(this.#frameEnergies);
    if (norm === 0) {
      return;
    }
    const step = (COUPLING_STEP * error) / norm;
    for (let delay = 0; delay < ECHO_TAPS; delay++) {
      const updated = (this.#coupling[delay] ?? 0) + step * renderedAt(this.#frameEnergies, this.#frameIndex, delay);
      this.#coupling[delay] = Math.max(0, Math.min(MAX_COUPLING, updated));
    }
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

  /** The best-correlated delay over the whole history, whatever its correlation. */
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
    return best;
  }
}

/** The frame energy `delay` frames before `newest` in a ring of `ECHO_TAPS` energies. */
function renderedAt(rendered: Float64Array, newest: number, delay: number): number {
  return rendered[(newest - delay + ECHO_TAPS) % ECHO_TAPS] ?? 0;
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
