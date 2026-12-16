import { CODE, fields, type IndependentRecord, type IndependentState } from "./independent-job.js";

export const INDEPENDENT_RECONCILE_LIMITS = Object.freeze({
  /** Longest wait for one status answer. A later answer has no effect. */
  observeMs: 10_000,
});

/** The runner's own immutable record identity. A caller selects only the job ID. */
export interface IndependentEvidenceRequest {
  readonly profile: string;
  readonly job: string;
  readonly operationId: string;
  readonly fingerprint: string;
  readonly adapter: { readonly id: string; readonly version: string };
  /** Aborted by cancellation, the deadline, lock, revocation, shutdown or the answer. */
  readonly signal: AbortSignal;
}

/**
 * Trusted, injected, read-only local status record for the runner's own adapter and version.
 * It reports what already happened to one operation. It never runs, retries or reaches a
 * network, module, shell or hosted model. Configured once at runner open, never per request.
 */
export interface IndependentEvidenceSource {
  check(request: IndependentEvidenceRequest): Promise<unknown>;
}

/** A correlated answer. Success carries no text; failure only a bounded code. */
export type IndependentEvidence =
  | { readonly status: "succeeded" }
  | { readonly status: "failed"; readonly code: string }
  | { readonly status: "unknown" };

/**
 * `succeeded` and `failed` were confirmed and saved once. Every other outcome saved nothing:
 * `unsupported` no source, or a record of another adapter or version; `ineligible` no retained
 * unresolved record (missing, expired, still running or already known); `sealed` an unresolved
 * record expired; `busy` already being checked or at the bound; `unknown` the source does not
 * know; `unavailable` no usable answer by the deadline; `stopped` access, lifecycle or consent changed.
 */
export type IndependentReconcileOutcome =
  | "succeeded" | "failed" | "unsupported" | "ineligible" | "sealed" | "busy" | "unknown" | "unavailable" | "stopped";

const RECONCILABLE: ReadonlySet<string> = new Set<IndependentState>(["unknown", "cancelled", "expired"]);

/** The one eligibility rule: a terminal record whose dispatched effect was never observed. */
export function isReconcilable(entry: Pick<IndependentRecord, "unresolved"> & { readonly state: string }): boolean {
  return entry.unresolved && RECONCILABLE.has(entry.state);
}

/** Exact own data fields naming the requested operation, adapter and version; otherwise null. */
export function freezeEvidence(value: unknown, request: Omit<IndependentEvidenceRequest, "signal">): IndependentEvidence | null {
  const report = fields(value);
  if (report?.["operationId"] !== request.operationId || report["adapter"] !== request.adapter.id ||
    report["version"] !== request.adapter.version) return null;
  const size = Object.keys(report).length;
  switch (report["status"]) {
    case "succeeded":
      return size === 4 ? Object.freeze({ status: "succeeded" }) : null;
    case "failed":
      return size === 5 && typeof report["code"] === "string" && CODE.test(report["code"])
        ? Object.freeze({ status: "failed", code: report["code"] }) : null;
    case "unknown":
      return size === 4 ? Object.freeze({ status: "unknown" }) : null;
    default:
      return null;
  }
}
