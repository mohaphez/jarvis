import { type ParseResult, parseJsonText, rejected, validate } from "@jarvis/sdk/validation";
import { z } from "zod";

export const PROFILE_VERSION = 1;

/** Largest profile file accepted, in UTF-8 bytes. */
export const PROFILE_MAX_BYTES = 16 * 1024;

/**
 * Session limits a profile may choose, in seconds. Defaults are the maximums: 900 s per
 * session, 60 s without activity. A profile can shorten them, never extend them.
 */
export const SESSION_LIMITS = {
  maxSessionSeconds: { minimum: 60, maximum: 900 },
  idleSeconds: { minimum: 10, maximum: 60 },
} as const;

const UNSUPPORTED_PROFILE_VERSION = "unsupported_profile_version";
const IDLE_NOT_BELOW_MAXIMUM = "idle_not_below_maximum";

const providerId = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/);
const environmentId = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/);
const modelId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/)
  .refine((value) => !value.split("/").some((segment) => segment === "" || segment === "." || segment === ".."), {
    error: "invalid_model",
  });

/**
 * Where one role's traffic goes: the provider adapter, the endpoint environment it uses
 * (for example a hosted route or a direct API) and the model. All three are part of the
 * destination a consent decision is bound to. Contains no credential. Saved permissions
 * (`permissions.ts`) reuse these rules for the destinations they name.
 */
export const selection = z.strictObject({
  provider: providerId,
  environment: environmentId,
  model: modelId,
});

const session = z
  .strictObject({
    maxSessionSeconds: z
      .int()
      .min(SESSION_LIMITS.maxSessionSeconds.minimum)
      .max(SESSION_LIMITS.maxSessionSeconds.maximum),
    idleSeconds: z.int().min(SESSION_LIMITS.idleSeconds.minimum).max(SESSION_LIMITS.idleSeconds.maximum),
  })
  .refine((value) => value.idleSeconds < value.maxSessionSeconds, {
    error: IDLE_NOT_BELOW_MAXIMUM,
    path: ["idleSeconds"],
  });

const DEFAULT_SESSION = {
  maxSessionSeconds: SESSION_LIMITS.maxSessionSeconds.maximum,
  idleSeconds: SESSION_LIMITS.idleSeconds.maximum,
};

/**
 * Absent fields take safe defaults: no voice or reasoning destination, the maximum session
 * limits and diagnostics off. A present field that is malformed rejects the whole profile.
 * The profile holds no consent, grant, credential, module or conversation text.
 */
const profileSchema = z.strictObject({
  profileVersion: z.literal(PROFILE_VERSION),
  voice: selection.nullable().default(null),
  reasoning: selection.nullable().default(null),
  session: session.default(DEFAULT_SESSION),
  diagnostics: z.strictObject({ enabled: z.boolean() }).default({ enabled: false }),
});

export type Profile = z.output<typeof profileSchema>;
export type ProviderSelection = z.output<typeof selection>;
export type ProviderRole = "voice" | "reasoning";

/** A provider selection bound to the role it serves. Consent is granted per destination. */
export interface ProviderDestination extends ProviderSelection {
  readonly role: ProviderRole;
}

export function parseProfile(input: unknown): ParseResult<Profile> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const declared = (input as { profileVersion?: unknown }).profileVersion;
    if (declared !== undefined && declared !== PROFILE_VERSION) {
      return rejected("profileVersion", UNSUPPORTED_PROFILE_VERSION);
    }
  }
  return validate(profileSchema, input);
}

/** Decode and validate profile text, bounded to {@link PROFILE_MAX_BYTES}. */
export function parseProfileJson(json: string): ParseResult<Profile> {
  const decoded = parseJsonText(json, PROFILE_MAX_BYTES);
  return decoded.ok ? parseProfile(decoded.value) : decoded;
}

/** The profile a new user starts with: nothing selected, nothing consented. */
export function defaultProfile(): Profile {
  const result = parseProfile({ profileVersion: PROFILE_VERSION });
  if (!result.ok) {
    throw new Error("default profile is invalid");
  }
  return result.value;
}

/** The destination configured for `role`, or `null` when the role is not configured. */
export function destinationOf(profile: Profile, role: ProviderRole): ProviderDestination | null {
  const chosen = profile[role];
  return chosen === null ? null : Object.freeze({ role, ...chosen });
}

/** Exact destination equality. The only comparison consent binding may use. */
export function sameDestination(a: ProviderDestination, b: ProviderDestination): boolean {
  return a.role === b.role && a.provider === b.provider && a.environment === b.environment && a.model === b.model;
}
