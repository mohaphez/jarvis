import type { VoiceLimits, VoiceUsage } from "@jarvis/core";
import { WAKE_THRESHOLD } from "@jarvis/voice";

export function parseWakeThreshold(text: string): number | null {
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(text)) {
    return null;
  }
  const value = Number(text);
  return Number.isFinite(value) && value >= WAKE_THRESHOLD.minimum && value <= WAKE_THRESHOLD.maximum ? value : null;
}

/** CLI integers reject signs, decimals, exponent notation, whitespace and unsafe values. */
export function parseUsageInteger(text: string, limits: { readonly minimum: number; readonly maximum: number }): number | null {
  if (!/^[0-9]+$/.test(text)) {
    return null;
  }
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= limits.minimum && value <= limits.maximum ? value : null;
}

export function limitLine(limits: VoiceLimits): string {
  const starts = limits.maxStarts === null ? "uncapped" : String(limits.maxStarts);
  return `Voice limits: ${starts} ${limits.maxStarts === 1 ? "start" : "starts"} this run, ${String(limits.maxSessionSeconds)} s per session, ${String(limits.idleSeconds)} s idle. Type usage for details.`;
}

export function usageLines(usage: VoiceUsage): string[] {
  return [
    "Voice usage for this Jarvis run only. Counters reset when Jarvis restarts and are not saved.",
    `  Accepted starts used: ${String(usage.startsUsed)}.`,
    usage.maxStarts === null
      ? "  Starts: uncapped."
      : `  Start limit: ${String(usage.maxStarts)}; remaining: ${String(usage.startsRemaining)}.`,
    `  Effective session maximum: ${String(usage.maxSessionSeconds)} seconds from accepted start, including setup.`,
    `  Effective quiet limit: ${String(usage.idleSeconds)} seconds.`,
    `  Cumulative connected time: ${(usage.connectedMs / 1000).toFixed(1)} seconds, including the live session; setup and teardown excluded.`,
    "Accepted starts include hosted denial and connection failure. Local microphone refusal uses no start.",
    "No confirmed monetary totals are available. These are not charged calls or billed time, and do not imply zero cost.",
    "Reasoning and job budgets are separate from voice usage.",
  ];
}
