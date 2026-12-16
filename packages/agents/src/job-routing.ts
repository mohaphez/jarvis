import type { ToolReference } from "@jarvis/security";

import type { JobSpec } from "./jobs.js";
import { ModelBudget, modelJob, type ModelRefusal, type ModelRoute, type ModelTask } from "./model-job.js";
import { toolJob, type ToolJobOptions } from "./tool-job.js";

const MAX_SNAPSHOT_ORIGINS = 8;

/**
 * Separately configured reasoning, read only after the trusted host decided that no tool
 * suffices. `route.budget` is the host's shared `ModelBudget` for the scope the person chose,
 * for example the whole session: pass the same instance to every job in that scope.
 */
export interface ReasoningChoice {
  readonly route: ModelRoute | null | undefined;
  readonly task: ModelTask;
}

/**
 * What trusted local code decided for one request. Nothing here comes from a transcript, model
 * output or module: the host knows which registered read-only tool answers the request, if any.
 *
 * - `tool`: one suitable tool call. It always wins. `reasoning` is then never read, so no
 *   reasoning job, consent check, budget charge or provider contact happens.
 * - `tool: "none"`: the host explicitly decided no tool suffices. Only then is `reasoning` read.
 */
export interface SessionJobChoice {
  readonly tool: ToolJobOptions | "none";
  readonly reasoning?: ReasoningChoice;
}

export type SessionJobRefusal =
  /** No explicit decision: `tool` is missing, inherited or nullish. */
  | "no_choice"
  /** The selected choice is unreadable or the tool call is malformed. */
  | "invalid_choice"
  | ModelRefusal;

export type SessionJobPreparation =
  | { readonly ok: true; readonly spec: JobSpec }
  | { readonly ok: false; readonly reason: SessionJobRefusal };

/**
 * Prepare one session job from a trusted host's explicit choice, or refuse it with no side
 * effect. Start the spec with `JobRunner.start({ key, timeoutMs, ...spec })`.
 *
 * A tool choice is copied once, here: the tool reference and origins are frozen, and the raw
 * argument text is kept as given, so later changes to the caller's objects cannot retarget
 * the call. The job then passes every check of {@link toolJob} and the executor at dispatch.
 * A removed, denied, busy, stale, failed, unknown or timed-out tool call is the job's outcome;
 * nothing here or in the job turns it into reasoning work.
 *
 * Reasoning goes through {@link modelJob} unchanged: exact reasoning destination, consent,
 * bounded input and the shared budget, charged at handoff and never refunded.
 */
export function prepareSessionJob(choice: SessionJobChoice): SessionJobPreparation {
  try {
    return prepareChoice(choice);
  } catch {
    return { ok: false, reason: "invalid_choice" };
  }
}

function prepareChoice(decision: unknown): SessionJobPreparation {
  if (typeof decision !== "object" || decision === null || !Object.hasOwn(decision, "tool")) {
    return { ok: false, reason: "no_choice" };
  }
  if (Array.isArray(decision)) {
    return { ok: false, reason: "invalid_choice" };
  }
  const { tool } = decision as { tool?: unknown };
  if (tool === undefined || tool === null) {
    return { ok: false, reason: "no_choice" };
  }
  if (tool !== "none") {
    const call = snapshotToolCall(tool);
    return call === null ? { ok: false, reason: "invalid_choice" } : { ok: true, spec: toolJob(call) };
  }
  const reasoning = Object.hasOwn(decision, "reasoning") ? (decision as { reasoning?: unknown }).reasoning : undefined;
  if (typeof reasoning !== "object" || reasoning === null) {
    return { ok: false, reason: "model_unavailable" };
  }
  const { route, task } = reasoning as { route?: unknown; task?: unknown };
  return modelJob(snapshotRoute(route), task as ModelTask);
}

/** A frozen copy of a complete tool call, or `null`. The executor validates the rest. */
function snapshotToolCall(value: unknown): ToolJobOptions | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { executor, host, tool, argumentsText, parentGrant, origins } = value as Partial<Record<keyof ToolJobOptions, unknown>>;
  const reference = snapshotReference(tool);
  const narrowed = snapshotOrigins(origins);
  if (
    reference === null ||
    narrowed === null ||
    typeof argumentsText !== "string" ||
    typeof parentGrant !== "string" ||
    !hasMethods(executor, ["delegate", "propose", "endJob", "unresolved"]) ||
    !hasMethods(host, ["execute"])
  ) {
    return null;
  }
  return Object.freeze({
    executor: executor as ToolJobOptions["executor"],
    host: host as ToolJobOptions["host"],
    tool: reference,
    argumentsText,
    parentGrant,
    ...(narrowed === undefined ? {} : { origins: narrowed }),
  });
}

function snapshotReference(value: unknown): ToolReference | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { module, server, tool } = value as Partial<Record<keyof ToolReference, unknown>>;
  if (typeof module !== "string" || typeof server !== "string" || typeof tool !== "string") {
    return null;
  }
  return Object.freeze({ module, server, tool });
}

/** `undefined` keeps the parent grant's origins; `null` means malformed. */
function snapshotOrigins(value: unknown): readonly string[] | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const count = value.length;
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_SNAPSHOT_ORIGINS) {
    return null;
  }
  const origins: string[] = [];
  for (let index = 0; index < count; index++) {
    const origin: unknown = value[index];
    if (typeof origin !== "string") {
      return null;
    }
    origins.push(origin);
  }
  return Object.freeze(origins);
}

/**
 * Each route field read once. The budget must be a real `ModelBudget`, so every job in the
 * chosen scope draws from the same counter. A malformed route is no route.
 */
function snapshotRoute(value: unknown): ModelRoute | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { destination, worker, consent, budget } = value as Partial<Record<keyof ModelRoute, unknown>>;
  if (!(budget instanceof ModelBudget) || !hasMethods(worker, ["run"]) || !hasMethods(consent, ["covers"])) {
    return null;
  }
  return Object.freeze({
    destination: destination as ModelRoute["destination"],
    worker: worker as ModelRoute["worker"],
    consent: consent as ModelRoute["consent"],
    budget,
  });
}

function hasMethods(value: unknown, names: readonly string[]): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return names.every((name) => typeof record[name] === "function");
}
