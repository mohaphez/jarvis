import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { type MonotonicClock, systemClock, type Timer } from "@jarvis/core";
import { claimIndependentWriter, type IndependentWriterLease, type ProfileOwnership } from "@jarvis/security";

import { attachTool, type IndependentToolHandle, type IndependentToolProposal } from "../../security/dist/independent-tool.js";
import { type Checkpoint, IndependentJobError, loadCheckpoint, saveCheckpoint } from "./checkpoints.js";
import {
  CODE, digest, fields, freezeIntent, freezeReport, INDEPENDENT_JOB_LIMITS, integer,
  type IndependentApproval, type IndependentIntent, type IndependentLocalAdapter,
  type IndependentRecord, type IndependentRequest, type IndependentSourceIdentity, type IndependentState,
  UUID,
} from "./independent-job.js";
import { type IndependentToolSource, toolReport } from "./independent-tool.js";
import {
  freezeInboxQuery, inboxEntry, INDEPENDENT_RESULT_NOTICE, lookupInbox, noticeContextAllowed,
  type IndependentInboxEntry, type IndependentInboxLookup, type IndependentInboxQuery,
  type IndependentNoticeOutcome, type IndependentNoticeSink, type IndependentRetainedResult,
} from "./inbox.js";
import {
  freezeEvidence, INDEPENDENT_RECONCILE_LIMITS, isReconcilable,
  type IndependentEvidence, type IndependentEvidenceRequest, type IndependentEvidenceSource, type IndependentReconcileOutcome,
} from "./reconciliation.js";

const callbackScope = new AsyncLocalStorage<boolean>();

interface IndependentStorageOptions {
  readonly ownership: ProfileOwnership;
  readonly profilePath: string;
  readonly clock?: MonotonicClock;
  /** Read-only sample. Explicit time/policy changes must first invalidate disclosure. */
  readonly wallNow?: () => number;
}

interface IndependentRunnerCommon extends IndependentStorageOptions {
  readonly approval: IndependentApproval;
  /** Process-local observation only. No inputs, output bytes, grants or replay. */
  readonly onToolEvent?: (event: IndependentToolEvent) => void;
  /** Optional trusted read-only status record for `adapter`. Absent: `reconcile` is unsupported. */
  readonly evidence?: IndependentEvidenceSource;
}

export interface IndependentInboxOptions extends IndependentStorageOptions {
  /** Current trusted unlocked, unrevoked, non-private policy. Only literal true permits access. */
  readonly isAllowed: () => boolean;
}

/** An exclusive history view with no execution or notice authority, including at runtime. */
export interface IndependentInbox {
  lookup(query?: IndependentInboxQuery): Promise<IndependentInboxLookup>;
  readResult(id: string): Promise<IndependentRetainedResult | null>;
  delete(job: string): Promise<boolean>;
  invalidateDisclosure(): void;
  stop(reason: "locked" | "revoked" | "emergency_stop" | "shutdown"): Promise<void>;
}

/**
 * Exactly one source: a trusted local `adapter`, or an executor-backed `tool` whose binding the
 * runner attaches for its lifetime and releases in `stop`.
 */
export type IndependentRunnerOptions = IndependentRunnerCommon & (
  | { readonly adapter: IndependentLocalAdapter; readonly tool?: never }
  | { readonly tool: IndependentToolSource; readonly adapter?: never }
);

/** How the runner performs its one operation. Selected once at open, never by a request. */
type Work =
  | { readonly kind: "adapter"; readonly run: IndependentLocalAdapter["run"] }
  | { readonly kind: "tool"; readonly handle: IndependentToolHandle };

interface RunnerSource {
  readonly onToolEvent: IndependentRunnerCommon["onToolEvent"];
  readonly adapter: IndependentSourceIdentity;
  readonly attach: () => Work;
  readonly approve: IndependentApproval["approve"];
  readonly observe: IndependentEvidenceSource["check"] | null;
}

/** One job's prepared operation: the tool path carries its one-use executor proposal. */
type Prepared =
  | Extract<Work, { readonly kind: "adapter" }>
  | { readonly kind: "tool"; readonly handle: IndependentToolHandle; readonly proposal: IndependentToolProposal };

export interface IndependentStatus {
  readonly job: string;
  readonly requestId: string;
  readonly state: IndependentState | "approving" | "denied";
}

export type IndependentToolEvent = Readonly<{
  version: 1;
  job: string;
  requestId: string;
  operationId: string;
} & (
  | { kind: "started"; total: number }
  | { kind: "settled"; state: Exclude<IndependentState, "claimed"> | "denied"; resultAvailable: boolean }
)>;

export type IndependentStart =
  | { readonly ok: true; readonly job: IndependentStatus; readonly deduplicated: boolean }
  | { readonly ok: false; readonly reason: "invalid" | "closed" | "capacity" | "conflict" | "reconcile_required" | "denied" | "reentrant" };

interface LiveJob {
  readonly job: string;
  readonly requestId: string;
  readonly operationId: string;
  readonly fingerprint: string;
  readonly abort: AbortController;
  readonly deadlineAt: number;
  readonly forgetAt: number;
  readonly label: string;
  readonly createdAt: number;
  readonly contentUntil: number;
  readonly origin: symbol | null;
  state: IndependentStatus["state"];
  dispatched: boolean;
  started?: boolean;
  reported?: boolean;
  callbackPending: boolean;
  accepted: boolean;
  pending: TerminalTransition | null;
  timer: Timer | null;
}

interface DisclosureGuard {
  readonly generation: number;
  readonly revision: number;
}

type TerminalTransition = Pick<IndependentRecord, "unresolved" | "text" | "pendingResult" | "failure"> & {
  readonly state: Exclude<IndependentState, "claimed">;
};

export class IndependentJobRunner {
  readonly #onToolEvent: IndependentRunnerCommon["onToolEvent"];
  readonly #options: IndependentInboxOptions;
  readonly #adapter: IndependentSourceIdentity | null;
  readonly #work: Work | null;
  readonly #approve: IndependentApproval["approve"] | null;
  readonly #evidence: IndependentEvidenceSource["check"] | null;
  readonly #lease: IndependentWriterLease;
  readonly #clock: MonotonicClock;
  readonly #wallNow: () => number;
  readonly #origin: number;
  readonly #wallOrigin: number;
  readonly #live = new Map<string, LiveJob>();
  /** At most one status observation per operation, aborted by stop. */
  readonly #observing = new Map<string, AbortController>();
  readonly #onOwnershipLost: () => void;
  #checkpoint: Checkpoint;
  #tail: Promise<unknown> = Promise.resolve();
  #queued = 0;
  #callbacks = 0;
  #closed = false;
  #poisoned = false;
  #parsing = false;
  #checking = false;
  #timing = false;
  #lastNow: number;
  #generation = 0;
  #disclosureRevision = 0;
  #retentionTimer: Timer | null = null;
  #closing: Promise<void> | null = null;
  #maintenance: Promise<void> | null = null;
  #maintenanceRequested = false;
  #inboxListener: (() => void) | null = null;

  private constructor(options: IndependentInboxOptions, source: RunnerSource | null, work: Work | null,
    lease: IndependentWriterLease, checkpoint: Checkpoint) {
    this.#options = options;
    this.#onToolEvent = source?.onToolEvent;
    this.#adapter = source?.adapter ?? null;
    this.#work = work;
    this.#approve = source?.approve ?? null;
    this.#evidence = source?.observe ?? null;
    this.#lease = lease;
    this.#checkpoint = checkpoint;
    this.#clock = options.clock ?? systemClock;
    this.#wallNow = options.wallNow ?? Date.now;
    this.#wallOrigin = Math.max(this.#wallNow(), checkpoint.highWaterMs);
    this.#origin = this.#clock.now();
    this.#lastNow = this.#wallOrigin;
    this.#onOwnershipLost = () => { void this.stop("shutdown").catch(() => undefined); };
  }

  static async open(options: IndependentRunnerOptions): Promise<IndependentJobRunner> {
    const approval = Object.freeze({
      approve: options.approval.approve.bind(options.approval), isAllowed: options.approval.isAllowed.bind(options.approval),
    });
    options = Object.freeze({ ...options, approval });
    // This is a trusted host seam, not an adapter registry selected by a request.
    const tool = options.tool;
    const local = options.adapter;
    const source: IndependentSourceIdentity | undefined = tool ?? local;
    if (source === undefined || (tool !== undefined && local !== undefined)) throw new IndependentJobError("invalid");
    const inputFields: unknown = source.inputFields;
    const evidence = options.evidence;
    const observe = typeof evidence?.check === "function" ? evidence.check.bind(evidence) : null;
    if (typeof source.id !== "string" || !CODE.test(source.id) || typeof source.version !== "string" || !CODE.test(source.version) ||
      !validInputFields(inputFields) || (evidence !== undefined && observe === null) ||
      (options.onToolEvent !== undefined && typeof options.onToolEvent !== "function") ||
      (local !== undefined && typeof local.run !== "function") ||
      typeof options.approval.approve !== "function" || typeof options.approval.isAllowed !== "function") {
      throw new IndependentJobError("invalid");
    }
    const adapter: IndependentSourceIdentity = Object.freeze({
      id: source.id, version: source.version, inputFields: Object.freeze([...inputFields]),
    });
    return this.#open({ ...options, isAllowed: approval.isAllowed }, {
      adapter, approve: approval.approve, observe, onToolEvent: options.onToolEvent,
      attach: () => {
        if (local !== undefined) return Object.freeze({ kind: "adapter", run: local.run.bind(local) });
        const handle = tool === undefined ? null : attachTool(tool.binding);
        if (handle === null) throw new IndependentJobError("invalid");
        return Object.freeze({ kind: "tool", handle });
      },
    });
  }

  /** Open retained history without supplying or attaching an executable source. */
  static async openInbox(options: IndependentInboxOptions): Promise<IndependentInbox> {
    const values = fields(options);
    if (values === null || Object.keys(values).some((key) =>
      !["ownership", "profilePath", "isAllowed", "clock", "wallNow"].includes(key)) ||
      typeof options.isAllowed !== "function") throw new IndependentJobError("invalid");
    const frozen = Object.freeze({ ...options, isAllowed: options.isAllowed.bind(options) });
    const runner = await this.#open(frozen, null);
    return Object.freeze({
      lookup: runner.lookup.bind(runner), readResult: runner.readResult.bind(runner),
      delete: runner.delete.bind(runner), invalidateDisclosure: runner.invalidateDisclosure.bind(runner),
      stop: runner.stop.bind(runner),
    });
  }

  static async #open(options: IndependentInboxOptions, source: RunnerSource | null): Promise<IndependentJobRunner> {
    const lease = claimIndependentWriter(options.ownership, options.profilePath);
    if (lease === null) throw new IndependentJobError("ownership");
    let work: Work | null = null;
    let initializing: IndependentJobRunner | null = null;
    try {
      if (source === null && !policyAllowed(options.isAllowed)) throw new IndependentJobError("closed");
      const now = (options.wallNow ?? Date.now)();
      if (!integer(now, 0, Number.MAX_SAFE_INTEGER - INDEPENDENT_JOB_LIMITS.maxMetadataMs)) throw new IndependentJobError("invalid");
      const checkpoint = await loadCheckpoint(options.profilePath, digest(options.profilePath), now);
      if (now < checkpoint.highWaterMs) throw new IndependentJobError("invalid");
      if (lease.signal.aborted) throw new IndependentJobError("ownership");
      work = source?.attach() ?? null;
      const runner = new IndependentJobRunner(options, source, work, lease, checkpoint);
      initializing = runner;
      lease.signal.addEventListener("abort", runner.#onOwnershipLost, { once: true });
      if (!runner.#usable()) throw new IndependentJobError("ownership");
      // Recovery never invokes approval or work. Claimed operations become unknown once.
      await runner.#write(async () => {
        if (source === null && !runner.#allowed()) throw new IndependentJobError("closed");
        const records = checkpoint.records.map((record): IndependentRecord => record.state === "claimed"
          ? Object.freeze({ ...record, state: "unknown", version: 2, unresolved: true }) : record.notice === "claimed"
            ? Object.freeze({ ...record, notice: "uncertain" }) : record);
        if (records.some((record, index) => record !== checkpoint.records[index])) {
          const saved = await runner.#commit(records, checkpoint.sealed, source === null ? () => runner.#allowed() : undefined);
          if (!saved) throw new IndependentJobError("closed");
        }
        await runner.#prune();
      });
      runner.#scheduleRetention();
      if (!runner.#usable()) throw new IndependentJobError("ownership");
      if (source === null && !runner.#allowed()) throw new IndependentJobError("closed");
      return runner;
    } catch (error) {
      await initializing?.stop("shutdown").catch(() => undefined);
      releaseWork(work);
      lease.release();
      throw error;
    }
  }

  /**
   * Reserves identity before any prompt. Returns without waiting for approval or work. With a
   * tool source the executor validates and freezes the exact call first; the approval then sees
   * it as `intent.tool`.
   */
  start(request: IndependentRequest, origin?: symbol): IndependentStart {
    if (callbackScope.getStore() === true || this.#parsing) return { ok: false, reason: "reentrant" };
    if (!this.#usable()) return { ok: false, reason: "closed" };
    if (this.#adapter === null || this.#work === null) return { ok: false, reason: "closed" };
    let intent: IndependentIntent | null;
    this.#parsing = true;
    try { intent = freezeIntent(request, this.#checkpoint.profile, this.#adapter, this.#now()); }
    finally { this.#parsing = false; }
    if (intent === null) return { ok: false, reason: "invalid" };
    if (this.#work.kind === "tool") {
      // Fully determined before validation: validation must not change the supplied fields.
      intent = Object.freeze({ ...intent, tool: Object.freeze({ ...this.#work.handle.definition, arguments: JSON.stringify(intent.inputs) }) });
    }
    const originValue: unknown = origin;
    if (originValue !== undefined && (typeof originValue !== "symbol" || Symbol.keyFor(originValue) !== undefined)) return { ok: false, reason: "invalid" };
    if (!this.#allowed()) return { ok: false, reason: "denied" };
    const now = this.#now();
    if (!this.#usable()) return { ok: false, reason: "closed" };
    this.#reclaimReservations(now);
    const fingerprint = digest(JSON.stringify(intent));
    // Reservations are synchronous, including simultaneous calls before either await.
    const existing = this.#live.get(intent.requestId) ?? this.#checkpoint.records.find((record) => record.requestId === intent.requestId);
    if (existing !== undefined) return existing.fingerprint === fingerprint
      ? { ok: true, job: status(existing), deduplicated: true } : { ok: false, reason: "conflict" };
    if (intent.expiresAt <= now) return { ok: false, reason: "denied" };
    if (this.#checkpoint.sealed || this.#checkpoint.records.some((record) => record.unresolved && record.adapter === intent.adapter.id)) {
      return { ok: false, reason: "reconcile_required" };
    }
    if ([...this.#live.values()].some((job) => job.operationId === intent.operationId) ||
      this.#checkpoint.records.some((record) => record.operationId === intent.operationId)) return { ok: false, reason: "conflict" };
    if (this.#live.size + this.#checkpoint.records.filter((record) => !this.#live.has(record.requestId)).length >= INDEPENDENT_JOB_LIMITS.maxRecords ||
      [...this.#live.values()].filter((job) => !job.abort.signal.aborted).length >= INDEPENDENT_JOB_LIMITS.maxActive ||
      this.#callbacks >= INDEPENDENT_JOB_LIMITS.maxCallbacks) return { ok: false, reason: "capacity" };
    const job = randomUUID();
    const abort = new AbortController();
    const deadlineAt = Math.min(intent.expiresAt, now + intent.limits.timeoutMs);
    const prepared = this.#prepare(intent, job, abort.signal, deadlineAt - now);
    if (typeof prepared === "string") return { ok: false, reason: prepared };
    const live: LiveJob = {
      job, requestId: intent.requestId, operationId: intent.operationId, fingerprint,
      abort, state: "approving", dispatched: false, timer: null, pending: null, callbackPending: true, accepted: false,
      deadlineAt, forgetAt: now + intent.retention.metadataMs,
      label: intent.label, createdAt: now, contentUntil: now + intent.retention.contentMs, origin: origin ?? null,
    };
    this.#live.set(live.requestId, live);
    this.#callbacks++;
    try {
      const timer = this.#clock.setTimer(Math.max(0, live.deadlineAt - this.#now()), () => {
        void this.#end(live, "expired").catch(() => undefined);
      });
      if (this.#current(live)) live.timer = timer;
      else timer.cancel();
    } catch {
      live.state = "denied";
      live.abort.abort();
    }
    queueMicrotask(() => {
      void this.#drive(live, intent, prepared).finally(() => {
        if (live.state === "denied") this.#settled(live, "denied", false);
        live.callbackPending = false;
        this.#callbacks--;
        this.#scheduleRetention();
      }).catch(() => undefined);
    });
    return { ok: true, job: status(live), deduplicated: false };
  }

  /**
   * The tool path's proposal: the executor's registered validator runs here, marked as a
   * callback so it cannot start jobs. Any change it causes to this runner is rechecked after.
   */
  #prepare(intent: IndependentIntent, job: string, signal: AbortSignal, remainingMs: number): Prepared | "invalid" | "denied" | "closed" {
    const work = this.#work;
    if (work === null) return "closed";
    if (work.kind === "adapter") return work;
    this.#parsing = true;
    let proposed: ReturnType<IndependentToolHandle["propose"]>;
    try {
      proposed = callbackScope.run(true, () => work.handle.propose(Object.freeze({
        profile: this.#checkpoint.profile, job, operationId: intent.operationId, inputs: intent.inputs, remainingMs, signal,
      })));
    } catch { return "denied"; }
    finally { this.#parsing = false; }
    if (!this.#usable()) return "closed";
    if (!proposed.ok) {
      return proposed.reason === "invalid_arguments" || proposed.reason === "arguments_too_large" || proposed.reason === "arguments_changed"
        ? "invalid" : "denied";
    }
    if (proposed.proposal.view.arguments !== intent.tool?.arguments) return "invalid";
    return Object.freeze({ kind: "tool", handle: work.handle, proposal: proposed.proposal });
  }

  /** Content-bearing local inspection requires the same current trusted policy as start. */
  inspect(): Promise<readonly IndependentRecord[]> {
    return this.#read((records) => records);
  }

  /** Synchronously invalidate in-flight reads/offers before changing host disclosure state.
   * Does not stop work, delete content, consume a pending notice or perform I/O.
   */
  invalidateDisclosure(): void { this.#disclosureRevision++; }

  /** Metadata only, including bounded live approval/denial reservations. Never dispatches. */
  lookup(query: IndependentInboxQuery = {}): Promise<IndependentInboxLookup> {
    const frozen = freezeInboxQuery(query);
    if (frozen === null) return Promise.reject(new IndependentJobError("invalid"));
    return this.#read((records, now) => {
      const entries: IndependentInboxEntry[] = records.map((record) => inboxEntry(record, now, this.#live.has(record.requestId)));
      const durable = new Set(records.map((record) => record.requestId));
      for (const live of this.#live.values()) {
        if (this.#adapter === null) continue;
        if (durable.has(live.requestId) || now >= live.forgetAt) continue;
        entries.push(Object.freeze({ job: live.job, requestId: live.requestId, label: live.label, state: live.state,
          unresolved: live.dispatched, failure: null,
          source: Object.freeze({ adapter: this.#adapter.id, version: this.#adapter.version }), observedAt: now,
          createdAt: live.createdAt, deadlineAt: live.deadlineAt, contentUntil: live.contentUntil,
          metadataUntil: live.forgetAt, currentProcess: true, resultAvailable: false, resultId: null, notice: null }));
      }
      return lookupInbox(entries, frozen, now);
    });
  }

  /** Explicit trusted local retrieval, separate from metadata and generic notices. */
  readResult(id: string): Promise<IndependentRetainedResult | null> {
    if (typeof id !== "string" || !UUID.test(id)) return Promise.reject(new IndependentJobError("invalid"));
    return this.#read((records) => {
      const record = records.find((entry) => entry.pendingResult === id);
      return record === undefined || record.text === null ? null : Object.freeze({ id, job: record.job, text: record.text,
        untrusted: true, source: Object.freeze({ adapter: record.adapter, version: record.adapterVersion }), contentUntil: record.contentUntil });
    });
  }

  /** One synchronous event listener. No replay on registration/open, no content or work. */
  onInboxReady(listener: () => void): () => void {
    if (!this.#usable()) throw new IndependentJobError("closed");
    if (typeof listener !== "function") throw new IndependentJobError("invalid");
    if (this.#inboxListener !== null) throw new IndependentJobError("busy");
    this.#inboxListener = listener;
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      if (this.#inboxListener === listener) this.#inboxListener = null;
    };
  }

  /** The trusted adapter forwards validated start progress for its exact invocation. */
  toolStarted(requestId: string, progress: { readonly operationId: string; readonly total: number }): void {
    const live = this.#live.get(requestId);
    const { operationId, total } = progress;
    if (typeof operationId !== "string" || live?.operationId !== operationId || !Number.isSafeInteger(total) || total < 1 ||
        !live.dispatched || live.state !== "claimed" || live.started || live.accepted || !this.#authorized(live)) return;
    live.started = true;
    this.#publish({ version: 1, job: live.job, requestId, operationId, kind: "started", total });
  }

  #settled(live: LiveJob, state: Exclude<IndependentState, "claimed"> | "denied", resultAvailable: boolean): void {
    if (live.reported) return;
    live.reported = true;
    this.#publish({ version: 1, job: live.job, requestId: live.requestId, operationId: live.operationId,
      kind: "settled", state, resultAvailable });
  }

  #publish(event: IndependentToolEvent): void {
    const listener = this.#onToolEvent;
    if (listener === undefined || !this.#usable()) return;
    try { callbackScope.run(true, () => { listener(Object.freeze(event)); }); }
    catch { /* Observers cannot change a tool outcome. */ }
  }

  /** Durable one-time claim, followed by direct generic output outside the writer. */
  async offerNotice(id: string, sink: IndependentNoticeSink): Promise<IndependentNoticeOutcome> {
    if (typeof id !== "string" || !UUID.test(id)) throw new IndependentJobError("invalid");
    const context = sink.context.bind(sink);
    const emit = sink.emit.bind(sink);
    const guard = this.#disclosureGuard();
    const claimed = await this.#write(async () => {
      await this.#prune();
      const current = this.#noticeRecord(id, guard, context);
      if (current === null) return "ineligible" as const;
      if (current.notice !== "pending") return "unavailable" as const;
      return await this.#replaceNotice(current, "claimed", () => this.#noticeRecord(id, guard, context)?.notice === "pending")
        ? "claimed" as const : "ineligible" as const;
    });
    if (claimed !== "claimed") return claimed;
    let outcome: IndependentNoticeOutcome = "suppressed";
    // Nothing is awaited between this fresh check and the synchronous local emission.
    if (this.#noticeRecord(id, guard, context)?.notice === "claimed") {
      try { outcome = (callbackScope.run(true, () => emit(INDEPENDENT_RESULT_NOTICE)) as unknown) === true ? "delivered" : "uncertain"; }
      catch { outcome = "uncertain"; }
    }
    const final = outcome;
    try {
      const saved = await this.#write(async () => {
        const record = this.#checkpoint.records.find((entry) => entry.pendingResult === id && entry.notice === "claimed");
        return record !== undefined && this.#usable() ? this.#replaceNotice(record, final) : false;
      });
      return saved ? final : "uncertain";
    } catch {
      // The persisted claim already forbids retry, even if acknowledgment cannot be saved.
      return "uncertain";
    }
  }

  /**
   * Shared read path. The returned promise is the public one: its single settling continuation
   * rechecks the captured guard and then resolves with a frozen data value, which settles it
   * synchronously with no callback or further promise adoption after that check.
   */
  #read<T>(view: (records: readonly IndependentRecord[], now: number) => T): Promise<T> {
    const guard = this.#disclosureGuard();
    if (!this.#allowed() || !this.#disclosureCurrent(guard)) return Promise.reject(new IndependentJobError("closed"));
    return new Promise<T>((resolve, reject) => {
      this.#write(async () => {
        await this.#prune();
        const now = this.#disclosureCheck(guard);
        if (now === null) throw new IndependentJobError("closed");
        return view(Object.freeze(this.#checkpoint.records.flatMap((record) => retainedRecord(record, now) ?? [])), now);
      }).then((value) => {
        if (this.#disclosureCurrent(guard)) resolve(value);
        else reject(new IndependentJobError("closed"));
      }, reject);
    });
  }

  #disclosureGuard(): DisclosureGuard {
    return Object.freeze({ generation: this.#generation, revision: this.#disclosureRevision });
  }

  #disclosureCurrent(guard: DisclosureGuard): boolean {
    return this.#usable() && guard.generation === this.#generation && guard.revision === this.#disclosureRevision;
  }

  /** Bounded observations, never a retry-until-stable loop. All ports are read-only samples.
   * A host transition must invalidate synchronously, including transitions inside a sample.
   * No finite ordering can detect arbitrary silent mutations by the last callback.
   */
  #disclosureCheck(guard: DisclosureGuard, eligible: () => boolean = () => true): number | null {
    const flagsAllowed = (): boolean => {
      if (!this.#disclosureCurrent(guard) || !this.#allowed() || !this.#disclosureCurrent(guard)) return false;
      try {
        const allowed = callbackScope.run(true, eligible);
        return allowed && this.#disclosureCurrent(guard);
      } catch { return false; }
    };
    // Sample time after policy/context, then confirm flags after the clock. The second
    // observation also covers expiry caused by the preceding policy/context sample.
    let now = this.#lastNow;
    for (let observation = 0; observation < 2; observation++) {
      if (!flagsAllowed()) return null;
      now = this.#now();
      if (!this.#disclosureCurrent(guard)) return null;
    }
    return flagsAllowed() ? now : null;
  }

  #noticeRecord(id: string, guard: DisclosureGuard, context: IndependentNoticeSink["context"]): IndependentRecord | null {
    const before = this.#checkpoint.records.find((record) => record.pendingResult === id);
    if (before === undefined) return null;
    const origin = this.#live.get(before.requestId)?.origin ?? null;
    const now = this.#disclosureCheck(guard, () => noticeContextAllowed(context(), origin));
    if (now === null) return null;
    return this.#checkpoint.records.find((record) => record.pendingResult === id && record.state === "succeeded" && now < record.contentUntil) ?? null;
  }

  #replaceNotice(record: IndependentRecord, notice: NonNullable<IndependentRecord["notice"]>, beforeSave?: () => boolean): Promise<boolean> {
    return this.#commit(this.#checkpoint.records.map((entry) => entry === record ? Object.freeze({ ...entry, notice }) : entry),
      this.#checkpoint.sealed, beforeSave);
  }

  /** Delete retained content and pending delivery, preserving bounded replay protection. */
  async delete(job: string): Promise<boolean> {
    const admission = this.#disclosureGuard();
    if (!this.#allowed() || !this.#disclosureCurrent(admission)) throw new IndependentJobError("closed");
    this.#generation++;
    let guard = this.#disclosureGuard();
    const live = [...this.#live.values()].find((entry) => entry.job === job);
    if (live !== undefined && !live.abort.signal.aborted) {
      const ending = this.#end(live, "cancelled");
      // Cancellation advances generation synchronously; keep the original disclosure revision.
      guard = Object.freeze({ ...guard, generation: this.#generation });
      await ending;
    }
    if (!this.#usable()) throw new IndependentJobError("closed");
    return this.#write(async () => {
      if (this.#disclosureCheck(guard) === null) throw new IndependentJobError("closed");
      const record = this.#checkpoint.records.find((entry) => entry.job === job);
      if (record === undefined) return false;
      return this.#commit(this.#checkpoint.records.map((entry) => entry === record ? Object.freeze({ ...entry, text: null, pendingResult: null, notice: null }) : entry),
        this.#checkpoint.sealed, () => this.#disclosureCheck(guard) !== null);
    });
  }

  async cancel(job: string): Promise<boolean> {
    const live = [...this.#live.values()].find((entry) => entry.job === job);
    return live !== undefined && this.#usable() ? this.#end(live, "cancelled") : false;
  }

  /**
   * Explicit trusted check of one retained unresolved operation through the configured
   * read-only status source. Never dispatches, prompts, creates a result or notice, or
   * extends retention. Settles once through the writer, and only while the same access,
   * disclosure revision, ownership and record still hold. `signal` withdraws the request.
   */
  async reconcile(job: string, signal?: AbortSignal): Promise<IndependentReconcileOutcome> {
    if (typeof job !== "string" || !UUID.test(job) || (signal !== undefined && !(signal instanceof AbortSignal))) {
      throw new IndependentJobError("invalid");
    }
    if (callbackScope.getStore() === true || this.#parsing) return "busy";
    if (this.#evidence === null) return "unsupported";
    const guard = this.#disclosureGuard();
    const currentRequest = (): boolean => signal?.aborted !== true && this.#disclosureCurrent(guard);
    const holds = (): boolean => currentRequest() && this.#allowed() && currentRequest();
    if (!holds()) return "stopped";
    const selected = await this.#write(async () => {
      await this.#prune();
      if (!holds()) return "stopped" as const;
      const chosen = this.#reconcilable(job);
      if (typeof chosen === "string") return chosen;
      // Reserved synchronously with the selection, before any other writer entry runs.
      const abort = new AbortController();
      this.#observing.set(chosen.operationId, abort);
      this.#callbacks++;
      return { record: chosen, abort };
    });
    if (typeof selected === "string") return selected;
    const { record, abort } = selected;
    const evidence = await this.#observe(record, abort, signal, holds);
    if (typeof evidence === "string") return evidence;
    if (evidence.status === "unknown") return "unknown";
    if (!holds()) return "stopped";
    return this.#write(async () => {
      await this.#prune();
      if (this.#checkpoint.sealed) return "sealed";
      const current = this.#checkpoint.records.find((entry) => entry.job === record.job);
      if (current === undefined || !sameUnresolved(current, record)) return "ineligible";
      const settled: IndependentRecord = Object.freeze({ ...current, version: 2, state: evidence.status, unresolved: false,
        failure: evidence.status === "failed" ? evidence.code : null, text: null, pendingResult: null, notice: null });
      const canSettle = (): boolean => holds() && this.#lastNow < current.metadataUntil;
      if (!await this.#commit(this.#checkpoint.records.map((entry) => entry === current ? settled : entry), this.#checkpoint.sealed, canSettle)) {
        if (this.#lastNow >= current.metadataUntil && this.#usable()) {
          await this.#prune();
          if (this.snapshot().sealed) return "sealed";
        }
        return "stopped";
      }
      // A settled live reservation reports the durable state to identical later requests.
      const live = this.#live.get(settled.requestId);
      if (live !== undefined) live.state = settled.state;
      return evidence.status;
    });
  }

  /** Eligibility after pruning: retained, unresolved, terminal, settled in this process, same source. */
  #reconcilable(job: string): IndependentRecord | Exclude<IndependentReconcileOutcome, "succeeded" | "failed" | "unknown" | "unavailable" | "stopped"> {
    if (this.#checkpoint.sealed) return "sealed";
    const record = this.#checkpoint.records.find((entry) => entry.job === job);
    if (record === undefined || !isReconcilable(record)) return "ineligible";
    const live = this.#live.get(record.requestId);
    // A dispatch whose call or transition is still open is active, never probed.
    if (live !== undefined && (!live.abort.signal.aborted || live.callbackPending || live.pending !== null)) return "ineligible";
    if (this.#adapter === null || record.adapter !== this.#adapter.id || record.adapterVersion !== this.#adapter.version) return "unsupported";
    if (this.#observing.has(record.operationId) || this.#observing.size >= INDEPENDENT_JOB_LIMITS.maxActive ||
      this.#callbacks >= INDEPENDENT_JOB_LIMITS.maxCallbacks) return "busy";
    return record;
  }

  /** One bounded status call outside the writer. Its reservation lasts until the source settles. */
  #observe(record: IndependentRecord, abort: AbortController, signal: AbortSignal | undefined,
    holds: () => boolean): Promise<IndependentEvidence | "unavailable" | "stopped"> {
    const identity: Omit<IndependentEvidenceRequest, "signal"> = Object.freeze({
      profile: this.#checkpoint.profile, job: record.job, operationId: record.operationId, fingerprint: record.fingerprint,
      adapter: Object.freeze({ id: record.adapter, version: record.adapterVersion }),
    });
    const check = this.#evidence;
    return new Promise((resolve) => {
      let open = true;
      let timer: Timer | null = null;
      const finish = (value: IndependentEvidence | "unavailable" | "stopped"): void => {
        if (!open) return;
        open = false;
        timer?.cancel();
        signal?.removeEventListener("abort", withdrawn);
        abort.abort();
        resolve(value);
      };
      const withdrawn = (): void => { finish("stopped"); };
      abort.signal.addEventListener("abort", withdrawn, { once: true });
      signal?.addEventListener("abort", withdrawn, { once: true });
      let pending: Promise<unknown>;
      try {
        if (check === null || signal?.aborted === true) throw new IndependentJobError("closed");
        timer = this.#clock.setTimer(INDEPENDENT_RECONCILE_LIMITS.observeMs, () => { finish("unavailable"); });
        if (abort.signal.aborted) timer.cancel();
        if (this.#now() >= record.metadataUntil || !holds() || abort.signal.aborted) {
          finish("stopped");
          pending = Promise.resolve();
        } else {
          pending = callbackScope.run(true, () => Promise.resolve(check(Object.freeze({ ...identity, signal: abort.signal }))));
        }
      } catch {
        finish(signal?.aborted === true || abort.signal.aborted ? "stopped" : "unavailable");
        pending = Promise.resolve();
      }
      void pending.then(
        (value) => { finish(callbackScope.run(true, () => freezeEvidence(value, identity)) ?? "unavailable"); },
        () => { finish("unavailable"); },
      ).finally(() => {
        if (this.#observing.get(record.operationId) === abort) this.#observing.delete(record.operationId);
        this.#callbacks--;
      });
    });
  }

  snapshot(): { readonly callbacks: number; readonly records: number; readonly closed: boolean; readonly storageFault: boolean; readonly sealed: boolean } {
    return Object.freeze({ callbacks: this.#callbacks, records: this.#checkpoint.records.length, closed: this.#closed,
      storageFault: this.#poisoned, sealed: this.#checkpoint.sealed });
  }

  /** Host MUST call for lock/revocation/emergency/shutdown; voice sleep never calls this. */
  stop(reason: "locked" | "revoked" | "emergency_stop" | "shutdown"): Promise<void> {
    if (!["locked", "revoked", "emergency_stop", "shutdown"].includes(reason)) return Promise.reject(new IndependentJobError("invalid"));
    if (this.#closing !== null) return this.#closing;
    if (this.#closed) return Promise.resolve();
    this.#closed = true; // invalidate before abort listeners, pending writes or other callbacks
    releaseWork(this.#work); // retire executor authority synchronously, before any await
    this.#inboxListener = null;
    this.#generation++;
    this.#retentionTimer?.cancel();
    this.#retentionTimer = null;
    for (const live of this.#live.values()) {
      if (live.abort.signal.aborted) continue;
      if (!live.accepted) {
        live.pending = terminal("cancelled", live.dispatched);
        live.state = "cancelled";
      }
      live.timer?.cancel();
      live.timer = null;
      live.abort.abort();
    }
    for (const observation of this.#observing.values()) observation.abort();
    // Close shares the one reserved maintenance slot, then drains already admitted readers.
    const maintenance = this.#requestMaintenance();
    this.#closing = Promise.all([maintenance, this.#tail]).then(() => undefined).finally(() => {
      this.#lease.signal.removeEventListener("abort", this.#onOwnershipLost);
      this.#lease.release();
    });
    return this.#closing;
  }

  async #drive(live: LiveJob, intent: IndependentIntent, prepared: Prepared): Promise<void> {
    try {
      const approve = this.#approve;
      if (approve === null) return;
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      const approved: unknown = await callbackScope.run(true, async () => approve(intent, live.abort.signal));
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      if (approved !== true) { live.state = "denied"; live.timer?.cancel(); live.abort.abort(); return; }
      await this.#write(async () => {
        await this.#prune();
        const now = this.#now();
        if (!this.#authorized(live)) return;
        if (this.#checkpoint.sealed || this.#checkpoint.records.some((record) => record.unresolved && record.adapter === intent.adapter.id)) {
          live.state = "denied"; live.timer?.cancel(); live.abort.abort(); return;
        }
        const record: IndependentRecord = Object.freeze({
          job: live.job, requestId: intent.requestId, operationId: intent.operationId, fingerprint: live.fingerprint,
          adapter: intent.adapter.id, adapterVersion: intent.adapter.version, label: intent.label,
          version: 1, state: "claimed", unresolved: true, createdAt: now, deadlineAt: live.deadlineAt,
          contentUntil: now + intent.retention.contentMs, metadataUntil: now + intent.retention.metadataMs,
          resultBytes: intent.limits.resultBytes, pendingResult: null, notice: null, text: null, failure: null,
        });
        await this.#commit([...this.#checkpoint.records, record]);
      });
      // Durable claim is complete; no awaited work or policy callback between final check and dispatch.
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      const claim = this.#checkpoint.records.find((record) => record.job === live.job);
      if (claim?.state !== "claimed" || claim.version !== 1 || claim.fingerprint !== live.fingerprint ||
        claim.operationId !== intent.operationId || claim.adapter !== intent.adapter.id || claim.adapterVersion !== intent.adapter.version) return;
      live.dispatched = true;
      live.state = "claimed";
      let report: unknown;
      if (prepared.kind === "tool") {
        // Remaining time from the sample #authorized just took; the executor converts it to its own clock.
        const issued = callbackScope.run(true, () => prepared.handle.dispatch(prepared.proposal, Object.freeze({
          profile: this.#checkpoint.profile, job: claim.job, operationId: claim.operationId, remainingMs: claim.deadlineAt - this.#lastNow,
        })));
        if (issued.dispatched) {
          report = toolReport(await issued.outcome);
        } else {
          // Refused before the implementation was called: the effect provably did not happen.
          if (live.pending === null && !live.abort.signal.aborted) live.dispatched = false;
          report = Object.freeze({ status: "failed", code: issued.reason });
        }
      } else {
        report = await callbackScope.run(true, async () => prepared.run(Object.freeze({
          inputs: intent.inputs, signal: live.abort.signal, operationId: intent.operationId, resultBytes: intent.limits.resultBytes,
        })));
      }
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      const outcome = callbackScope.run(true, () => freezeReport(report, intent.limits.resultBytes));
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      live.pending = Object.freeze({ state: outcome.status, unresolved: outcome.status === "unknown",
        text: outcome.status === "succeeded" ? outcome.text : null,
        pendingResult: outcome.status === "succeeded" ? randomUUID() : null,
        failure: outcome.status === "failed" ? outcome.code : null });
      live.accepted = true;
      await this.#requestMaintenance();
      if (this.#usable() && this.#checkpoint.records.some((record) => record.job === live.job && record.pendingResult !== null)) {
        try { callbackScope.run(true, () => this.#inboxListener?.()); } catch { /* A local observer cannot undo settlement. */ }
      }
    } catch {
      // An adapter/prompt exception never proves an unobserved operation did not happen.
      await this.#end(live, live.dispatched ? "unknown" : "cancelled").catch(() => undefined);
    }
  }

  #current(live: LiveJob): boolean {
    const now = this.#now();
    // Clock ports can revoke synchronously. All comparisons after the sample are pure.
    return this.#usable() && this.#live.get(live.requestId) === live && !live.abort.signal.aborted && now < live.deadlineAt;
  }

  #authorized(live: LiveJob): boolean { return this.#current(live) && this.#allowed() && this.#current(live); }

  async #end(live: LiveJob, outcome: "cancelled" | "expired" | "unknown"): Promise<boolean> {
    if (!this.#invalidate(live, outcome)) return false;
    await this.#requestMaintenance();
    return true;
  }

  #invalidate(live: LiveJob, outcome: "cancelled" | "expired" | "unknown"): boolean {
    // Cancellation from inside a clock sample must invalidate immediately, without
    // recursively invoking that same port before its outer sample has returned.
    const now = this.#timing ? this.#lastNow : this.#now();
    if (live.accepted || live.abort.signal.aborted || this.#live.get(live.requestId) !== live) return false;
    this.#generation++;
    live.state = now >= live.deadlineAt ? "expired" : outcome;
    live.pending = terminal(live.state, live.dispatched);
    // Reserve the coalesced mandatory slot before abort listeners can re-enter.
    void this.#requestMaintenance().catch(() => undefined);
    live.timer?.cancel(); live.timer = null; live.abort.abort();
    return true;
  }

  #usable(): boolean { return !this.#closed && !this.#poisoned && !this.#lease.signal.aborted; }

  #allowed(): boolean {
    if (!this.#usable() || this.#checking) return false;
    this.#checking = true;
    try { return policyAllowed(this.#options.isAllowed) && this.#usable(); }
    finally { this.#checking = false; }
  }

  #now(): number {
    if (this.#timing) throw new IndependentJobError("invalid");
    this.#timing = true;
    try {
      const wall = this.#wallNow();
      const monotonic = this.#clock.now();
      if (!Number.isFinite(monotonic) || !integer(wall, 0, Number.MAX_SAFE_INTEGER - INDEPENDENT_JOB_LIMITS.maxMetadataMs)) throw new IndependentJobError("invalid");
      this.#lastNow = Math.max(this.#lastNow, wall, this.#wallOrigin + Math.max(0, monotonic - this.#origin));
      return Math.floor(this.#lastNow);
    } finally { this.#timing = false; }
  }

  #write<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#queued >= INDEPENDENT_JOB_LIMITS.maxWrites) return Promise.reject(new IndependentJobError("busy"));
    return this.#enqueue(operation);
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.#queued++;
    const result = this.#tail.then(operation).finally(() => { this.#queued--; });
    this.#tail = result.catch(() => undefined);
    return result;
  }

  /** One extra writer entry coalesces at most one terminal slot per bounded live job. */
  #requestMaintenance(): Promise<void> {
    this.#maintenanceRequested = true;
    if (this.#maintenance !== null) return this.#maintenance;
    this.#maintenance = this.#enqueue(async () => {
      try {
        do {
          this.#maintenanceRequested = false;
          if (this.#poisoned || !this.#owns()) return;
          for (const live of this.#live.values()) await this.#drainTerminal(live);
          await this.#prune();
        } while (this.#hasMaintenanceRequest());
      } finally {
        // Clear inside the writer, before its promise resolves, so a later request gets
        // its own awaited entry rather than attaching to an already completed sweep.
        this.#maintenance = null;
      }
    });
    return this.#maintenance;
  }

  #hasMaintenanceRequest(): boolean { return this.#maintenanceRequested; }

  async #drainTerminal(live: LiveJob): Promise<void> {
    if (live.pending === null) return;
    const pending = live.pending;
    live.pending = null;
    const current = this.#checkpoint.records.find((record) => record.job === live.job &&
      record.operationId === live.operationId && record.fingerprint === live.fingerprint);
    if (current !== undefined) {
      const retained = this.#lastNow < current.contentUntil;
      const next: IndependentRecord = Object.freeze({ ...current, ...pending, version: 2,
        unresolved: (pending.state === "cancelled" || pending.state === "expired") && current.state !== "claimed"
          ? current.unresolved : pending.unresolved,
        text: retained ? pending.text : null, pendingResult: retained ? pending.pendingResult : null });
      const settled = Object.freeze({ ...next, notice: next.pendingResult === null ? null : "pending" as const });
      if (!await this.#commit(this.#checkpoint.records.map((record) => record === current ? settled : record))) {
        live.pending ??= pending;
        this.#maintenanceRequested = true;
        return;
      }
    }
    if (transitionOf(live) === null) {
      live.state = pending.state;
      live.timer?.cancel(); live.timer = null; live.abort.abort();
      this.#settled(live, pending.state, current !== undefined && pending.pendingResult !== null && this.#lastNow < current.contentUntil);
    }
  }

  async #commit(records: readonly IndependentRecord[], sealed = this.#checkpoint.sealed, beforeSave?: () => boolean): Promise<boolean> {
    const generation = this.#generation;
    this.#now();
    if (this.#poisoned || this.#lease.signal.aborted) throw new IndependentJobError("storage");
    if (beforeSave !== undefined && !beforeSave()) return false;
    if (generation !== this.#generation) return false;
    const next: Checkpoint = Object.freeze({ ...this.#checkpoint, records: Object.freeze([...records]), highWaterMs: Math.floor(this.#lastNow), sealed });
    try {
      await saveCheckpoint(this.#options.profilePath, next);
      this.#checkpoint = next;
      if (!this.#owns()) throw new IndependentJobError("ownership");
      this.#scheduleRetention();
      return true;
    } catch (error) {
      this.#poisoned = true; // even a failed fsync may follow successful rename
      for (const live of this.#live.values()) { live.timer?.cancel(); live.abort.abort(); }
      this.#retentionTimer?.cancel(); this.#retentionTimer = null;
      throw error;
    }
  }

  #owns(): boolean { return !this.#lease.signal.aborted; }

  async #prune(): Promise<void> {
    const now = this.#now();
    let sealed = this.#checkpoint.sealed;
    const records: IndependentRecord[] = [];
    for (const record of this.#checkpoint.records) {
      const retained = retainedRecord(record, now);
      if (retained === null) {
        sealed ||= record.unresolved;
        const live = this.#live.get(record.requestId);
        if (live !== undefined && !live.abort.signal.aborted) {
          live.state = "expired"; live.pending = null; live.timer?.cancel(); live.timer = null; live.abort.abort();
        }
        continue;
      }
      records.push(retained);
    }
    if (records.length !== this.#checkpoint.records.length || records.some((record, index) => record !== this.#checkpoint.records[index]) || sealed !== this.#checkpoint.sealed) {
      await this.#commit(records, sealed);
    }
    this.#reclaimReservations(now);
    this.#scheduleRetention();
  }

  #reclaimReservations(now: number): void {
    const durable = new Set(this.#checkpoint.records.map((record) => record.requestId));
    for (const [id, live] of this.#live) {
      if (!live.callbackPending && live.abort.signal.aborted && live.pending === null && now >= live.forgetAt && !durable.has(id)) {
        this.#live.delete(id);
      }
    }
  }

  #scheduleRetention(): void {
    this.#retentionTimer?.cancel(); this.#retentionTimer = null;
    if (!this.#usable()) return;
    const durable = new Set(this.#checkpoint.records.map((record) => record.requestId));
    const deadlines = [
      ...this.#checkpoint.records.flatMap((record) => [record.metadataUntil, ...(record.pendingResult === null ? [] : [record.contentUntil])]),
      ...[...this.#live.values()].filter((live) => !live.callbackPending && live.abort.signal.aborted && !durable.has(live.requestId)).map((live) => live.forgetAt),
    ];
    if (deadlines.length === 0) return;
    const delay = Math.max(0, Math.min(...deadlines) - this.#now());
    if (!this.#usable()) return;
    const timer = this.#clock.setTimer(delay, () => {
      if (this.#usable()) void this.#requestMaintenance().catch(() => undefined);
    });
    if (this.#usable()) this.#retentionTimer = timer;
    else timer.cancel();
  }
}

function status(record: IndependentRecord | LiveJob): IndependentStatus {
  return Object.freeze({ job: record.job, requestId: record.requestId, state: record.state });
}

/** Compare-and-set precondition: the same identity, still in the observed unresolved state. */
function sameUnresolved(current: IndependentRecord, observed: IndependentRecord): boolean {
  return current.requestId === observed.requestId && current.operationId === observed.operationId &&
    current.fingerprint === observed.fingerprint && current.adapter === observed.adapter &&
    current.adapterVersion === observed.adapterVersion && current.createdAt === observed.createdAt &&
    current.state === observed.state && current.unresolved && isReconcilable(current);
}

function validInputFields(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= INDEPENDENT_JOB_LIMITS.maxFields &&
    value.every((field: unknown) => typeof field === "string" && CODE.test(field)) && new Set(value).size === value.length;
}

/** Detach an executor-backed source; a local adapter holds nothing to release. */
function releaseWork(work: Work | null): void {
  if (work?.kind === "tool") work.handle.release();
}

function policyAllowed(sample: () => boolean): boolean {
  try { return (sample() as unknown) === true; }
  catch { return false; }
}

function terminal(state: "cancelled" | "expired" | "unknown", unresolved: boolean): TerminalTransition {
  return Object.freeze({ state, unresolved, text: null, pendingResult: null, failure: null });
}

/** Re-read after storage and its host callbacks, which can replace the pending transition. */
function transitionOf(live: LiveJob): TerminalTransition | null { return live.pending; }

/** One retention rule for durable pruning and the view after the last inspection callback. */
function retainedRecord(record: IndependentRecord, now: number): IndependentRecord | null {
  if (now >= record.metadataUntil) return null;
  return now >= record.contentUntil && record.pendingResult !== null
    ? Object.freeze({ ...record, text: null, pendingResult: null, notice: null }) : record;
}
