import { type Profile, SESSION_LIMITS } from "@jarvis/configuration";

import type { EndReason, Finalization } from "./engine.js";
import type { ProviderFailure } from "./ports.js";

/** Accepted starts in one engine lifetime. Omitted means uncapped. */
export const VOICE_START_LIMITS = { minimum: 1, maximum: 10_000 } as const;

export interface VoiceUsageOptions {
  readonly maxStarts?: number;
  readonly maxSessionSeconds?: number;
}

export interface VoiceLimits {
  readonly maxStarts: number | null;
  readonly maxSessionSeconds: number;
  readonly idleSeconds: number;
}

/** Closure observations, never a statement about charges or billed time. */
export interface VoiceSessionEnd {
  readonly session: number;
  readonly reason: EndReason;
  readonly failure: ProviderFailure | null;
  readonly finalization: Finalization;
  readonly connectedMs: number;
}

/** Volatile counters for this engine only. Null allowance/remaining means uncapped. */
export interface VoiceUsage extends VoiceLimits {
  readonly startsUsed: number;
  readonly startsRemaining: number | null;
  readonly connectedMs: number;
  readonly lastEnd: VoiceSessionEnd | null;
}

/** Validate before creating adapters; the engine repeats this at its authoritative entry. */
export function validateVoiceUsageOptions(options: VoiceUsageOptions): void {
  for (const [value, limits, name] of [
    [options.maxStarts, VOICE_START_LIMITS, "max-starts"],
    [options.maxSessionSeconds, SESSION_LIMITS.maxSessionSeconds, "max-session-seconds"],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < limits.minimum || value > limits.maximum)) {
      throw new RangeError(`--${name} needs a whole number from ${String(limits.minimum)} to ${String(limits.maximum)}.`);
    }
  }
}

/** Runtime choices may only shorten the stored session limit. Nothing is persisted. */
export function effectiveVoiceLimits(profile: Profile, options: VoiceUsageOptions): VoiceLimits {
  validateVoiceUsageOptions(options);
  const maxSessionSeconds = Math.min(options.maxSessionSeconds ?? profile.session.maxSessionSeconds, profile.session.maxSessionSeconds);
  if (profile.session.idleSeconds >= maxSessionSeconds) {
    throw new RangeError("The effective idle limit must be below the maximum session duration.");
  }
  return Object.freeze({ maxStarts: options.maxStarts ?? null, maxSessionSeconds, idleSeconds: profile.session.idleSeconds });
}
