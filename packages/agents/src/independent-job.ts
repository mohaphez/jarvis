import { createHash } from "node:crypto";

import { hasControlCharacters, MODULE_LIMIT_CEILINGS, utf8ByteLength } from "@jarvis/sdk";
import type { IndependentToolView } from "@jarvis/security";

import { JOB_LIMITS } from "./jobs.js";

export const INDEPENDENT_JOB_LIMITS = Object.freeze({
  maxActive: JOB_LIMITS.maxActive,
  maxCallbacks: JOB_LIMITS.maxCallbacks,
  maxRecords: JOB_LIMITS.maxRetained,
  maxTimeoutMs: MODULE_LIMIT_CEILINGS.callTimeoutSeconds * 1000,
  maxInputBytes: 4096,
  maxFields: 16,
  maxResultBytes: JOB_LIMITS.maxTextBytes,
  maxContentMs: MODULE_LIMIT_CEILINGS.callTimeoutSeconds * 1000,
  maxMetadataMs: 7 * 24 * 60 * 60 * 1000,
  maxWrites: 64,
});

export interface IndependentRequest {
  /** Fresh opaque UUIDs supplied by trusted local code, never conversation text. */
  readonly requestId: string;
  readonly operationId: string;
  readonly label: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly expiresAt: number;
  readonly retention: { readonly contentMs: number; readonly metadataMs: number };
  readonly limits: { readonly timeoutMs: number; readonly operations: 1; readonly resultBytes: number };
}

/** Exact frozen proposal shown by the trusted host; not a stored or transferable grant. */
export interface IndependentIntent extends IndependentRequest {
  readonly profile: string;
  readonly adapter: { readonly id: string; readonly version: string };
  /**
   * Present only for an executor-backed tool source: the exact registered tool, capability,
   * limits and canonical validated arguments the implementation will receive. Show all of it.
   */
  readonly tool?: IndependentToolView;
}

export type IndependentReport =
  | { readonly status: "succeeded"; readonly text: string }
  | { readonly status: "failed"; readonly code: string }
  | { readonly status: "unknown" };

/** Trusted, injected local read-only computation only. Never module code, shell or fetch. */
export interface IndependentLocalAdapter {
  readonly id: string;
  readonly version: string;
  readonly inputFields: readonly string[];
  run(context: {
    readonly inputs: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
    readonly operationId: string;
    readonly resultBytes: number;
  }): Promise<IndependentReport>;
}

/** What the runner records and shows about its one source: a local adapter or a bound tool. */
export type IndependentSourceIdentity = Pick<IndependentLocalAdapter, "id" | "version" | "inputFields">;

export interface IndependentApproval {
  /** Read-only unlocked/unrevoked/non-private policy sample. Invalidate before host changes. */
  isAllowed(): boolean;
  /** Only literal true from trusted local UI approves exactly this intent. */
  approve(intent: IndependentIntent, signal: AbortSignal): Promise<boolean>;
}

export type IndependentState = "claimed" | "succeeded" | "failed" | "unknown" | "cancelled" | "expired";

export type IndependentNoticeState = "pending" | "claimed" | "delivered" | "uncertain" | "suppressed";

/** Operational metadata. Inputs, prompts, credentials and grants are never checkpointed. */
export interface IndependentRecord {
  readonly job: string;
  readonly requestId: string;
  readonly operationId: string;
  readonly fingerprint: string;
  readonly adapter: string;
  readonly adapterVersion: string;
  readonly label: string;
  readonly version: 1 | 2;
  readonly state: IndependentState;
  readonly unresolved: boolean;
  readonly createdAt: number;
  readonly deadlineAt: number;
  readonly contentUntil: number;
  readonly metadataUntil: number;
  readonly resultBytes: number;
  /** P1.2 handoff: the pending identity is committed in the same write as success. */
  readonly pendingResult: string | null;
  /** Absent only on records constructed by older callers. Decoded records always include it. */
  readonly notice?: IndependentNoticeState | null;
  readonly text: string | null;
  readonly failure: string | null;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const DIGEST = /^[0-9a-f]{64}$/;
export const CODE = /^[a-z][a-z0-9_.-]{0,47}$/;

/** Read own data properties only. No getters, toJSON, inherited fields or coercion. */
export function fields(value: unknown, keys?: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return null;
    const names = Reflect.ownKeys(value);
    if (names.length > 32 || (keys !== undefined && (names.length !== keys.length || keys.some((key) => !names.includes(key))))) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const name of names) {
      if (typeof name !== "string") return null;
      const descriptor = descriptors[name];
      if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) return null;
      copy[name] = descriptor.value as unknown;
    }
    return copy;
  } catch {
    return null;
  }
}

export function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function textWithin(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && value.length <= maxBytes && utf8ByteLength(value) <= maxBytes &&
    !hasControlCharacters(value.replace(/[\n\t]/g, " "));
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function freezeIntent(value: unknown, profile: string, adapter: IndependentSourceIdentity, now: number): IndependentIntent | null {
  const request = fields(value, ["requestId", "operationId", "label", "inputs", "expiresAt", "retention", "limits"]);
  if (request === null) return null;
  const retention = fields(request["retention"], ["contentMs", "metadataMs"]);
  const limits = fields(request["limits"], ["timeoutMs", "operations", "resultBytes"]);
  const inputs = fields(request["inputs"]);
  if (retention === null || limits === null || inputs === null ||
    typeof request["requestId"] !== "string" || !UUID.test(request["requestId"]) ||
    typeof request["operationId"] !== "string" || !UUID.test(request["operationId"]) ||
    typeof request["label"] !== "string" || !CODE.test(request["label"]) ||
    !integer(request["expiresAt"], 0, now + INDEPENDENT_JOB_LIMITS.maxTimeoutMs) ||
    !integer(retention["contentMs"], 1, INDEPENDENT_JOB_LIMITS.maxContentMs) ||
    !integer(retention["metadataMs"], retention["contentMs"], INDEPENDENT_JOB_LIMITS.maxMetadataMs) ||
    !integer(limits["timeoutMs"], 1, INDEPENDENT_JOB_LIMITS.maxTimeoutMs) || limits["operations"] !== 1 ||
    !integer(limits["resultBytes"], 1, INDEPENDENT_JOB_LIMITS.maxResultBytes) ||
    Object.keys(inputs).length > INDEPENDENT_JOB_LIMITS.maxFields) return null;
  const frozen: Record<string, string> = {};
  for (const key of Object.keys(inputs).sort()) {
    const item = inputs[key];
    if (!CODE.test(key) || !adapter.inputFields.includes(key) || !textWithin(item, INDEPENDENT_JOB_LIMITS.maxInputBytes)) return null;
    Object.defineProperty(frozen, key, { value: item, enumerable: true });
  }
  if (utf8ByteLength(JSON.stringify(frozen)) > INDEPENDENT_JOB_LIMITS.maxInputBytes) return null;
  return Object.freeze({
    profile, adapter: Object.freeze({ id: adapter.id, version: adapter.version }),
    requestId: request["requestId"], operationId: request["operationId"], label: request["label"],
    inputs: Object.freeze(frozen), expiresAt: request["expiresAt"],
    retention: Object.freeze({ contentMs: retention["contentMs"], metadataMs: retention["metadataMs"] }),
    limits: Object.freeze({ timeoutMs: limits["timeoutMs"], operations: 1, resultBytes: limits["resultBytes"] }),
  });
}

export function freezeReport(value: unknown, maxBytes: number): IndependentReport {
  const report = fields(value);
  switch (report?.["status"]) {
    case "succeeded":
      if (Object.keys(report).length === 2 && textWithin(report["text"], maxBytes)) return Object.freeze({ status: "succeeded", text: report["text"] });
      break;
    case "failed":
      if (Object.keys(report).length === 2 && typeof report["code"] === "string" && CODE.test(report["code"])) {
        return Object.freeze({ status: "failed", code: report["code"] });
      }
      break;
    case "unknown":
      if (Object.keys(report).length === 1) return Object.freeze({ status: "unknown" });
      break;
  }
  return Object.freeze({ status: "failed", code: "invalid_result" });
}
