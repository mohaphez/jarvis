import type { EchoResult } from "./echo.js";
import { FRAME_SAMPLES, energy } from "./pcm.js";

/** Below about -40 dBFS RMS a frame is never speech. */
export const MIN_SPEECH_ENERGY = FRAME_SAMPLES * 300 * 300;
/** Initial and lowest noise floor (about -66 dBFS RMS). */
const MIN_NOISE_ENERGY = FRAME_SAMPLES * 16 * 16;
/** A frame must exceed the noise floor by 6 dB. */
export const NOISE_RATIO = 4;
/** Residual after echo removal must exceed the reference by -10 dB to count. */
const CANCELLED_REFERENCE_RATIO = 0.1;
/** Consecutive loud frames that confirm an onset (60 ms). */
const ONSET_FRAMES = 3;
/** Quiet frames that end a speech segment (200 ms). */
const HANGOVER_FRAMES = 10;
/** Noise floor rise per frame outside speech (about 1 s) and inside speech (about 10 s). */
const NOISE_RISE = 0.02;
const NOISE_RISE_IN_SPEECH = 0.002;

export interface SpeechUpdate {
  /** This frame is confirmed speech. */
  readonly speech: boolean;
  /** This frame confirmed a new speech segment. */
  readonly onset: boolean;
  /** A speech segment ended on this frame. */
  readonly ended: boolean;
}

/**
 * Energy speech detector on the echo-reduced capture. A frame counts only above the absolute
 * minimum, 6 dB above the adaptive noise floor, and above the playback reference: fully when
 * no echo path is confirmed yet, 10 dB below it once echo is being removed. Digital silence
 * and stationary background noise are never speech once the floor has adapted. Numbers only;
 * no audio is retained.
 */
export class SpeechDetector {
  #noise = MIN_NOISE_ENERGY;
  #loudRun = 0;
  #inSpeech = false;
  #quietRun = 0;

  clear(): void {
    this.#noise = MIN_NOISE_ENERGY;
    this.#loudRun = 0;
    this.#inSpeech = false;
    this.#quietRun = 0;
  }

  update(echo: EchoResult): SpeechUpdate {
    const frameEnergy = energy(echo.samples);
    let threshold = Math.max(MIN_SPEECH_ENERGY, this.#noise * NOISE_RATIO);
    if (echo.referenceActive) {
      threshold = Math.max(
        threshold,
        echo.cancelled ? echo.referenceEnergy * CANCELLED_REFERENCE_RATIO : echo.referenceEnergy,
      );
    }
    const loud = frameEnergy > threshold;
    this.#adaptNoise(frameEnergy, loud);

    if (loud) {
      this.#quietRun = 0;
      this.#loudRun = Math.min(this.#loudRun + 1, ONSET_FRAMES);
      if (this.#inSpeech) {
        return SPEECH;
      }
      if (this.#loudRun === ONSET_FRAMES) {
        this.#inSpeech = true;
        return ONSET;
      }
      return QUIET;
    }
    this.#loudRun = 0;
    if (this.#inSpeech && ++this.#quietRun >= HANGOVER_FRAMES) {
      this.#inSpeech = false;
      this.#quietRun = 0;
      return ENDED;
    }
    return QUIET;
  }

  #adaptNoise(frameEnergy: number, loud: boolean): void {
    if (frameEnergy < this.#noise) {
      this.#noise = Math.max(MIN_NOISE_ENERGY, frameEnergy);
    } else {
      this.#noise += (frameEnergy - this.#noise) * (loud ? NOISE_RISE_IN_SPEECH : NOISE_RISE);
    }
  }
}

const QUIET: SpeechUpdate = Object.freeze({ speech: false, onset: false, ended: false });
const SPEECH: SpeechUpdate = Object.freeze({ speech: true, onset: false, ended: false });
const ONSET: SpeechUpdate = Object.freeze({ speech: true, onset: true, ended: false });
const ENDED: SpeechUpdate = Object.freeze({ speech: false, onset: false, ended: true });
