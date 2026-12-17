import { AUDIO_FORMAT } from "@jarvis/core";

import { FRAME_SAMPLES, energy, isSilent } from "./pcm.js";
import { MIN_SPEECH_ENERGY, NOISE_RATIO, SpeechDetector } from "./speech.js";

const framesFor = (ms: number): number => ms / AUDIO_FORMAT.frameMs;

/** The local microphone check: two short phases, measured in 20 ms capture frames. */
export const AUDIO_CHECK = {
  /** Quiet phase: 3 s of background. */
  quietFrames: framesFor(3_000),
  /** Speech phase: 5 s of ordinary speech. Its frames are the only ones `--playback` keeps. */
  speechFrames: framesFor(5_000),
} as const;

/** Lowest level shown: the 16-bit noise floor. Digital silence reads as this. */
const FLOOR_DBFS = -96;
const FULL_SCALE = 32_768;

/**
 * Levels of one phase. Numbers only: no samples are kept. Levels are dBFS rounded to 0.1 dB,
 * never below -96.
 */
export interface PhaseLevels {
  /** Frames measured. */
  readonly frames: number;
  /** Frames of this phase that Jarvis's speech detector confirmed as speech. */
  readonly speechFrames: number;
  /** Frames with any sample above the silence bound (about -72 dBFS). */
  readonly audibleFrames: number;
  /** RMS over the whole phase. */
  readonly rmsDbfs: number;
  /** RMS over the loudest quarter of frames: the speech level when someone talked for part of it. */
  readonly loudRmsDbfs: number;
  readonly peakDbfs: number;
  /** Samples at digital full scale. */
  readonly clippedSamples: number;
}

/** Everything the check measured, for `assessCheck` and the report. */
export interface CheckMeasurements {
  readonly quiet: PhaseLevels;
  readonly speech: PhaseLevels;
  /** Device frames dropped because the reader fell behind, both phases. */
  readonly droppedFrames: number;
}

/**
 * What the measurements show, judged only by Jarvis's own capture rules: the speech
 * detector's absolute minimum (about -40 dBFS RMS) and its 6 dB margin over background.
 * - `insufficient_audio`: the device delivered fewer frames than both phases need.
 * - `dropped_audio`: frames were dropped because Jarvis fell behind.
 * - `no_signal`: the speech phase had no audible frame at all.
 * - `clipping`: samples reached digital full scale.
 * - `quiet_speech`: speech stayed below the detector's minimum level.
 * - `quiet_phase_speech`: the detector confirmed speech during the quiet phase.
 * - `loud_background`: the quiet phase reached the detector's minimum level, but the detector
 *   confirmed no speech in it (steady sound it adapted to).
 * - `low_margin`: speech was less than 6 dB above the background.
 * - `no_speech_detected`: audible input, but the detector confirmed no speech frame.
 */
export type CheckFinding =
  | "insufficient_audio"
  | "dropped_audio"
  | "no_signal"
  | "clipping"
  | "quiet_speech"
  | "quiet_phase_speech"
  | "loud_background"
  | "low_margin"
  | "no_speech_detected";

/** RMS dBFS of the detector's minimum speech energy for one frame. */
const MIN_SPEECH_DBFS = levelDbfs(MIN_SPEECH_ENERGY / FRAME_SAMPLES);
/** The detector's required margin over its noise floor, in dB. */
const MIN_MARGIN_DB = 10 * Math.log10(NOISE_RATIO);

/** Speech level above the background, in dB (loudest speech quarter over the whole quiet phase). */
export function speechMarginDb(measurements: CheckMeasurements): number {
  return round(measurements.speech.loudRmsDbfs - measurements.quiet.rmsDbfs);
}

/** Findings in the order a person should act on them; empty when nothing stands out. */
export function assessCheck(measurements: CheckMeasurements): CheckFinding[] {
  const { quiet, speech } = measurements;
  const findings: CheckFinding[] = [];
  const delivered = quiet.frames + speech.frames + measurements.droppedFrames;
  if (delivered < AUDIO_CHECK.quietFrames + AUDIO_CHECK.speechFrames) {
    findings.push("insufficient_audio");
  }
  if (measurements.droppedFrames > 0) {
    findings.push("dropped_audio");
  }
  if (speech.frames > 0 && speech.audibleFrames === 0) {
    findings.push("no_signal");
    return findings;
  }
  if (quiet.clippedSamples + speech.clippedSamples > 0) {
    findings.push("clipping");
  }
  if (speech.frames > 0 && speech.loudRmsDbfs < MIN_SPEECH_DBFS) {
    findings.push("quiet_speech");
  }
  if (quiet.speechFrames > 0) {
    findings.push("quiet_phase_speech");
  } else if (quiet.frames > 0 && quiet.loudRmsDbfs >= MIN_SPEECH_DBFS) {
    findings.push("loud_background");
  }
  if (quiet.frames > 0 && speech.frames > 0 && speechMarginDb(measurements) < MIN_MARGIN_DB) {
    findings.push("low_margin");
  }
  if (speech.frames > 0 && speech.speechFrames === 0) {
    findings.push("no_speech_detected");
  }
  return findings;
}

/**
 * One meter per phase. Both feed one speech detector, in order, so each phase counts exactly
 * the frames it measured and the detector carries its state across the boundary as it does in
 * a conversation.
 */
export function checkMeters(): { readonly quiet: LevelMeter; readonly speech: LevelMeter } {
  const detector = new SpeechDetector();
  return {
    quiet: new LevelMeter(AUDIO_CHECK.quietFrames, detector),
    speech: new LevelMeter(AUDIO_CHECK.speechFrames, detector),
  };
}

/**
 * Accumulates the levels of up to `maxFrames` frames and counts the frames the speech detector
 * confirms. Keeps one energy number per frame and nothing else; frames beyond the bound are
 * ignored. Capture during the check carries no playback, so no echo is estimated.
 */
export class LevelMeter {
  readonly #energies: Float64Array;
  readonly #detector: SpeechDetector;
  #frames = 0;
  #speech = 0;
  #audible = 0;
  #total = 0;
  #peak = 0;
  #clipped = 0;

  constructor(maxFrames: number, detector: SpeechDetector) {
    this.#energies = new Float64Array(maxFrames);
    this.#detector = detector;
  }

  add(samples: Int16Array): void {
    if (this.#frames === this.#energies.length || samples.length !== FRAME_SAMPLES) {
      return;
    }
    const frameEnergy = energy(samples);
    this.#energies[this.#frames++] = frameEnergy;
    if (this.#detector.update({ samples, referenceActive: false, cancelled: false, echoEnergy: 0 }).speech) {
      this.#speech++;
    }
    this.#total += frameEnergy;
    if (!isSilent(samples)) {
      this.#audible++;
    }
    for (const sample of samples) {
      const magnitude = Math.abs(sample);
      if (magnitude > this.#peak) {
        this.#peak = magnitude;
      }
      if (magnitude >= FULL_SCALE - 1) {
        this.#clipped++;
      }
    }
  }

  levels(): PhaseLevels {
    const frames = this.#frames;
    const loudest = this.#energies.slice(0, frames).sort().reverse();
    const loudCount = Math.ceil(frames / 4);
    let loudTotal = 0;
    for (let index = 0; index < loudCount; index++) {
      loudTotal += loudest[index] ?? 0;
    }
    return {
      frames,
      speechFrames: this.#speech,
      audibleFrames: this.#audible,
      rmsDbfs: frames === 0 ? FLOOR_DBFS : levelDbfs(this.#total / (frames * FRAME_SAMPLES)),
      loudRmsDbfs: loudCount === 0 ? FLOOR_DBFS : levelDbfs(loudTotal / (loudCount * FRAME_SAMPLES)),
      peakDbfs: levelDbfs(this.#peak * this.#peak),
      clippedSamples: this.#clipped,
    };
  }
}

/** dBFS of a mean squared sample value, rounded and floored. */
function levelDbfs(meanSquare: number): number {
  if (meanSquare <= 0) {
    return FLOOR_DBFS;
  }
  return Math.max(FLOOR_DBFS, round(10 * Math.log10(meanSquare / (FULL_SCALE * FULL_SCALE))));
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
