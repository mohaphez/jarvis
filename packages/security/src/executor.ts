import { randomUUID } from "node:crypto";

import { type MonotonicClock, systemClock, type Timer, type WorkTicket } from "@jarvis/core";
import {
  ENGINE_VERSION,
  hasControlCharacters,
  isSemanticVersion,
  MODULE_LIMIT_CEILINGS,
  type ModuleLimits,
  type ParseResult,
  type RequestedCapability,
  utf8ByteLength,
  type ValidationIssue,
} from "@jarvis/sdk";
import { validate } from "@jarvis/sdk/validation";
import { z } from "zod";

import { canonicalJson, fingerprintOf } from "./canonical.js";
import {
  createBinding,
  type IndependentToolBindResult,
  type IndependentToolCall,
  type IndependentToolDefinition,
  type IndependentToolDispatch,
  type IndependentToolHandle,
  type IndependentToolOutcome,
  type IndependentToolProposal,
  type IndependentToolProposeRequest,
  type IndependentToolProposeResult,
  type IndependentToolRefusal,
  type IndependentToolRequest,
  isStringFields,
  resolveLocalTool,
} from "./independent-tool.js";

/** Largest normalized argument object, in UTF-8 bytes of its canonical JSON. */
export const MAX_ARGUMENT_BYTES = 16 * 1024;
const MAX_TOOLS = 1024;
const MAX_GRANTS = 128;
const MAX_TRACKED_OPERATIONS = 64;
const MAX_UNRESOLVED = 16;
const MAX_BINDINGS = 16;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FAILURE_CODE = /^[a-z][a-z0-9_]{0,47}$/;
const CAPABILITY_KINDS: readonly string[] = ["local", "read-private", "network", "remote-effect"];

/** A tool as configured locally: module, its installed version, server and tool name. */
export interface ToolIdentity {
  readonly module: string;
  readonly version: string;
  readonly server: string;
  readonly tool: string;
}

export type ToolReference = Omit<ToolIdentity, "version">;

type RegisterAndBindResult = IndependentToolBindResult | { readonly ok: false; readonly reason: "registration_refused" };

/**
 * Where a tool's effect lands, resolved from configuration, never from call arguments: a
 * stdio server in the module sandbox is `local`; an `http` server is the origin of its URL.
 */
export type ToolTarget = { readonly kind: "local" } | { readonly kind: "origin"; readonly origin: string };

/**
 * One installed, enabled tool, registered by the MCP client (X1) from a validated manifest.
 * `capability` is the manifest's requested capability this tool needs; `limits` are the
 * effective limits (the lower of the manifest's request and local policy). The validator is
 * the tool's argument schema; its output is the normalized argument value that is frozen,
 * shown for confirmation and dispatched.
 *
 * `register` takes an independent, deeply frozen snapshot of everything except the validator,
 * so later changes to the caller's objects cannot alter registered or proposed operations.
 */
export interface ToolRegistration {
  readonly identity: ToolIdentity;
  readonly capability: RequestedCapability;
  readonly target: ToolTarget;
  readonly limits: ModuleLimits;
  readonly validateArguments: (input: unknown) => ParseResult<unknown>;
}

/**
 * A grant issued through a trusted local interface. It covers one requested capability of one
 * module version, for one session (and optionally one job in it), until `expiresAt` on the
 * executor clock. `origins` narrows a network capability; omitted means every declared origin.
 */
export interface GrantRequest {
  readonly module: string;
  readonly version: string;
  readonly capability: string;
  readonly session: number;
  readonly job?: string;
  readonly expiresAt: number;
  readonly origins?: readonly string[];
}

export interface Delegation {
  readonly job: string;
  readonly expiresAt: number;
  readonly origins?: readonly string[];
}

export type GrantResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: "locked" | "invalid" | "broader_than_parent" | "capacity" };

/** A model or job asks for one tool call. The executor owns `ticket` from here on. */
export interface Proposal {
  readonly tool: ToolReference;
  readonly arguments: unknown;
  readonly session: number;
  readonly job?: string;
  /** From `SessionEngine.beginWork()`. Its signal and absolute deadline bound the operation. */
  readonly ticket: WorkTicket;
}

/**
 * The minimal, payload-free identity of an operation. `unresolved()` returns these. They stay
 * after the session ends only for an unknown outcome, so the person can reconcile it; they
 * hold no arguments, display text or results.
 */
export interface OperationSummary {
  readonly id: string;
  readonly tool: ToolIdentity;
  readonly effect: RequestedCapability["kind"];
  readonly capability: string;
  readonly target: ToolTarget;
  readonly session: number;
  readonly job: string | null;
}

/**
 * The frozen operation, the only thing a trusted confirmation interface may display.
 * `arguments` is canonical JSON of the validated value. `moduleSummary` is module-written
 * text and must be labelled as such. Deeply immutable.
 */
export interface OperationView extends OperationSummary {
  readonly moduleSummary: string;
  readonly arguments: string;
  readonly expiresAt: number;
}

export type DenialReason =
  | "locked"
  | "unknown_tool"
  | "invalid_arguments"
  | "arguments_too_large"
  | "no_grant"
  | "expired"
  | "cancelled"
  | "tool_changed"
  | "confirmation_unavailable"
  | "not_confirmed"
  | "reconcile_required"
  | "capacity"
  /** The module already runs its effective `maxConcurrentCalls`. Nothing is queued. */
  | "busy"
  | "unknown_operation";

export type ProposalResult =
  | { readonly ok: true; readonly operation: OperationView; readonly deduplicated: boolean }
  | { readonly ok: false; readonly reason: DenialReason; readonly issues?: readonly ValidationIssue[] };

/** What the dispatcher receives: the frozen invocation only. */
export interface Invocation {
  readonly id: string;
  readonly tool: ToolIdentity;
  readonly target: ToolTarget;
  readonly arguments: unknown;
  readonly deadlineAt: number;
}

/**
 * The dispatcher's definitive report. `applied: false` asserts the effect did not happen.
 * Throwing, a malformed report, or no report before the operation's signal aborts means the
 * outcome is unknown.
 */
export type DispatchResult =
  | { readonly applied: true; readonly result: unknown }
  | { readonly applied: false; readonly code: string };

export type Dispatcher = (invocation: Invocation, signal: AbortSignal) => Promise<DispatchResult>;

export type ExecutionOutcome =
  | { readonly status: "succeeded"; readonly result: unknown; readonly omitted?: "too_large" | "not_json" }
  | { readonly status: "failed"; readonly code: string }
  /** Dispatched but not known to have happened or not. Reconcile before any new attempt. */
  | { readonly status: "unknown" }
  /**
   * The session, job or authority ended before the report arrived. The result is discarded;
   * `applied` reports whether the effect happened.
   */
  | { readonly status: "stale"; readonly applied: boolean }
  | { readonly status: "denied"; readonly reason: DenialReason };

/**
 * Trusted local confirmation, required for every operation whose target is a remote origin.
 * The module's declared capability kind does not lower this: read-only behaviour of a remote
 * call cannot be enforced, so `network` and `remote-effect` tools are both confirmed per
 * operation. Never voice alone, never model text: it shows the {@link OperationView}. Only a
 * literal `true` before `signal` aborts confirms; the executor stops waiting when it aborts.
 */
export interface OperationConfirmer {
  confirmOperation(operation: OperationView, signal: AbortSignal): Promise<boolean>;
}

export interface ExecutorOptions {
  readonly clock?: MonotonicClock;
  readonly confirmer?: OperationConfirmer;
}

interface GrantRecord {
  readonly id: string;
  readonly module: string;
  readonly version: string;
  readonly capability: string;
  readonly session: number;
  readonly job: string | undefined;
  readonly expiresAt: number;
  readonly origins: ReadonlySet<string> | null;
  readonly parent: GrantRecord | undefined;
  revoked: boolean;
}

type Phase = "proposed" | "confirming" | "dispatched" | "settled";

const ABORTED: unique symbol = Symbol("aborted");
const THREW: unique symbol = Symbol("threw");

/**
 * Internal state of one operation in its session. Private data (`view`, `arguments`) and the
 * caller's `ticket` are held only while the operation is open and dropped when it settles;
 * the record itself is deleted when its session ends. Timers capture the record, so every
 * timer is cancelled on settlement.
 */
interface OperationRecord {
  readonly summary: OperationSummary;
  readonly registration: ToolRegistration;
  readonly fingerprint: string;
  readonly expiresAt: number;
  readonly abort: AbortController;
  readonly onTicketAbort: () => void;
  view: OperationView | null;
  arguments: unknown;
  ticket: WorkTicket | null;
  timers: Timer[];
  phase: Phase;
  outcome?: ExecutionOutcome;
  execution?: Promise<ExecutionOutcome>;
  /** The session ended while the operation was open: delete it as soon as it settles. */
  scrubOnSettle: boolean;
}

/**
 * The minimal reconciliation identity of an unknown outcome, kept apart from operation records
 * so it holds no ticket, callback, arguments, display text or result. Its fingerprint keeps
 * refusing a blind replay until `reconcile`.
 */
interface UnresolvedEntry {
  readonly summary: OperationSummary;
  readonly fingerprint: string;
}

type Check = { readonly grant: GrantRecord } | { readonly denial: DenialReason };

type Normalized =
  | { readonly ok: true; readonly canonical: string }
  | { readonly ok: false; readonly reason: "invalid_arguments" | "arguments_too_large"; readonly issues?: readonly ValidationIssue[] };

/** One bound tool for separately approved work. At most one attached handle at a time. */
interface BindingState {
  readonly key: string;
  readonly registration: ToolRegistration;
  readonly definition: IndependentToolDefinition;
  readonly dispatch: Dispatcher;
  closed: boolean;
  /** The attached handle's in-flight aborts, or `null` while detached. */
  handle: Set<AbortController> | null;
}

/**
 * The executor's private state of one independent proposal, keyed weakly by the proposal object
 * the runner holds: dropping the proposal drops this, so no registry or timer is retained.
 */
interface IndependentEntry {
  readonly binding: BindingState;
  readonly handle: Set<AbortController>;
  readonly epoch: number;
  readonly profile: string;
  readonly job: string;
  readonly operationId: string;
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  /** Frozen normalized arguments until consumed, then `null`. */
  arguments: unknown;
  consumed: boolean;
}

/**
 * The one local executor every tool call passes through (native and MCP). Deny by default:
 *
 * 1. `propose` resolves a registered tool, validates and normalizes arguments with the tool's
 *    schema, requires a current grant and freezes the operation with a random identity and a
 *    fingerprint over tool, version, target, session, job and canonical arguments.
 *    A concurrent duplicate (same fingerprint, still open) observes the existing operation.
 * 2. `execute` rechecks lock, cancellation, expiry, registration identity and grant, asks the
 *    trusted confirmer for every remote-origin operation, then claims synchronously: one last
 *    clock reading must fall before the effective deadline (call timeout, work ticket and
 *    authorizing grant chain), only then is one of the module's `maxConcurrentCalls` slots
 *    reserved, and the dispatcher is called with no clock reading in between. Repeated calls
 *    share one outcome; an operation is dispatched at most once.
 * 3. Every wait (confirmation, dispatch) settles on its own when the operation aborts: on
 *    cancellation, the ticket deadline, the call timeout, expiry of the authorizing grant or
 *    an ancestor, revocation, lock, job or session end. Waits are detached: a callback that
 *    never settles keeps no reference to the operation's data. An aborted or failed dispatch
 *    is `unknown`; the executor never retries and a new proposal with the same fingerprint is
 *    denied until `reconcile`. A late report after authority ended is `stale`, no result.
 * 4. `endSession` deletes that session's operation records. Unknown outcomes stay only as a
 *    payload-free summary and fingerprint.
 * 5. `bindIndependentTool` is the only path for work that outlives a session: one registered
 *    `local` tool, one trusted host implementation, and one-use proposals bound to a job. It
 *    shares normalization, the module's concurrency slots, the timeout and result bounds with
 *    session operations, and never uses a grant, ticket or session. Lock, emergency stop,
 *    module removal and replacement retire it; `endSession` does not.
 *
 * Arbitrary shell execution is not a tool: only registered module tools exist here.
 */
export class ToolExecutor {
  readonly #clock: MonotonicClock;
  readonly #confirmer: OperationConfirmer | undefined;
  readonly #tools = new Map<string, ToolRegistration>();
  readonly #grants = new Map<string, GrantRecord>();
  readonly #operations = new Map<string, OperationRecord>();
  /** Open operations by fingerprint, for duplicate proposals. */
  readonly #open = new Map<string, OperationRecord>();
  readonly #unresolved = new Map<string, UnresolvedEntry>();
  readonly #unresolvedFingerprints = new Set<string>();
  /** Dispatches still running per module, released only when the dispatcher itself settles. */
  readonly #active = new Map<string, number>();
  readonly #bindings = new Map<string, BindingState>();
  readonly #independent = new WeakMap<IndependentToolProposal, IndependentEntry>();
  /** Advanced by lock and emergency stop: every earlier independent proposal is void. */
  #epoch = 0;
  #locked = false;

  constructor(options: ExecutorOptions = {}) {
    this.#clock = options.clock ?? systemClock;
    this.#confirmer = options.confirmer;
  }

  // Registry ------------------------------------------------------------------------------

  /** Add or replace a tool. Any replacement invalidates its open operations. */
  register(registration: ToolRegistration): boolean {
    const snapshot = snapshotRegistration(registration);
    if (snapshot === null) {
      return false;
    }
    const key = toolKey(snapshot.identity);
    if (!this.#tools.has(key) && this.#tools.size >= MAX_TOOLS) {
      return false;
    }
    this.#tools.set(key, snapshot);
    const binding = this.#bindings.get(key);
    if (binding !== undefined) {
      // A replacement, even with the same name and content, is a different tool.
      this.#closeBinding(binding);
    }
    this.#sweep();
    return true;
  }

  /** Remove every tool of `module` and revoke its grants (disable, removal, update). */
  removeModule(module: string): void {
    for (const [key, registration] of this.#tools) {
      if (registration.identity.module === module) {
        this.#tools.delete(key);
      }
    }
    for (const binding of [...this.#bindings.values()]) {
      if (binding.registration.identity.module === module) {
        this.#closeBinding(binding);
      }
    }
    this.#revokeWhere((grant) => grant.module === module);
  }

  // Grants --------------------------------------------------------------------------------

  grant(request: GrantRequest): GrantResult {
    if (this.#locked) {
      return { ok: false, reason: "locked" };
    }
    if (
      !isIdentifier(request.module) ||
      !isSemanticVersion(request.version) ||
      !isIdentifier(request.capability) ||
      !Number.isSafeInteger(request.session) ||
      (request.job !== undefined && !isIdentifier(request.job)) ||
      !(request.expiresAt > this.#clock.now()) ||
      !isOriginList(request.origins)
    ) {
      return { ok: false, reason: "invalid" };
    }
    return this.#addGrant({
      module: request.module,
      version: request.version,
      capability: request.capability,
      session: request.session,
      job: request.job,
      expiresAt: request.expiresAt,
      origins: request.origins === undefined ? null : new Set(request.origins),
      parent: undefined,
    });
  }

  /** Give a job a grant no broader than `parentId`: same capability, shorter or equal life. */
  delegate(parentId: string, delegation: Delegation): GrantResult {
    if (this.#locked) {
      return { ok: false, reason: "locked" };
    }
    const parent = this.#grants.get(parentId);
    if (
      parent === undefined ||
      !this.#isValid(parent) ||
      !isIdentifier(delegation.job) ||
      !isOriginList(delegation.origins) ||
      !(delegation.expiresAt > this.#clock.now())
    ) {
      return { ok: false, reason: "invalid" };
    }
    const origins = delegation.origins === undefined ? parent.origins : new Set(delegation.origins);
    const narrower =
      delegation.expiresAt <= parent.expiresAt &&
      (parent.origins === null ||
        (origins !== null && [...origins].every((origin) => parent.origins?.has(origin) === true)));
    if (!narrower) {
      return { ok: false, reason: "broader_than_parent" };
    }
    return this.#addGrant({ ...parent, job: delegation.job, expiresAt: delegation.expiresAt, origins, parent });
  }

  /** Revoke a grant. Its pending operations are denied and its dispatches abort. */
  revokeGrant(id: string): void {
    const grant = this.#grants.get(id);
    if (grant !== undefined) {
      grant.revoked = true;
      this.#sweep();
    }
  }

  /** A job ended or was revoked: its open operations end, then its grants. */
  endJob(session: number, job: string): void {
    this.#cancelWhere((record) => record.summary.session === session && record.summary.job === job, "cancelled");
    this.#revokeWhere((grant) => grant.session === session && grant.job === job);
  }

  /**
   * The session ended: its open operations end, its grants are revoked and its operation
   * records are deleted. Call this when the engine reports the session ended.
   */
  endSession(session: number): void {
    this.#cancelWhere((record) => record.summary.session === session, "cancelled");
    this.#revokeWhere((grant) => grant.session === session);
    for (const record of [...this.#operations.values()]) {
      if (record.summary.session !== session) {
        continue;
      }
      if (record.phase === "settled") {
        this.#operations.delete(record.summary.id);
      } else {
        // An aborted dispatch settles on the next turn; it is deleted then.
        record.scrubOnSettle = true;
      }
    }
  }

  /** Lock: deny new grants and proposals; every open operation, dispatched or not, aborts. */
  lock(): void {
    this.#locked = true;
    this.#epoch++;
    this.#cancelWhere(() => true, "locked");
    for (const binding of this.#bindings.values()) {
      abortAll(binding.handle);
    }
  }

  unlock(): void {
    this.#locked = false;
  }

  /** Emergency stop: abort every open operation, revoke every grant and close every binding. */
  emergencyStop(): void {
    this.#epoch++;
    this.#cancelWhere(() => true, "cancelled");
    this.#revokeWhere(() => true);
    for (const binding of [...this.#bindings.values()]) {
      this.#closeBinding(binding);
    }
  }

  // Operations ----------------------------------------------------------------------------

  propose(proposal: Proposal): ProposalResult {
    const result = this.#propose(proposal);
    if (!result.ok || result.deduplicated) {
      // The executor owns the ticket; a denied or duplicate proposal releases it now.
      proposal.ticket.finish();
    }
    return result;
  }

  /** Execute a proposed operation at most once. Repeated calls share one outcome. */
  execute(id: string, dispatch: Dispatcher): Promise<ExecutionOutcome> {
    const record = this.#operations.get(id);
    if (record === undefined) {
      return Promise.resolve(this.#unresolved.has(id) ? { status: "unknown" } : denied("unknown_operation"));
    }
    record.execution ??= this.#run(record, dispatch);
    return record.execution;
  }

  /** Cancel an operation. Before dispatch it is denied; in flight it becomes `unknown`. */
  cancel(id: string): boolean {
    const record = this.#operations.get(id);
    if (record === undefined || record.phase === "settled") {
      return false;
    }
    this.#cancel(record, "cancelled");
    return true;
  }

  /**
   * Record that the person or the destination resolved an `unknown` operation. Only then may
   * the same operation be proposed again, as a new operation with a new confirmation.
   */
  reconcile(id: string): boolean {
    const entry = this.#unresolved.get(id);
    if (entry === undefined) {
      return false;
    }
    this.#unresolved.delete(id);
    this.#unresolvedFingerprints.delete(entry.fingerprint);
    return true;
  }

  /** Payload-free summaries of operations whose outcome is still unknown. */
  unresolved(): readonly OperationSummary[] {
    return [...this.#unresolved.values()].map((entry) => entry.summary);
  }

  #propose(proposal: Proposal): ProposalResult {
    if (this.#locked) {
      return { ok: false, reason: "locked" };
    }
    const { ticket } = proposal;
    const now = this.#clock.now();
    if (ticket.signal.aborted || now >= ticket.deadlineAt) {
      return { ok: false, reason: "expired" };
    }
    if (!Number.isSafeInteger(proposal.session) || (proposal.job !== undefined && !isIdentifier(proposal.job))) {
      return { ok: false, reason: "invalid_arguments" };
    }
    const registration = this.#tools.get(toolKey(proposal.tool));
    if (registration === undefined) {
      return { ok: false, reason: "unknown_tool" };
    }
    const normalized = normalizeArguments(registration, proposal.arguments);
    if (!normalized.ok) {
      return normalized.issues === undefined
        ? { ok: false, reason: normalized.reason }
        : { ok: false, reason: normalized.reason, issues: normalized.issues };
    }
    const { canonical } = normalized;
    const value = frozenJson(canonical);
    const job = proposal.job ?? null;
    if (this.#findGrant(registration, proposal.session, job) === undefined) {
      return { ok: false, reason: "no_grant" };
    }
    const { identity, target, capability } = registration;
    const fingerprint = fingerprintOf(
      canonicalJson({ identity, target, session: proposal.session, job, arguments: value }) ?? "",
    );
    if (this.#unresolvedFingerprints.has(fingerprint)) {
      return { ok: false, reason: "reconcile_required" };
    }
    const existing = this.#open.get(fingerprint);
    if (existing !== undefined && existing.view !== null) {
      return { ok: true, operation: existing.view, deduplicated: true };
    }
    if (!this.#makeRoom()) {
      return { ok: false, reason: "capacity" };
    }

    // identity, target and capability are frozen snapshots owned by the registration.
    const summary: OperationSummary = Object.freeze({
      id: randomUUID(),
      tool: identity,
      effect: capability.kind,
      capability: capability.id,
      target,
      session: proposal.session,
      job,
    });
    const view: OperationView = Object.freeze({
      ...summary,
      moduleSummary: capability.summary,
      arguments: canonical,
      expiresAt: ticket.deadlineAt,
    });
    const record: OperationRecord = {
      summary,
      registration,
      fingerprint,
      expiresAt: ticket.deadlineAt,
      abort: new AbortController(),
      onTicketAbort: () => {
        this.#cancel(record, "cancelled");
      },
      view,
      arguments: value,
      ticket,
      timers: [],
      phase: "proposed",
      scrubOnSettle: false,
    };
    record.timers.push(
      this.#clock.setTimer(ticket.deadlineAt - now, () => {
        this.#cancel(record, "expired");
      }),
    );
    ticket.signal.addEventListener("abort", record.onTicketAbort, { once: true });
    this.#operations.set(summary.id, record);
    this.#open.set(fingerprint, record);
    return { ok: true, operation: view, deduplicated: false };
  }

  async #run(record: OperationRecord, dispatch: Dispatcher): Promise<ExecutionOutcome> {
    const view = record.view;
    if (record.phase !== "proposed" || view === null) {
      return record.outcome ?? denied("cancelled");
    }
    const preflight = this.#check(record);
    if ("denial" in preflight) {
      return this.#settle(record, denied(preflight.denial));
    }
    if (record.summary.target.kind === "origin") {
      const confirmer = this.#confirmer;
      if (confirmer === undefined) {
        return this.#settle(record, denied("confirmation_unavailable"));
      }
      record.phase = "confirming";
      // The wait ends when the authorizing grant or an ancestor expires, not only at the ticket.
      this.#armAuthority(record, preflight.grant);
      const signal = record.abort.signal;
      const answer = await awaitDetached(
        start(() => confirmer.confirmOperation(view, signal)),
        signal,
      );
      // Cancelled, expired, revoked or locked while asking: the denial is already recorded.
      if (phaseOf(record) !== "confirming") {
        return record.outcome ?? denied("cancelled");
      }
      if (answer !== true) {
        return this.#settle(record, denied("not_confirmed"));
      }
    }
    return this.#claimAndDispatch(record, dispatch);
  }

  /**
   * The claim. Everything up to the dispatcher call is synchronous: a full recheck, then one
   * clock reading that must lie before the effective deadline, then the slot reservation. No
   * exit between reservation and dispatch, and no clock reading after the deciding one.
   */
  async #claimAndDispatch(record: OperationRecord, dispatch: Dispatcher): Promise<ExecutionOutcome> {
    const check = this.#check(record);
    if ("denial" in check) {
      return this.#settle(record, denied(check.denial));
    }
    const now = this.#clock.now();
    const authorityEnds = this.#authorityEnds(check.grant);
    const deadlineAt = Math.min(
      now + record.registration.limits.callTimeoutSeconds * 1000,
      record.expiresAt,
      authorityEnds,
    );
    if (deadlineAt <= now) {
      return this.#settle(record, denied(authorityEnds <= now ? "no_grant" : "expired"));
    }
    const release = this.#reserveSlot(record.registration);
    if (release === null) {
      return this.#settle(record, denied("busy"));
    }
    record.phase = "dispatched";
    record.timers.push(
      this.#clock.setTimer(deadlineAt - now, () => {
        record.abort.abort();
      }),
    );
    const signal = record.abort.signal;
    const invocation: Invocation = Object.freeze({
      id: record.summary.id,
      tool: record.summary.tool,
      target: record.summary.target,
      arguments: record.arguments,
      deadlineAt,
    });
    const definitive = await runDispatch(dispatch, invocation, signal, release);

    // Authority is rechecked while the ticket is still held; finishing it says if work is current.
    const authorized = !signal.aborted && !("denial" in this.#check(record));
    const current = this.#finishTicket(record);
    if (definitive === null) {
      return this.#settle(record, { status: "unknown" });
    }
    if (!current || !authorized) {
      return this.#settle(record, { status: "stale", applied: definitive.applied });
    }
    if (!definitive.applied) {
      return this.#settle(record, { status: "failed", code: definitive.code });
    }
    return this.#settle(record, boundedResult(definitive.result, record.registration.limits.maxResultBytes));
  }

  // Independent tools ---------------------------------------------------------------------

  /**
   * Bind one registered tool of SDK capability kind `local` and its one trusted local
   * implementation for separately approved work. See {@link resolveLocalTool} for the rule.
   * The binding captures the current registration snapshot: any later `register` of that tool,
   * `removeModule`, emergency stop or `close` retires it for good.
   */
  bindIndependentTool(request: IndependentToolRequest, newRegistration: ToolRegistration): RegisterAndBindResult;
  bindIndependentTool(request: IndependentToolRequest): IndependentToolBindResult;
  bindIndependentTool(request: IndependentToolRequest, newRegistration?: ToolRegistration): RegisterAndBindResult {
    if (this.#locked) {
      return { ok: false, reason: "locked" };
    }
    let manifest: unknown;
    let engineVersion: unknown;
    let reference: unknown;
    let dispatch: unknown;
    try {
      ({ manifest, engineVersion, tool: reference, dispatch } = request);
    } catch {
      return { ok: false, reason: "invalid" };
    }
    const tool = toolReference(reference);
    const version = engineVersion ?? ENGINE_VERSION;
    if (tool === null || typeof dispatch !== "function" || typeof version !== "string" || !isSemanticVersion(version)) {
      return { ok: false, reason: "invalid" };
    }
    const key = toolKey(tool);
    let registration: ToolRegistration | undefined;
    if (newRegistration === undefined) {
      registration = this.#tools.get(key);
    } else {
      try {
        const snapshot = snapshotRegistration(newRegistration);
        if (snapshot === null || toolKey(snapshot.identity) !== key) {
          return { ok: false, reason: "registration_refused" };
        }
        registration = snapshot;
      } catch {
        return { ok: false, reason: "registration_refused" };
      }
    }
    const resolved = resolveLocalTool(manifest, version, tool, registration);
    if (!resolved.ok) {
      return resolved;
    }
    if (registration === undefined) {
      return { ok: false, reason: "unknown_tool" };
    }
    const state: BindingState = {
      key,
      registration,
      definition: resolved.definition,
      dispatch: dispatch as Dispatcher,
      closed: false,
      handle: null,
    };
    return this.#publishBinding(state, newRegistration === undefined ? "existing" : "new");
  }

  #publishBinding(state: BindingState, mode: "existing" | "new"): RegisterAndBindResult {
    const { key, registration } = state;
    if (this.#locked) {
      return { ok: false, reason: "locked" };
    }
    if (mode === "existing" && this.#tools.get(key) !== registration) {
      return { ok: false, reason: "unknown_tool" };
    }
    if (this.#bindings.has(key) || this.#bindings.size >= MAX_BINDINGS || (mode === "new" && this.#tools.has(key))) {
      return { ok: false, reason: "busy" };
    }
    if (mode === "new" && this.#tools.size >= MAX_TOOLS) {
      return { ok: false, reason: "registration_refused" };
    }
    const binding = createBinding(state.definition, () => this.#attach(state), () => {
      this.#closeBinding(state);
    });
    if (mode === "new") {
      this.#tools.set(key, registration);
    }
    this.#bindings.set(key, state);
    return { ok: true, binding };
  }

  #attach(state: BindingState): IndependentToolHandle | null {
    if (state.closed || state.handle !== null) {
      return null;
    }
    const inflight = new Set<AbortController>();
    state.handle = inflight;
    return Object.freeze({
      definition: state.definition,
      propose: (request: IndependentToolProposeRequest) => this.#proposeIndependent(state, inflight, request),
      dispatch: (proposal: IndependentToolProposal, call: IndependentToolCall) =>
        this.#dispatchIndependent(state, inflight, proposal, call),
      release: () => {
        abortAll(inflight);
        if (state.handle === inflight) {
          state.handle = null;
        }
      },
    });
  }

  #closeBinding(state: BindingState): void {
    state.closed = true;
    abortAll(state.handle);
    if (this.#bindings.get(state.key) === state) {
      this.#bindings.delete(state.key);
    }
  }

  /** Every condition the binding itself must still meet, as a refusal or `null`. */
  #bindingRefusal(state: BindingState, handle: Set<AbortController>): IndependentToolRefusal | null {
    if (state.closed || state.handle !== handle) {
      return "closed";
    }
    if (this.#locked) {
      return "locked";
    }
    return this.#tools.get(state.key) === state.registration ? null : "tool_changed";
  }

  #proposeIndependent(
    state: BindingState,
    handle: Set<AbortController>,
    request: IndependentToolProposeRequest,
  ): IndependentToolProposeResult {
    const refused = (reason: IndependentToolRefusal): IndependentToolProposeResult => ({ ok: false, reason });
    const unusable = this.#bindingRefusal(state, handle);
    if (unusable !== null) {
      return refused(unusable);
    }
    const { profile, job, operationId, inputs, remainingMs, signal } = request;
    if (!isIdentifier(profile) || !isIdentifier(job) || !isIdentifier(operationId) || !(signal instanceof AbortSignal)) {
      return refused("mismatch");
    }
    if (!isStringFields(inputs)) {
      return refused("invalid_arguments");
    }
    const supplied = canonicalJson(inputs);
    if (supplied === null) {
      return refused("invalid_arguments");
    }
    // The proposal's own deadline starts before the validator, like the caller's measurement.
    const now = this.#clock.now();
    // The same validator, canonical form and bound as a session proposal.
    const normalized = normalizeArguments(state.registration, supplied);
    if (!normalized.ok) {
      return refused(normalized.reason);
    }
    if (normalized.canonical !== supplied) {
      return refused("arguments_changed");
    }
    // The validator is host code: everything it could have changed is rechecked after it.
    const after = this.#bindingRefusal(state, handle);
    if (after !== null) {
      return refused(after);
    }
    if (signal.aborted) {
      return refused("cancelled");
    }
    if (!(typeof remainingMs === "number" && remainingMs > 0 && Number.isFinite(remainingMs))) {
      return refused("expired");
    }
    const proposal: IndependentToolProposal = Object.freeze({
      view: Object.freeze({ ...state.definition, arguments: normalized.canonical }),
    });
    this.#independent.set(proposal, {
      binding: state,
      handle,
      epoch: this.#epoch,
      profile,
      job,
      operationId,
      signal,
      deadlineAt: now + remainingMs,
      arguments: frozenJson(normalized.canonical),
      consumed: false,
    });
    return { ok: true, proposal };
  }

  #dispatchIndependent(
    state: BindingState,
    handle: Set<AbortController>,
    proposal: IndependentToolProposal,
    call: IndependentToolCall,
  ): IndependentToolDispatch {
    const refused = (reason: IndependentToolRefusal): IndependentToolDispatch => ({ dispatched: false, reason });
    const entry = this.#independent.get(proposal);
    if (entry?.binding !== state || entry.handle !== handle) {
      return refused("mismatch");
    }
    const { profile, job, operationId, remainingMs } = call;
    if (profile !== entry.profile || job !== entry.job || operationId !== entry.operationId) {
      return refused("mismatch");
    }
    if (entry.consumed) {
      return refused("consumed");
    }
    entry.consumed = true;
    const args = entry.arguments;
    entry.arguments = null;
    let now: number;
    try {
      now = this.#clock.now();
    } catch {
      return refused("cancelled");
    }
    const currentRefusal = (): IndependentToolRefusal | null => {
      const reason = this.#bindingRefusal(state, handle);
      if (reason !== null) return reason;
      if (entry.epoch !== this.#epoch) return "revoked";
      return entry.signal.aborted ? "cancelled" : null;
    };
    const unusable = currentRefusal();
    if (unusable !== null) {
      return refused(unusable);
    }
    const limits = state.registration.limits;
    const deadlineAt =
      typeof remainingMs === "number" && Number.isFinite(remainingMs)
        ? Math.min(now + limits.callTimeoutSeconds * 1000, entry.deadlineAt, now + remainingMs)
        : now;
    if (!Number.isFinite(deadlineAt) || deadlineAt <= now) {
      return refused("expired");
    }
    const release = this.#reserveSlot(state.registration);
    if (release === null) {
      return refused("busy");
    }
    const abort = new AbortController();
    const onJobAbort = (): void => {
      abort.abort();
    };
    entry.signal.addEventListener("abort", onJobAbort, { once: true });
    handle.add(abort);
    let timer: Timer | undefined;
    const cleanup = (): void => {
      entry.signal.removeEventListener("abort", onJobAbort);
      handle.delete(abort);
      timer?.cancel();
    };
    let readyAt: number;
    try {
      timer = this.#clock.setTimer(deadlineAt - now, onJobAbort);
      readyAt = this.#clock.now();
    } catch {
      release();
      cleanup();
      return refused("cancelled");
    }
    const withdrawn = currentRefusal();
    if (withdrawn !== null || abort.signal.aborted || !(readyAt >= now && readyAt < deadlineAt)) {
      release();
      cleanup();
      return refused(withdrawn ?? "expired");
    }
    const invocation: Invocation = Object.freeze({
      id: operationId,
      tool: state.definition.tool,
      target: state.definition.target,
      arguments: args,
      deadlineAt,
    });
    const outcome = runDispatch(state.dispatch, invocation, abort.signal, release).then(
      (definitive): IndependentToolOutcome => {
        cleanup();
        const current = !abort.signal.aborted && currentRefusal() === null;
        abort.abort();
        if (definitive === null) {
          return { status: "unknown" };
        }
        if (!current) {
          return { status: "stale", applied: definitive.applied };
        }
        if (!definitive.applied) {
          return { status: "failed", code: definitive.code };
        }
        return boundedResult(definitive.result, limits.maxResultBytes);
      },
    );
    return { dispatched: true, outcome };
  }

  /** All authorization conditions for an open operation, with the grant that satisfies them. */
  #check(record: OperationRecord): Check {
    if (this.#locked) {
      return { denial: "locked" };
    }
    if (record.abort.signal.aborted || record.ticket === null || record.ticket.signal.aborted) {
      return { denial: "cancelled" };
    }
    if (this.#clock.now() >= record.expiresAt) {
      return { denial: "expired" };
    }
    if (this.#tools.get(toolKey(record.summary.tool)) !== record.registration) {
      return { denial: "tool_changed" };
    }
    const grant = this.#findGrant(record.registration, record.summary.session, record.summary.job);
    return grant === undefined ? { denial: "no_grant" } : { grant };
  }

  /**
   * Cancel the operation when `grant`'s authority ends, unless another current grant still
   * covers it, in which case wait for that one. Revocation is handled by the sweep.
   */
  #armAuthority(record: OperationRecord, grant: GrantRecord): void {
    const ends = this.#authorityEnds(grant);
    if (!Number.isFinite(ends)) {
      return;
    }
    record.timers.push(
      this.#clock.setTimer(ends - this.#clock.now(), () => {
        if (record.phase === "settled") {
          return;
        }
        const check = this.#check(record);
        if ("denial" in check) {
          this.#cancel(record, check.denial);
        } else {
          this.#armAuthority(record, check.grant);
        }
      }),
    );
  }

  #findGrant(registration: ToolRegistration, session: number, job: string | null): GrantRecord | undefined {
    const { identity, capability, target } = registration;
    for (const grant of this.#grants.values()) {
      if (
        grant.module === identity.module &&
        grant.version === identity.version &&
        grant.capability === capability.id &&
        grant.session === session &&
        (grant.job ?? null) === job &&
        (target.kind === "local" || grant.origins === null || grant.origins.has(target.origin)) &&
        this.#isValid(grant)
      ) {
        return grant;
      }
    }
    return undefined;
  }

  #isValid(grant: GrantRecord): boolean {
    return this.#clock.now() < this.#authorityEnds(grant);
  }

  /** When `grant` stops authorizing: the earliest expiry along its chain, or never if revoked. */
  #authorityEnds(grant: GrantRecord): number {
    let ends = Number.POSITIVE_INFINITY;
    for (let current: GrantRecord | undefined = grant; current !== undefined; current = current.parent) {
      if (current.revoked) {
        return Number.NEGATIVE_INFINITY;
      }
      ends = Math.min(ends, current.expiresAt);
    }
    return ends;
  }

  /** Reserve a dispatch slot for the module; returns its one-shot release, or `null` if full. */
  #reserveSlot(registration: ToolRegistration): (() => void) | null {
    const module = registration.identity.module;
    const active = this.#active.get(module) ?? 0;
    if (active >= registration.limits.maxConcurrentCalls) {
      return null;
    }
    this.#active.set(module, active + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const remaining = (this.#active.get(module) ?? 1) - 1;
      if (remaining <= 0) {
        this.#active.delete(module);
      } else {
        this.#active.set(module, remaining);
      }
    };
  }

  #addGrant(fields: Omit<GrantRecord, "id" | "revoked">): GrantResult {
    if (this.#grants.size >= MAX_GRANTS) {
      for (const [id, grant] of this.#grants) {
        if (!this.#isValid(grant)) {
          this.#grants.delete(id);
        }
      }
      if (this.#grants.size >= MAX_GRANTS) {
        return { ok: false, reason: "capacity" };
      }
    }
    const id = randomUUID();
    this.#grants.set(id, { ...fields, id, revoked: false });
    return { ok: true, id };
  }

  #revokeWhere(predicate: (grant: GrantRecord) => boolean): void {
    for (const grant of this.#grants.values()) {
      if (predicate(grant)) {
        grant.revoked = true;
      }
    }
    this.#sweep();
  }

  #cancelWhere(predicate: (record: OperationRecord) => boolean, reason: DenialReason): void {
    for (const record of this.#operations.values()) {
      if (record.phase !== "settled" && predicate(record)) {
        this.#cancel(record, reason);
      }
    }
  }

  /** Abort open operations, dispatched or not, that no longer pass their recheck. */
  #sweep(): void {
    for (const record of this.#operations.values()) {
      if (record.phase === "settled") {
        continue;
      }
      const check = this.#check(record);
      if ("denial" in check) {
        this.#cancel(record, check.denial);
      }
    }
  }

  /**
   * Before dispatch the operation is denied now. In flight its signal aborts, and the waiting
   * `execute` settles it as `unknown` on the next turn whether or not the dispatcher reacts.
   */
  #cancel(record: OperationRecord, reason: DenialReason): void {
    if (record.phase === "settled") {
      return;
    }
    record.abort.abort();
    if (record.phase !== "dispatched") {
      this.#settle(record, denied(reason));
    }
  }

  /**
   * Record the outcome once and release everything the open operation held: timers, the
   * ticket, private arguments and display text. An unknown outcome is copied into the
   * separate payload-free ledger.
   */
  #settle(record: OperationRecord, outcome: ExecutionOutcome): ExecutionOutcome {
    if (record.phase === "settled") {
      return record.outcome ?? outcome;
    }
    record.phase = "settled";
    record.outcome = outcome;
    for (const timer of record.timers) {
      timer.cancel();
    }
    record.timers = [];
    record.abort.abort();
    this.#finishTicket(record);
    record.view = null;
    record.arguments = null;
    if (this.#open.get(record.fingerprint) === record) {
      this.#open.delete(record.fingerprint);
    }
    if (outcome.status === "unknown") {
      this.#unresolved.set(record.summary.id, { summary: record.summary, fingerprint: record.fingerprint });
      this.#unresolvedFingerprints.add(record.fingerprint);
    }
    if (record.scrubOnSettle) {
      this.#operations.delete(record.summary.id);
    }
    return outcome;
  }

  /** Finish and drop the caller's ticket, once. Returns whether the work was still current. */
  #finishTicket(record: OperationRecord): boolean {
    const ticket = record.ticket;
    if (ticket === null) {
      return false;
    }
    record.ticket = null;
    ticket.signal.removeEventListener("abort", record.onTicketAbort);
    return ticket.finish();
  }

  /** Drop the oldest settled operations to stay within the bound. */
  #makeRoom(): boolean {
    for (const [id, record] of this.#operations) {
      if (this.#operations.size < MAX_TRACKED_OPERATIONS) {
        break;
      }
      if (record.phase === "settled") {
        this.#operations.delete(id);
      }
    }
    return this.#unresolved.size < MAX_UNRESOLVED && this.#operations.size < MAX_TRACKED_OPERATIONS;
  }
}

/** Reads the phase after an await, where another call may have settled the operation. */
function phaseOf(record: OperationRecord): Phase {
  return record.phase;
}

/**
 * The one argument rule for session and independent proposals: the registered validator, then
 * canonical JSON of its output within {@link MAX_ARGUMENT_BYTES}.
 */
function normalizeArguments(registration: ToolRegistration, input: unknown): Normalized {
  let parsed: ParseResult<unknown>;
  try {
    parsed = registration.validateArguments(input);
  } catch {
    parsed = { ok: false, issues: [{ path: "", code: "validator_failed" }] };
  }
  if (!parsed.ok) {
    return { ok: false, reason: "invalid_arguments", issues: parsed.issues };
  }
  const canonical = canonicalJson(parsed.value);
  if (canonical === null) {
    return { ok: false, reason: "invalid_arguments" };
  }
  if (utf8ByteLength(canonical) > MAX_ARGUMENT_BYTES) {
    return { ok: false, reason: "arguments_too_large" };
  }
  return { ok: true, canonical };
}

/**
 * Call the dispatcher once and wait for its report or the signal. The slot is held until the
 * dispatcher really stops, even after the executor gave up. `null` when the outcome is unknown:
 * it threw, the signal aborted first, or the report is malformed.
 */
async function runDispatch(
  dispatch: Dispatcher,
  invocation: Invocation,
  signal: AbortSignal,
  release: () => void,
): Promise<DispatchResult | null> {
  const running = start(() => dispatch(invocation, signal));
  running.then(release, release);
  const reported = await awaitDetached(running, signal);
  return reported === ABORTED || reported === THREW ? null : dispatchResult(reported);
}

function abortAll(controllers: Set<AbortController> | null): void {
  for (const controller of controllers ?? []) {
    controller.abort();
  }
}

/** Call a callback that may throw synchronously; always returns a promise. */
function start<T>(callback: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(callback());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error("callback failed"));
  }
}

/**
 * Wait for `promise` or for `signal` to abort, whichever comes first. Detached: once the wait
 * is over, the handlers left on a promise that never settles hold only an emptied slot and
 * the signal, never the waiting caller or its data. Rejection becomes {@link THREW}.
 */
function awaitDetached<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof THREW | typeof ABORTED> {
  return new Promise((resolve) => {
    let finish: ((value: T | typeof THREW | typeof ABORTED) => void) | null = resolve;
    const onAbort = (): void => {
      done(ABORTED);
    };
    const done = (value: T | typeof THREW | typeof ABORTED): void => {
      const settle = finish;
      finish = null;
      signal.removeEventListener("abort", onAbort);
      settle?.(value);
    };
    if (signal.aborted) {
      done(ABORTED);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(done, () => {
      done(THREW);
    });
  });
}

function denied(reason: DenialReason): ExecutionOutcome {
  return { status: "denied", reason };
}

function toolKey(tool: ToolReference): string {
  return `${tool.module}\u0000${tool.server}\u0000${tool.tool}`;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

/** An own-data tool reference with valid identifiers, copied; otherwise `null`. */
function toolReference(value: unknown): ToolReference | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { module, server, tool } = value as Partial<Record<keyof ToolReference, unknown>>;
  return isIdentifier(module) && isIdentifier(server) && isIdentifier(tool) ? Object.freeze({ module, server, tool }) : null;
}

function isOriginList(origins: readonly string[] | undefined): boolean {
  return (
    origins === undefined ||
    (Array.isArray(origins) &&
      origins.length > 0 &&
      origins.every((origin) => typeof origin === "string" && origin.startsWith("https://")))
  );
}

function isLimit(value: unknown, ceiling: number): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= ceiling;
}

/**
 * An independent, deeply frozen copy of a registration, validated on the copy so getters or
 * later mutation of the caller's objects cannot change it. `null` when invalid.
 */
function snapshotRegistration(registration: ToolRegistration): ToolRegistration | null {
  const validateArguments: unknown = registration.validateArguments;
  if (typeof validateArguments !== "function") {
    return null;
  }
  const copied = canonicalJson({
    identity: registration.identity,
    capability: registration.capability,
    target: registration.target,
    limits: registration.limits,
  });
  if (copied === null) {
    return null;
  }
  const snapshot = frozenJson(copied) as Omit<ToolRegistration, "validateArguments">;
  const { identity, capability, target, limits } = snapshot;
  if (
    !isIdentifier(identity.module) ||
    !isSemanticVersion(identity.version) ||
    !isIdentifier(identity.server) ||
    !isIdentifier(identity.tool) ||
    !isIdentifier(capability.id) ||
    !CAPABILITY_KINDS.includes(capability.kind) ||
    typeof capability.summary !== "string" ||
    hasControlCharacters(capability.summary) ||
    !isLimit(limits.callTimeoutSeconds, MODULE_LIMIT_CEILINGS.callTimeoutSeconds) ||
    !isLimit(limits.maxResultBytes, MODULE_LIMIT_CEILINGS.maxResultBytes) ||
    !isLimit(limits.maxConcurrentCalls, MODULE_LIMIT_CEILINGS.maxConcurrentCalls)
  ) {
    return null;
  }
  // The target must be one the capability declares: a local capability reaches nothing remote.
  let consistent: boolean;
  switch (capability.kind) {
    case "local":
    case "read-private":
      consistent = target.kind === "local" && Object.keys(target).length === 1;
      break;
    case "network":
    case "remote-effect":
      consistent =
        Array.isArray(capability.origins) && target.kind === "origin" && capability.origins.includes(target.origin);
      break;
  }
  return consistent
    ? Object.freeze({ ...snapshot, validateArguments: validateArguments as ToolRegistration["validateArguments"] })
    : null;
}

function dispatchResult(value: unknown): DispatchResult | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const report = value as { applied?: unknown; result?: unknown; code?: unknown };
  if (report.applied === true) {
    return { applied: true, result: report.result };
  }
  if (report.applied === false) {
    return {
      applied: false,
      code: typeof report.code === "string" && FAILURE_CODE.test(report.code) ? report.code : "failed",
    };
  }
  return null;
}

function boundedResult(result: unknown, maxBytes: number): Extract<ExecutionOutcome, { readonly status: "succeeded" }> {
  const canonical = canonicalJson(result ?? null);
  if (canonical === null) {
    return { status: "succeeded", result: null, omitted: "not_json" };
  }
  if (utf8ByteLength(canonical) > maxBytes) {
    return { status: "succeeded", result: null, omitted: "too_large" };
  }
  return { status: "succeeded", result: frozenJson(canonical) };
}

const jsonValue = z.json();

/** A deeply frozen copy of canonical JSON text, through the shared validator. */
function frozenJson(canonical: string): unknown {
  const parsed = validate(jsonValue, JSON.parse(canonical));
  if (!parsed.ok) {
    throw new TypeError("canonical JSON did not parse as JSON");
  }
  return parsed.value;
}
