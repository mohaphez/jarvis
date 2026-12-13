import { FRAME_SAMPLES, toSample } from "./pcm.js";

/** Engine frames per wake chunk: 80 ms, the openWakeWord step. */
export const WAKE_CHUNK_FRAMES = 4;
export const WAKE_CHUNK_SAMPLES = WAKE_CHUNK_FRAMES * FRAME_SAMPLES;

const DECIMATION = 3;
const TAPS = 61;
/** 16 kHz samples per chunk. */
const STEP = WAKE_CHUNK_SAMPLES / DECIMATION;
/** Each mel update also sees the previous 30 ms, as upstream does. */
const MEL_CONTEXT = 160 * 3;
const MEL_INPUT = STEP + MEL_CONTEXT;
const MEL_BINS = 32;
const MEL_WINDOW = 76;
const EMBEDDING_SIZE = 96;
const FEATURE_WINDOW = 16;

/**
 * Low-pass FIR equal to scipy `firwin(61, 1/3)`: Hamming-windowed sinc, unity DC gain. It
 * keeps 0–8 kHz before 48 kHz audio is decimated to 16 kHz.
 */
function lowPass(): Float64Array {
  const cutoff = 1 / DECIMATION;
  const middle = (TAPS - 1) / 2;
  const taps = new Float64Array(TAPS);
  let sum = 0;
  for (let index = 0; index < TAPS; index++) {
    const x = cutoff * (index - middle);
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * index) / (TAPS - 1));
    taps[index] = cutoff * sinc * window;
    sum += taps[index] ?? 0;
  }
  return taps.map((tap) => tap / sum);
}

/** Streaming 48 kHz to 16 kHz conversion with filter state carried across chunks. */
export class Downsampler {
  readonly #taps = lowPass();
  /** The previous TAPS - 1 input samples, then the current chunk. */
  readonly #input = new Float64Array(TAPS - 1 + WAKE_CHUNK_SAMPLES);

  /** One chunk of 3,840 samples at 48 kHz to 1,280 samples at 16 kHz (16-bit values). */
  process(chunk: Int16Array): Float32Array {
    const history = TAPS - 1;
    this.#input.copyWithin(0, WAKE_CHUNK_SAMPLES);
    this.#input.set(chunk, history);
    const output = new Float32Array(STEP);
    for (let step = 0; step < STEP; step++) {
      const newest = history + step * DECIMATION;
      let value = 0;
      for (let tap = 0; tap < TAPS; tap++) {
        value += (this.#taps[tap] ?? 0) * (this.#input[newest - tap] ?? 0);
      }
      output[step] = toSample(value);
    }
    return output;
  }
}

/** The three openWakeWord models, already bound to their sessions. */
export interface WakeModelRunner {
  /** Raw 16 kHz samples `[1, n]` to mel frames, flattened `[frames * 32]`. */
  melspectrogram(samples: Float32Array): Promise<Float32Array>;
  /** One window of 76 mel frames `[1, 76, 32, 1]` to one 96-value embedding. */
  embedding(window: Float32Array): Promise<Float32Array>;
  /** The last 16 embeddings `[1, 16, 96]` to the wake score. */
  score(features: Float32Array): Promise<number>;
}

export class WakeModelOutputError extends Error {
  constructor() {
    super("wake model output has an unexpected shape or value");
    this.name = "WakeModelOutputError";
  }
}

/**
 * Streaming openWakeWord features, following `openwakeword/utils.py` AudioFeatures: every
 * 80 ms the mel model runs on the newest 1,280 samples plus 480 of context, mel values are
 * transformed by `x / 10 + 2`, one embedding is taken from the last 76 mel frames, and the
 * wake model scores the last 16 embeddings. The mel window starts as ones like upstream.
 * Unlike upstream, which seeds embeddings from random noise, no score is produced until 16
 * embeddings of real audio exist (1.28 s after arming), which also covers upstream's
 * five-prediction warm-up. All buffers are fixed-size and cleared with the detector.
 */
export class WakeFeatures {
  readonly #runner: WakeModelRunner;
  readonly #raw = new Float32Array(MEL_INPUT);
  #rawFilled = 0;
  readonly #mel = new Float32Array(MEL_WINDOW * MEL_BINS).fill(1);
  readonly #features = new Float32Array(FEATURE_WINDOW * EMBEDDING_SIZE);
  #featureCount = 0;

  constructor(runner: WakeModelRunner) {
    this.#runner = runner;
  }

  /** Feed one 16 kHz chunk. Resolves to the raw score, or `undefined` while warming up. */
  async push(samples: Float32Array): Promise<number | undefined> {
    this.#raw.copyWithin(0, STEP);
    this.#raw.set(samples, MEL_CONTEXT);
    this.#rawFilled = Math.min(MEL_INPUT, this.#rawFilled + STEP);

    const mel = await this.#runner.melspectrogram(this.#raw.subarray(MEL_INPUT - this.#rawFilled));
    if (mel.length === 0 || mel.length % MEL_BINS !== 0) {
      throw new WakeModelOutputError();
    }
    const frames = Math.min(mel.length / MEL_BINS, MEL_WINDOW);
    this.#mel.copyWithin(0, frames * MEL_BINS);
    const offset = (MEL_WINDOW - frames) * MEL_BINS;
    const newest = mel.subarray(mel.length - frames * MEL_BINS);
    for (let index = 0; index < newest.length; index++) {
      const value = (newest[index] ?? Number.NaN) / 10 + 2;
      if (!Number.isFinite(value)) {
        throw new WakeModelOutputError();
      }
      this.#mel[offset + index] = value;
    }

    const embedding = await this.#runner.embedding(this.#mel);
    if (embedding.length !== EMBEDDING_SIZE || !embedding.every(Number.isFinite)) {
      throw new WakeModelOutputError();
    }
    this.#features.copyWithin(0, EMBEDDING_SIZE);
    this.#features.set(embedding, (FEATURE_WINDOW - 1) * EMBEDDING_SIZE);
    this.#featureCount = Math.min(FEATURE_WINDOW, this.#featureCount + 1);
    if (this.#featureCount < FEATURE_WINDOW) {
      return undefined;
    }
    return this.#runner.score(this.#features);
  }
}

export const WAKE_SHAPES = {
  melBins: MEL_BINS,
  melWindow: MEL_WINDOW,
  embeddingSize: EMBEDDING_SIZE,
  featureWindow: FEATURE_WINDOW,
} as const;
