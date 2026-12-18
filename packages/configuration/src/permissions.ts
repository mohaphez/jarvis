import { type ParseResult, parseJsonText, rejected, validate } from "@jarvis/sdk/validation";
import { z } from "zod";

import { type ProviderDestination, sameDestination, selection } from "./profile.js";

export const PERMISSIONS_VERSION = 1;

/** Largest saved-permissions file accepted, in UTF-8 bytes. */
export const PERMISSIONS_MAX_BYTES = 8 * 1024;

/** Most hosted destinations that can be allowed without asking. */
export const MAX_SAVED_CONNECTIONS = 16;

const UNSUPPORTED_PERMISSIONS_VERSION = "unsupported_permissions_version";
const DUPLICATE_CONNECTION = "duplicate_connection";

/**
 * One hosted voice destination the person allowed without asking: the exact provider,
 * endpoint environment and model, for the voice role only. A reasoning model, a tool or any
 * other route can never be saved here.
 */
export const voiceDestination = z.strictObject({ role: z.literal("voice"), ...selection.shape });

/**
 * What this user allowed Jarvis to do on this computer without asking again ("always").
 * Kept apart from the profile, which stays free of consent. Absent fields mean "ask": the
 * microphone check, standby listening and every hosted destination are asked about each time
 * until the person saves a choice. Nothing else is stored: no transcript, key, audio, device
 * identifier or prompt text.
 */
const permissionsSchema = z.strictObject({
  permissionsVersion: z.literal(PERMISSIONS_VERSION),
  /** `jarvis audio check` may open the microphone on this computer without asking. */
  microphoneCheck: z.boolean().default(false),
  /** A conversation may open the microphone without asking. Never covers standby or a connection. */
  conversation: z.boolean().default(false),
  /** Standby may listen on this computer for the wake word without asking. Never covers a connection. */
  wake: z.boolean().default(false),
  /** Exact hosted voice destinations a conversation may connect to without asking. */
  connections: z
    .array(voiceDestination)
    .max(MAX_SAVED_CONNECTIONS)
    .default([])
    .refine((entries) => entries.every((entry, index) => entries.findIndex((other) => sameDestination(other, entry)) === index), {
      error: DUPLICATE_CONNECTION,
    }),
});

export type SavedPermissions = z.output<typeof permissionsSchema>;

/** A local microphone use that can be saved. */
export type MicrophoneUse = "microphoneCheck" | "conversation" | "wake";

/** How long one explicit permission lasts. `always` is the only lifetime saved to disk. */
export type PermissionDuration = "once" | "process" | "always";

export function parsePermissions(input: unknown): ParseResult<SavedPermissions> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const declared = (input as { permissionsVersion?: unknown }).permissionsVersion;
    if (declared !== undefined && declared !== PERMISSIONS_VERSION) {
      return rejected("permissionsVersion", UNSUPPORTED_PERMISSIONS_VERSION);
    }
  }
  return validate(permissionsSchema, input);
}

/** Decode and validate saved-permissions text, bounded to {@link PERMISSIONS_MAX_BYTES}. */
export function parsePermissionsJson(json: string): ParseResult<SavedPermissions> {
  const decoded = parseJsonText(json, PERMISSIONS_MAX_BYTES);
  return decoded.ok ? parsePermissions(decoded.value) : decoded;
}

/** Nothing saved: every use asks. */
export function emptyPermissions(): SavedPermissions {
  const result = parsePermissions({ permissionsVersion: PERMISSIONS_VERSION });
  if (!result.ok) {
    throw new Error("empty permissions are invalid");
  }
  return result.value;
}

/** Whether `destination` exactly is saved. */
export function connectionSaved(permissions: SavedPermissions, destination: ProviderDestination): boolean {
  return permissions.connections.some((entry) => sameDestination(entry, destination));
}

/**
 * `permissions` with `destination` saved, or `null` when it cannot be: not a voice destination,
 * or the list is full. Already saved returns the same permissions.
 */
export function withConnection(permissions: SavedPermissions, destination: ProviderDestination): SavedPermissions | null {
  if (connectionSaved(permissions, destination)) {
    return permissions;
  }
  if (destination.role !== "voice" || permissions.connections.length >= MAX_SAVED_CONNECTIONS) {
    return null;
  }
  const { provider, environment, model } = destination;
  const next = parsePermissions({ ...permissions, connections: [...permissions.connections, { role: "voice", provider, environment, model }] });
  return next.ok ? next.value : null;
}
