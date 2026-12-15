import { WAKE_THRESHOLD } from "./linux-voice.js";
import type { WakeScoreSample } from "./wake.js";

/** Bounded numeric observations from one isolated detector arm. */
export interface WakeScoreSummary {
  readonly scores: number;
  readonly peakScore: number | null;
  readonly peakSignalDbfs: number | null;
  readonly warmups: number;
  readonly drops: number;
}

/** Keeps only aggregate values for one trial or calibration interval. */
export class WakeScoreAccumulator {
  #scores = 0;
  #peakScore: number | null = null;
  #peakSignalDbfs: number | null = null;

  add(sample: WakeScoreSample): void {
    this.#scores++;
    this.#peakScore = this.#peakScore === null ? sample.value : Math.max(this.#peakScore, sample.value);
    this.#peakSignalDbfs =
      this.#peakSignalDbfs === null ? sample.signalDbfs : Math.max(this.#peakSignalDbfs, sample.signalDbfs);
  }

  summary(warmups: number, drops: number): WakeScoreSummary {
    return {
      scores: this.#scores,
      peakScore: this.#peakScore,
      peakSignalDbfs: this.#peakSignalDbfs,
      warmups,
      drops,
    };
  }
}

const MIN_SCORES = 4;
const MIN_SPEECH_SEPARATION = 0.15;
const MAX_PEAK_SPREAD = 0.15;
const QUIET_MARGIN = 0.1;
const PEAK_MARGIN = 0.05;

/**
 * Select a threshold only when three separate attempts have enough scores, no inference drops,
 * close peaks and clear separation from the quiet control. The candidate keeps a 0.10 quiet
 * margin and approaches the lowest speech peak from below; otherwise the caller keeps 0.5.
 */
export function recommendWakeThreshold(
  quiet: WakeScoreSummary,
  attempts: readonly WakeScoreSummary[],
  current: number = WAKE_THRESHOLD.default,
): number | null {
  const measurements = [quiet, ...attempts];
  if (
    attempts.length !== 3 ||
    measurements.some((summary) => summary.scores < MIN_SCORES || summary.drops > 0 || summary.peakScore === null) ||
    quiet.peakScore === null
  ) {
    return null;
  }
  const peaks = attempts.map((summary) => summary.peakScore).filter((peak): peak is number => peak !== null);
  const lowest = Math.min(...peaks);
  const highest = Math.max(...peaks);
  if (lowest - quiet.peakScore < MIN_SPEECH_SEPARATION || highest - lowest > MAX_PEAK_SPREAD) {
    return null;
  }
  const floor = Math.max(WAKE_THRESHOLD.minimum, quiet.peakScore + QUIET_MARGIN, lowest - PEAK_MARGIN);
  const threshold = Math.min(current, Math.ceil((floor - 1e-9) * 100) / 100);
  return threshold <= lowest && threshold - quiet.peakScore >= QUIET_MARGIN - 1e-9 ? threshold : null;
}
