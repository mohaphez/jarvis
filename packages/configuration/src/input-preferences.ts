import { type ParseResult, parseJsonText, rejected, validate } from "@jarvis/sdk/validation";
import { z } from "zod";

export const INPUT_PREFERENCES_VERSION = 1;
/** Largest saved input-preferences file accepted, in UTF-8 bytes, including pretty printing. */
export const INPUT_PREFERENCES_MAX_BYTES = 8 * 1024;
export const MAX_INPUT_PROFILES = 16;
const UNSUPPORTED_VERSION = "unsupported_input_preferences_version";
const DUPLICATE_INPUT = "duplicate_input";

/** Opaque SHA-256 identity derived from stable PipeWire metadata; raw hardware names are never stored. */
const inputProfile = z.strictObject({
  identity: z.string().regex(/^[a-f0-9]{64}$/),
  /** Linear input gain. Jarvis never saves silence or amplification above 100%. */
  volume: z.number().gt(0).max(1),
});

export type InputVolumeProfile = z.output<typeof inputProfile>;
export type InputIdentity = Pick<InputVolumeProfile, "identity">;

/** Saving a level never enables automatic changes; that choice is independent and revocable. */
const inputPreferencesSchema = z.strictObject({
  inputPreferencesVersion: z.literal(INPUT_PREFERENCES_VERSION),
  automaticVolume: z.boolean().default(false),
  profiles: z
    .array(inputProfile)
    .max(MAX_INPUT_PROFILES)
    .default([])
    .refine((entries) => entries.every((entry, index) => entries.findIndex((other) => sameInput(other, entry)) === index), {
      error: DUPLICATE_INPUT,
    }),
});

export type SavedInputPreferences = z.output<typeof inputPreferencesSchema>;

export function parseInputPreferences(input: unknown): ParseResult<SavedInputPreferences> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const declared = (input as { inputPreferencesVersion?: unknown }).inputPreferencesVersion;
    if (declared !== undefined && declared !== INPUT_PREFERENCES_VERSION) {
      return rejected("inputPreferencesVersion", UNSUPPORTED_VERSION);
    }
  }
  return validate(inputPreferencesSchema, input);
}

export function parseInputPreferencesJson(json: string): ParseResult<SavedInputPreferences> {
  const decoded = parseJsonText(json, INPUT_PREFERENCES_MAX_BYTES);
  return decoded.ok ? parseInputPreferences(decoded.value) : decoded;
}

export function emptyInputPreferences(): SavedInputPreferences {
  const result = parseInputPreferences({ inputPreferencesVersion: INPUT_PREFERENCES_VERSION });
  if (!result.ok) {
    throw new Error("empty input preferences are invalid");
  }
  return result.value;
}

export function sameInput(left: InputIdentity, right: InputIdentity): boolean {
  return left.identity === right.identity;
}

/** Insert or replace one verified level, leaving the independent automation choice unchanged. */
export function withInputProfile(
  preferences: SavedInputPreferences,
  profile: InputVolumeProfile,
): SavedInputPreferences | null {
  const profiles = preferences.profiles.filter((entry) => !sameInput(entry, profile));
  if (profiles.length === preferences.profiles.length && profiles.length >= MAX_INPUT_PROFILES) {
    return null;
  }
  const next = parseInputPreferences({ ...preferences, profiles: [...profiles, profile] });
  return next.ok ? next.value : null;
}
