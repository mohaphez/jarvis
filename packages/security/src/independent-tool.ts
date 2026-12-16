import { checkEngineCompatibility, type ModuleLimits, parseModuleManifest } from "@jarvis/sdk";

import { canonicalJson } from "./canonical.js";
import type { Dispatcher, ExecutionOutcome, ToolIdentity, ToolReference, ToolRegistration } from "./executor.js";

/**
 * What a trusted local host supplies once to bind one registered tool for separately approved
 * work. Nothing here comes from a job, a request, a transcript or a model.
 */
export interface IndependentToolRequest {
  /** The decoded manifest the host already holds. Parsed again here; never a path or URL. */
  readonly manifest: unknown;
  /** Engine version to check the manifest against. Defaults to this SDK's `ENGINE_VERSION`. */
  readonly engineVersion?: string;
  readonly tool: ToolReference;
  /** The one trusted local implementation of this tool, fixed for the binding's lifetime. */
  readonly dispatch: Dispatcher;
}

/** The immutable registered tool a binding serves: SDK capability kind `local`, target `local`. */
export interface IndependentToolDefinition {
  readonly tool: ToolIdentity;
  readonly capability: { readonly id: string; readonly kind: "local"; readonly summary: string };
  readonly target: { readonly kind: "local" };
  /** Effective limits of the registration: never above the manifest's request. */
  readonly limits: ModuleLimits;
}

/**
 * The exact proposal a trusted approval interface may show: the bound definition plus the
 * canonical JSON of the validated arguments, identical to what the implementation receives.
 * `capability.summary` is module-written text and must be labelled as such.
 */
export interface IndependentToolView extends IndependentToolDefinition {
  readonly arguments: string;
}

export type IndependentToolBindRefusal =
  | "locked"
  | "invalid"
  | "invalid_manifest"
  | "incompatible"
  /** The manifest declares no such server or tool, or the server is not a local stdio server. */
  | "undeclared"
  /** The tool's capability is `read-private`, `network` or `remote-effect`. */
  | "not_local"
  /** No enabled registration in this executor. */
  | "unknown_tool"
  /** The registration disagrees with the manifest: version, capability, target or limits. */
  | "mismatch"
  /** This tool already has a live binding, or the binding table is full. */
  | "busy";

export type IndependentToolBindResult =
  | { readonly ok: true; readonly binding: IndependentToolBinding }
  | { readonly ok: false; readonly reason: IndependentToolBindRefusal };

/** Owned by the trusted host that created it. Holds no grant and cannot dispatch by itself. */
export interface IndependentToolBinding {
  readonly definition: IndependentToolDefinition;
  /** Retire the binding: refuse new proposals and abort in-flight dispatches. Idempotent. */
  close(): void;
}

const attachments = new WeakMap<IndependentToolBinding, () => IndependentToolHandle | null>();

export function createBinding(
  definition: IndependentToolDefinition,
  attach: () => IndependentToolHandle | null,
  retire: () => void,
): IndependentToolBinding {
  const binding: IndependentToolBinding = Object.freeze({
    definition,
    close: () => {
      attachments.delete(binding);
      retire();
    },
  });
  attachments.set(binding, attach);
  return binding;
}

export function attachTool(binding: IndependentToolBinding): IndependentToolHandle | null {
  return attachments.get(binding)?.() ?? null;
}

export type IndependentToolRefusal =
  | "locked"
  /** The binding or this handle was closed or released, or emergency stop retired it. */
  | "closed"
  /** Lock or emergency stop happened after the proposal: every earlier proposal is void. */
  | "revoked"
  /** The registration was replaced or removed since binding, even with the same name. */
  | "tool_changed"
  | "invalid_arguments"
  | "arguments_too_large"
  /** Validation would change the supplied fields; approval would cover different data. */
  | "arguments_changed"
  | "cancelled"
  | "expired"
  /** The module already runs its effective `maxConcurrentCalls`. Nothing is queued. */
  | "busy"
  /** This proposal was already used once. */
  | "consumed"
  /** Not a proposal of this handle, or the call names another profile, job or operation. */
  | "mismatch";

/** The job's identity. The runner supplies its own frozen values; the executor only compares. */
export interface IndependentToolCall {
  /** Profile digest. */
  readonly profile: string;
  readonly job: string;
  readonly operationId: string;
  /** Milliseconds left of the job's own deadline, measured by the caller just before calling. */
  readonly remainingMs: number;
}

export interface IndependentToolProposeRequest extends IndependentToolCall {
  /** The job's frozen fixed string fields. Validated as canonical JSON text, like MCP arguments. */
  readonly inputs: Readonly<Record<string, string>>;
  /** The job's signal. Its abort retires the proposal and aborts the dispatch. */
  readonly signal: AbortSignal;
}

/** An opaque, one-use proposal. Only the handle that issued it can dispatch it. */
export interface IndependentToolProposal {
  readonly view: IndependentToolView;
}

export type IndependentToolProposeResult =
  | { readonly ok: true; readonly proposal: IndependentToolProposal }
  | { readonly ok: false; readonly reason: IndependentToolRefusal };

/** `denied` never occurs here: a refusal before dispatch is reported synchronously instead. */
export type IndependentToolOutcome = Exclude<ExecutionOutcome, { readonly status: "denied" }>;

/**
 * `dispatched: false` proves the implementation was not called. Otherwise `outcome` settles
 * once: `unknown` when the call threw, timed out or was aborted without a definitive report.
 */
export type IndependentToolDispatch =
  | { readonly dispatched: false; readonly reason: IndependentToolRefusal }
  | { readonly dispatched: true; readonly outcome: Promise<IndependentToolOutcome> };

/** The runner's private access. Each method rechecks the binding, lock and registration. */
export interface IndependentToolHandle {
  readonly definition: IndependentToolDefinition;
  /** Validate and freeze the exact call before approval. Calls only the registered validator. */
  propose(request: IndependentToolProposeRequest): IndependentToolProposeResult;
  /**
   * After the caller's durable claim: one synchronous final check, consume the proposal, reserve
   * the module's shared slot and call the implementation. No await or host callback in between.
   */
  dispatch(proposal: IndependentToolProposal, call: IndependentToolCall): IndependentToolDispatch;
  /** Detach from the binding and abort this handle's in-flight dispatches. Idempotent. */
  release(): void;
}

type Resolution =
  | { readonly ok: true; readonly definition: IndependentToolDefinition }
  | { readonly ok: false; readonly reason: IndependentToolBindRefusal };

/**
 * The one binding rule: the SDK manifest must parse, support the engine, declare `reference`
 * on a stdio server with a capability of kind `local`, and the executor's current registration
 * must be exactly that declaration (module version, capability, local target) with limits no
 * higher than the manifest requests. Local transport alone never suffices.
 */
export function resolveLocalTool(
  manifestInput: unknown,
  engineVersion: string,
  reference: ToolReference,
  registration: ToolRegistration | undefined,
): Resolution {
  const parsed = parseModuleManifest(manifestInput);
  if (!parsed.ok) {
    return { ok: false, reason: "invalid_manifest" };
  }
  const manifest = parsed.value;
  if (!checkEngineCompatibility(manifest, engineVersion).compatible) {
    return { ok: false, reason: "incompatible" };
  }
  const server = manifest.mcpServers.find((entry) => entry.id === reference.server);
  const declared = server?.tools.find((entry) => entry.name === reference.tool);
  if (manifest.id !== reference.module || server?.transport.type !== "stdio" || declared === undefined) {
    return { ok: false, reason: "undeclared" };
  }
  const capability = manifest.capabilities.find((entry) => entry.id === declared.capability);
  if (capability?.kind !== "local") {
    return { ok: false, reason: "not_local" };
  }
  if (registration === undefined) {
    return { ok: false, reason: "unknown_tool" };
  }
  const { identity, limits, target } = registration;
  const matches =
    identity.version === manifest.version &&
    canonicalJson(registration.capability) === canonicalJson(capability) &&
    target.kind === "local" &&
    limits.callTimeoutSeconds <= manifest.limits.callTimeoutSeconds &&
    limits.maxResultBytes <= manifest.limits.maxResultBytes &&
    limits.maxConcurrentCalls <= manifest.limits.maxConcurrentCalls;
  if (!matches) {
    return { ok: false, reason: "mismatch" };
  }
  // identity, capability and limits are the registration's own frozen snapshots.
  return {
    ok: true,
    definition: Object.freeze({
      tool: identity,
      capability: Object.freeze({ id: capability.id, kind: "local" as const, summary: capability.summary }),
      target: Object.freeze({ kind: "local" as const }),
      limits,
    }),
  };
}

/** A plain object whose own enumerable values are all strings: the fixed string-field contract. */
export function isStringFields(value: unknown): value is Readonly<Record<string, string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.values(value).every((item) => typeof item === "string");
}
