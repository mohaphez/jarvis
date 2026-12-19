import { hasControlCharacters, utf8ByteLength } from "@jarvis/sdk";

import type { IndependentInboxEntry } from "./inbox.js";

/** Bounded refusal/failure reasons shared by capability adapters and status views. */
export type CapabilityReason =
  | "unavailable"
  | "locked"
  | "disabled"
  | "not_approved"
  | "changed"
  | "invalid_input"
  | "denied"
  | "cancelled"
  | "expired"
  | "timeout"
  | "busy"
  | "unsupported"
  | "preparation_failed"
  | "storage"
  | "output_too_large"
  | "output_invalid"
  | "not_current"
  | "reconcile_required"
  | "unknown";

export type CapabilityLifetime = "session-skill" | "independent-job";

export type CapabilityState =
  | "unavailable"
  | "awaiting_approval"
  | "running"
  | "succeeded"
  | "failed"
  | "refused"
  | "cancelled"
  | "expired"
  | "unknown";

/** One bounded capability status. Never contains transcript, arguments, payload, ids or module text. */
export interface CapabilityStatus {
  readonly id: string;
  readonly lifetime: CapabilityLifetime;
  readonly state: CapabilityState;
  readonly reason?: CapabilityReason;
  /** Optional bounded runner failure code, matching `[a-z][a-z0-9_]{0,47}`. */
  readonly code?: string;
  readonly progress?: { readonly completed: number; readonly total: number };
}

const FAILURE_CODE = /^[a-z][a-z0-9_]{0,47}$/u;
const INPUT_NAME = /^[a-z][a-z0-9_]{0,47}$/u;

/**
 * Map the independent runner's retained job metadata to the shared capability status view.
 * Used by adapter hosts (for example Timer and the offline page tool); no payload is copied.
 */
export function capabilityStatusFromEntry(
  id: string,
  lifetime: CapabilityLifetime,
  entry: Pick<IndependentInboxEntry, "state" | "failure" | "unresolved">,
  progress?: { readonly completed: number; readonly total: number },
): CapabilityStatus {
  const safeProgress = progress !== undefined && Number.isSafeInteger(progress.completed) && Number.isSafeInteger(progress.total) &&
    progress.total > 0 && progress.completed >= 0 && progress.completed <= progress.total
    ? Object.freeze({ completed: progress.completed, total: progress.total })
    : undefined;
  const base = { id, lifetime, ...(safeProgress === undefined ? {} : { progress: safeProgress }) };
  const code = entry.failure !== null && FAILURE_CODE.test(entry.failure) ? entry.failure : undefined;
  switch (entry.state) {
    case "approving":
      return Object.freeze({ ...base, state: "awaiting_approval" as const });
    case "denied":
      return Object.freeze({ ...base, state: "refused" as const, reason: "denied" as const });
    case "claimed":
      return Object.freeze({ ...base, state: "running" as const });
    case "succeeded":
      return Object.freeze({ ...base, state: "succeeded" as const });
    case "failed":
      return Object.freeze({ ...base, state: "failed" as const, reason: "unknown" as const, ...(code === undefined ? {} : { code }) });
    case "unknown":
      return Object.freeze({ ...base, state: "unknown" as const, reason: "unknown" as const });
    case "cancelled":
      return Object.freeze({ ...base, state: "cancelled" as const, reason: "cancelled" as const });
    case "expired":
      return Object.freeze({ ...base, state: "expired" as const, reason: entry.unresolved ? "unknown" as const : "expired" as const });
  }
}

export interface CapabilityInputField {
  readonly name: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
}

export type CapabilityInputResult =
  | { readonly ok: true; readonly fields: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly reason: "invalid_input" };

/**
 * Strict fixed string-field validation for adapter inputs. Only declared fields are accepted,
 * every value is a string within its bound and optional pattern, and the returned record is
 * frozen. This is the same fixed input contract the independent runner freezes before approval;
 * adapter-specific canonicalization and receipt rules stay in the adapter.
 */
export function validateCapabilityInput(fields: readonly CapabilityInputField[], input: unknown): CapabilityInputResult {
  if (fields.length === 0 || fields.length > 16) return { ok: false, reason: "invalid_input" };
  const names = new Set<string>();
  for (const field of fields) {
    if (!INPUT_NAME.test(field.name) || names.has(field.name)) return { ok: false, reason: "invalid_input" };
    if (field.minLength !== undefined && (!Number.isSafeInteger(field.minLength) || field.minLength < 0 || field.minLength > 4096)) {
      return { ok: false, reason: "invalid_input" };
    }
    if (field.maxLength !== undefined && (!Number.isSafeInteger(field.maxLength) || field.maxLength < 1 || field.maxLength > 4096)) {
      return { ok: false, reason: "invalid_input" };
    }
    if (field.minLength !== undefined && field.maxLength !== undefined && field.minLength > field.maxLength) {
      return { ok: false, reason: "invalid_input" };
    }
    names.add(field.name);
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, reason: "invalid_input" };
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return { ok: false, reason: "invalid_input" };
  const own = Object.keys(input);
  if (own.length !== fields.length || own.some((name) => !names.has(name))) return { ok: false, reason: "invalid_input" };
  const frozen: Record<string, string> = {};
  for (const field of fields) {
    if (!Object.hasOwn(input, field.name)) return { ok: false, reason: "invalid_input" };
    const value = (input as Record<string, unknown>)[field.name];
    if (typeof value !== "string" || hasControlCharacters(value)) return { ok: false, reason: "invalid_input" };
    if (field.minLength !== undefined && value.length < field.minLength) return { ok: false, reason: "invalid_input" };
    if (field.maxLength !== undefined && value.length > field.maxLength) return { ok: false, reason: "invalid_input" };
    if (field.pattern !== undefined && !field.pattern.test(value)) return { ok: false, reason: "invalid_input" };
    frozen[field.name] = value;
  }
  return { ok: true, fields: Object.freeze(frozen) };
}

export type CapabilityOutputResult =
  | { readonly ok: true; readonly text: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: "output_invalid" | "output_too_large" };

/**
 * Bound an adapter's structural output before it can reach a notice, status view or model.
 * Values must be JSON-serializable; the canonical text must fit the explicit byte limit.
 */
export function boundedCapabilityOutput(value: unknown, maxBytes: number): CapabilityOutputResult {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024) {
    return { ok: false, reason: "output_too_large" };
  }
  let text: string;
  try {
    const encoded = JSON.stringify(value);
    if (typeof encoded !== "string") return { ok: false, reason: "output_invalid" };
    text = encoded;
  } catch {
    return { ok: false, reason: "output_invalid" };
  }
  const bytes = utf8ByteLength(text);
  if (bytes > maxBytes) return { ok: false, reason: "output_too_large" };
  return { ok: true, text, bytes };
}
