import { isAbsolute, normalize, sep } from "node:path";

import type { ProviderDestination } from "@jarvis/configuration";
import { hasControlCharacters, utf8ByteLength } from "@jarvis/sdk";
import { freezeDestination } from "@jarvis/security";

import { JOB_LIMITS, type JobContext, type JobSpec, type WorkReport } from "./jobs.js";

/** Largest instruction plus explicitly shared context per model job, in UTF-8 bytes. */
export const MAX_MODEL_INPUT_BYTES = 16 * 1024;
const MAX_CONTEXT_EXCERPTS = 16;
const MAX_BUDGET_CALLS = 64;

/**
 * One handoff to a separately selected reasoning model. This package ships no
 * implementation: a reasoning provider adapter supplies one, and until then model work is
 * unavailable. The worker must stop and settle promptly when `signal` aborts; the job does
 * not wait for it either way.
 */
export interface ModelWorker {
  run(request: ModelRequest, signal: AbortSignal): Promise<ModelReply>;
}

/** Explicit local scope for delegated agent work; the worker must enforce it, never infer it. */
export interface ModelScope {
  /** Allowed workspace root, absolute and normalized. No ambient filesystem scope is implied. */
  readonly workspace?: string;
  /** Allowed bounded operation ids; anything else must be refused by the worker. */
  readonly allowedOperations?: readonly string[];
}

/** Everything the model receives. Only what the trusted caller passed; nothing else is attached. */
export interface ModelRequest {
  readonly destination: ProviderDestination;
  readonly instruction: string;
  readonly context: readonly string[];
  readonly scope?: Readonly<ModelScope>;
  readonly deadlineAt: number;
  readonly maxOutputBytes: number;
}

export interface ModelReply {
  readonly text: string;
}

/** Consent for one exact destination. `ConsentPolicy` from `@jarvis/security`. */
export interface DestinationConsent {
  covers(destination: ProviderDestination): boolean;
}

export interface ModelBudgetLimits {
  /** Handoffs allowed. Each is charged when it is handed to the worker, never refunded. */
  readonly maxCalls: number;
  /** Largest reply kept, in UTF-8 bytes, at most `JOB_LIMITS.maxTextBytes`. */
  readonly maxOutputBytes: number;
}

/**
 * A spending bound the person approved for model work, for example for one session. Calls
 * are charged before any provider contact, so an exhausted budget means zero contact.
 */
export class ModelBudget {
  readonly maxOutputBytes: number;
  #remaining: number;

  constructor(limits: ModelBudgetLimits) {
    if (
      !Number.isSafeInteger(limits.maxCalls) ||
      limits.maxCalls < 1 ||
      limits.maxCalls > MAX_BUDGET_CALLS ||
      !Number.isSafeInteger(limits.maxOutputBytes) ||
      limits.maxOutputBytes < 1 ||
      limits.maxOutputBytes > JOB_LIMITS.maxTextBytes
    ) {
      throw new RangeError("invalid model budget");
    }
    this.#remaining = limits.maxCalls;
    this.maxOutputBytes = limits.maxOutputBytes;
  }

  get remaining(): number {
    return this.#remaining;
  }

  /** Charge one call; `false` when none is left. */
  charge(): boolean {
    if (this.#remaining <= 0) {
      return false;
    }
    this.#remaining--;
    return true;
  }
}

/**
 * A reasoning route the person set up explicitly: its own destination (never the voice
 * destination), consent for exactly that destination, and a budget.
 */
export interface ModelRoute {
  readonly destination: ProviderDestination;
  readonly worker: ModelWorker;
  readonly consent: DestinationConsent;
  readonly budget: ModelBudget;
}

export interface ModelTask {
  readonly instruction: string;
  /**
   * Excerpts the trusted caller chose to share with this destination. Nothing from the
   * transcript, memory or other jobs is added automatically.
   */
  readonly context?: readonly string[];
  /** Explicit workspace and operation scope for delegated work; absent means none is granted. */
  readonly scope?: ModelScope;
}

const OPERATION_ID = /^[a-z][a-z0-9._-]{0,47}$/u;
const MAX_SCOPE_OPERATIONS = 16;
const MAX_WORKSPACE_CHARS = 512;

/** True when a frozen scope permits this operation and (when given) a normalized target path inside the workspace. */
export function scopeAllows(scope: Readonly<ModelScope> | undefined, operation: string, targetPath?: string): boolean {
  if (scope === undefined || !OPERATION_ID.test(operation)) return false;
  if (scope.allowedOperations !== undefined && !scope.allowedOperations.includes(operation)) return false;
  if (scope.workspace === undefined) return targetPath === undefined;
  if (targetPath === undefined || !isAbsolute(targetPath) || normalize(targetPath) !== targetPath || hasControlCharacters(targetPath)) return false;
  return targetPath === scope.workspace || targetPath.startsWith(scope.workspace.endsWith(sep) ? scope.workspace : `${scope.workspace}${sep}`);
}

export type ModelRefusal =
  /** No reasoning route is configured. There is no fallback to the voice model. */
  | "model_unavailable"
  /** The route names a voice destination. */
  | "voice_destination"
  | "consent_required"
  | "budget_exhausted"
  | "invalid_task";

export type ModelJobResult = { readonly ok: true; readonly spec: JobSpec } | { readonly ok: false; readonly reason: ModelRefusal };

/**
 * Prepare a model job, or refuse it with zero provider contact. When the job runs, consent
 * and the budget are checked again immediately before the handoff, and the call is charged
 * then. The reply is a bounded, untrusted text result labelled with the destination.
 */
export function modelJob(route: ModelRoute | null | undefined, task: ModelTask): ModelJobResult {
  if (route === null || route === undefined || typeof route.worker.run !== "function") {
    return { ok: false, reason: "model_unavailable" };
  }
  const destination = freezeDestination(route.destination);
  if (destination === null) {
    return { ok: false, reason: "model_unavailable" };
  }
  if (destination.role !== "reasoning") {
    return { ok: false, reason: "voice_destination" };
  }
  const input = parseTask(task);
  if (input === null) {
    return { ok: false, reason: "invalid_task" };
  }
  if (!covers(route.consent, destination)) {
    return { ok: false, reason: "consent_required" };
  }
  if (route.budget.remaining <= 0) {
    return { ok: false, reason: "budget_exhausted" };
  }
  const { worker, consent, budget } = route;
  return {
    ok: true,
    spec: {
      label: "model_task",
      source: { kind: "model", destination },
      work: async (context: JobContext): Promise<WorkReport> => {
        if (!covers(consent, destination)) {
          return { status: "failed", code: "consent_required" };
        }
        // Consent checks are external calls and the callback may have started late: nothing is
        // charged or handed off unless the job is still current right now.
        if (!context.isCurrent()) {
          return { status: "failed", code: "not_current" };
        }
        if (!budget.charge()) {
          return { status: "failed", code: "budget_exhausted" };
        }
        const request: ModelRequest = Object.freeze({
          destination,
          instruction: input.instruction,
          context: input.context,
          ...(input.scope === undefined ? {} : { scope: input.scope }),
          deadlineAt: context.deadlineAt,
          maxOutputBytes: budget.maxOutputBytes,
        });
        context.progress({ stage: "model_working" });
        const reply: unknown = await worker.run(request, context.signal);
        const text = typeof reply === "object" && reply !== null ? (reply as { text?: unknown }).text : undefined;
        if (typeof text !== "string") {
          return { status: "failed", code: "malformed_reply" };
        }
        return {
          status: "succeeded",
          content: utf8ByteLength(text) > budget.maxOutputBytes ? { type: "omitted", reason: "too_large" } : { type: "text", text },
        };
      },
    },
  };
}

function covers(consent: DestinationConsent, destination: ProviderDestination): boolean {
  try {
    const answer: unknown = consent.covers(destination);
    return answer === true;
  } catch {
    return false;
  }
}

function parseTask(task: unknown): { readonly instruction: string; readonly context: readonly string[]; readonly scope?: Readonly<ModelScope> } | null {
  if (typeof task !== "object" || task === null) {
    return null;
  }
  const { instruction, context = [], scope } = task as { instruction?: unknown; context?: unknown; scope?: unknown };
  if (typeof instruction !== "string" || instruction.length === 0 || !Array.isArray(context) || context.length > MAX_CONTEXT_EXCERPTS) {
    return null;
  }
  const excerpts: string[] = [];
  let bytes = utf8ByteLength(instruction);
  let frozenScope: Readonly<ModelScope> | undefined;
  if (scope !== undefined) {
    if (typeof scope !== "object" || scope === null || Array.isArray(scope)) return null;
    const prototype: unknown = Object.getPrototypeOf(scope);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const keys = Object.keys(scope);
    if (keys.some((key) => key !== "workspace" && key !== "allowedOperations")) return null;
    const { workspace, allowedOperations } = scope as { workspace?: unknown; allowedOperations?: unknown };
    let frozenWorkspace: string | undefined;
    if (workspace !== undefined) {
      if (typeof workspace !== "string" || workspace.length === 0 || workspace.length > MAX_WORKSPACE_CHARS ||
          hasControlCharacters(workspace) || !isAbsolute(workspace) || normalize(workspace) !== workspace ||
          (workspace.length > 1 && workspace.endsWith(sep))) return null;
      frozenWorkspace = workspace;
      bytes += utf8ByteLength(workspace);
    }
    let frozenOperations: readonly string[] | undefined;
    if (allowedOperations !== undefined) {
      if (!Array.isArray(allowedOperations) || allowedOperations.length === 0 || allowedOperations.length > MAX_SCOPE_OPERATIONS) return null;
      const seen = new Set<string>();
      const copied: string[] = [];
      for (const operation of allowedOperations as unknown[]) {
        if (typeof operation !== "string" || !OPERATION_ID.test(operation) || seen.has(operation)) return null;
        seen.add(operation);
        copied.push(operation);
        bytes += utf8ByteLength(operation);
      }
      frozenOperations = Object.freeze(copied);
    }
    if (frozenWorkspace === undefined && frozenOperations === undefined) return null;
    frozenScope = Object.freeze({
      ...(frozenWorkspace === undefined ? {} : { workspace: frozenWorkspace }),
      ...(frozenOperations === undefined ? {} : { allowedOperations: frozenOperations }),
    });
  }
  for (const excerpt of context as unknown[]) {
    if (typeof excerpt !== "string") {
      return null;
    }
    bytes += utf8ByteLength(excerpt);
    excerpts.push(excerpt);
  }
  const text = [instruction, ...excerpts].map((part) => part.replace(/[\n\t]/g, " "));
  if (bytes > MAX_MODEL_INPUT_BYTES || text.some(hasControlCharacters)) {
    return null;
  }
  return { instruction, context: Object.freeze(excerpts), ...(frozenScope === undefined ? {} : { scope: frozenScope }) };
}
