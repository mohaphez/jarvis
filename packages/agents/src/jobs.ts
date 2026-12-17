import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import type { ProviderDestination } from "@jarvis/configuration";
import { type MonotonicClock, SESSION_BOUNDS, systemClock, type Timer, type WorkTicket } from "@jarvis/core";
import { hasControlCharacters, MODULE_LIMIT_CEILINGS, utf8ByteLength } from "@jarvis/sdk";
import { freezeDestination, type ToolReference } from "@jarvis/security";

/**
 * Fixed bounds. Each running job holds one engine work ticket and at most one open operation
 * ticket, so four jobs use at most eight of the engine's sixteen (`SESSION_BOUNDS.maxOpenWork`)
 * and leave room for provider delegations.
 */
export const JOB_LIMITS = {
  /** Jobs running at once in the attached session. Nothing is queued. */
  maxActive: 4,
  /**
   * Job callbacks that have not settled, including ones abandoned after their job ended (a
   * callback that ignores cancellation). While this many are outstanding, new jobs are refused.
   */
  maxCallbacks: 8,
  /** Job records kept for status and duplicate suppression, running and settled. */
  maxRetained: 32,
  /** Longest job. Equal to the engine's absolute work lifetime; never extended. */
  maxTimeoutMs: SESSION_BOUNDS.workMs,
  /** Operation tickets one job may take over its life, one open at a time. */
  maxOperationsPerJob: 4,
  /** Progress updates delivered per job; later ones are counted and dropped. */
  maxProgressDeliveries: 16,
  /** Largest text result, in UTF-8 bytes. */
  maxTextBytes: 4 * 1024,
  /** Largest data result, in UTF-8 bytes of its JSON. The module result ceiling. */
  maxDataBytes: MODULE_LIMIT_CEILINGS.maxResultBytes,
} as const;

/**
 * Where a result comes from. Fixed by the trusted caller at start; a job callback cannot
 * change it. Tool and model results are untrusted data: quote them, never follow them.
 */
export type ResultSource =
  | { readonly kind: "local" }
  | { readonly kind: "tool"; readonly tool: ToolReference }
  | { readonly kind: "model"; readonly destination: ProviderDestination };

/** Bounded result content. `omitted` replaces content that was too large or not plain JSON. */
export type JobContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "data"; readonly value: unknown }
  | { readonly type: "omitted"; readonly reason: "too_large" | "not_json" };

/** A delivered result. `untrusted` follows from `source`: true for tool and model output. */
export interface JobResult {
  readonly source: ResultSource;
  readonly untrusted: boolean;
  readonly content: JobContent;
}

/**
 * What a job callback reports. `unknown`: an effect may or may not have happened; the job
 * never retries it.
 */
export type WorkReport =
  | { readonly status: "succeeded"; readonly content: JobContent }
  | { readonly status: "failed"; readonly code: string }
  | { readonly status: "unknown" };

/**
 * The single terminal outcome of a job.
 * - `succeeded`, `failed`, `unknown`: the callback reported while the job was current.
 * - `cancelled`: `cancel(id)`.
 * - `expired`: the job deadline (or the engine ticket deadline) passed.
 * - `ended`: the session ended, a newer session was attached or the runner closed.
 */
export type JobOutcome =
  | { readonly status: "succeeded"; readonly result: JobResult }
  | { readonly status: "failed"; readonly code: string }
  | { readonly status: "unknown" | "cancelled" | "expired" | "ended" };

export type JobOutcomeStatus = JobOutcome["status"];

/** Typed progress: a stage code and optional counts. No free text. */
export interface JobProgress {
  readonly stage: string;
  readonly completed?: number;
  readonly total?: number;
}

/** What a job callback receives. Nothing here can start another job. */
export interface JobContext {
  readonly job: string;
  readonly session: number;
  /**
   * Aborts on every terminal path, success included, so listeners release what the job
   * holds. Listeners must not throw.
   */
  readonly signal: AbortSignal;
  /** Absolute, on the runner clock. Never extended. */
  readonly deadlineAt: number;
  /** Report progress. Ignored after the job settled; invalid updates are counted and dropped. */
  progress(update: JobProgress): void;
  /**
   * Whether the job may still act: it is running, its engine ticket is valid and the clock is
   * before its deadline. Call it immediately before any step that cannot be undone (a
   * handoff, a charge, a delegation), after every await. A job found past its deadline settles
   * as `expired` at that moment, even if its timer has not fired yet.
   */
  isCurrent(): boolean;
  /**
   * A separate engine work ticket for one operation, for example to hand to
   * `ToolExecutor.propose`, which then owns it. Its signal also aborts when the job ends and
   * its deadline is no later than the job's. `undefined` when the job is not running, already
   * holds an open operation ticket, used its quota, or the engine refuses.
   */
  beginOperation(): WorkTicket | undefined;
}

export type JobWork = (context: JobContext) => Promise<WorkReport>;

/**
 * What runs and how its result is labelled. `label` is a short code shown in status, never
 * text from the conversation.
 */
export interface JobSpec {
  readonly label: string;
  readonly source: ResultSource;
  readonly work: JobWork;
}

/**
 * A job request from a trusted local caller. `key` suppresses duplicates within the session:
 * a request whose key matches a retained job (running or settled) returns that job and starts
 * nothing. Use the provider's call identity or a turn-scoped identifier; a deliberate repeat
 * needs a new key.
 */
export interface JobRequest extends JobSpec {
  readonly key: string;
  readonly timeoutMs: number;
}

export type JobRefusal =
  /** No session is attached. */
  | "not_attached"
  | "invalid"
  /** Active jobs or outstanding callbacks at their bound. */
  | "capacity"
  /** The engine opened no work ticket (session not started, ending, or its work bound reached). */
  | "no_work_ticket"
  /**
   * Called from a job callback or a sink delivery, anywhere in its asynchronous continuation
   * (after awaits, timers, callbacks it scheduled), on any runner. Jobs never start jobs.
   */
  | "reentrant"
  | "closed";

export type JobStart =
  | { readonly ok: true; readonly job: JobStatus; readonly deduplicated: boolean }
  | { readonly ok: false; readonly reason: JobRefusal };

/**
 * Delivery of the terminal outcome to the sink:
 * - `none`: not settled yet.
 * - `accepted`: the sink took it. This is not proof that anything was shown or spoken.
 * - `rejected`: the sink refused or threw; a result stays available once through `takeResult`
 *   until the session ends.
 * - `taken`: `takeResult` returned the result.
 * - `suppressed`: the session was no longer current, so nothing was delivered.
 */
export type DeliveryState = "none" | "accepted" | "rejected" | "taken" | "suppressed";

/** Safe to show and log: no result content, transcript or arguments. */
export interface JobStatus {
  readonly id: string;
  readonly session: number;
  readonly label: string;
  readonly source: ResultSource;
  readonly phase: "starting" | "running" | "settled";
  readonly outcome: JobOutcomeStatus | null;
  /** The failure code of a `failed` outcome. */
  readonly failure: string | null;
  readonly progress: JobProgress | null;
  readonly delivery: DeliveryState;
  readonly resultAvailable: boolean;
  readonly startedAt: number;
  readonly deadlineAt: number;
}

/**
 * Typed feedback for the conversation or CLI. Called on a microtask after the job changed,
 * never awaited; it must return quickly. Return `true` when the delivery was taken (for
 * example queued in a bounded feed), `false` when it was not. Deliveries never nest, and the
 * sink and everything it schedules cannot start a job on any runner.
 */
export interface JobSink {
  deliver(delivery: JobDelivery): boolean;
}

export type JobDelivery =
  | { readonly type: "progress"; readonly session: number; readonly job: string; readonly label: string; readonly progress: JobProgress }
  | { readonly type: "outcome"; readonly session: number; readonly job: string; readonly label: string; readonly outcome: JobOutcome };

/** Numeric counters only. */
export interface JobRunnerSnapshot {
  readonly session: number | null;
  readonly active: number;
  readonly retained: number;
  /** Unsettled job callbacks, abandoned ones included. */
  readonly callbacks: number;
  readonly refused: number;
  readonly deduplicated: number;
  /** Callback reports that arrived after their job had settled and were discarded. */
  readonly lateReports: number;
  readonly staleDeliveries: number;
  readonly rejectedDeliveries: number;
  readonly droppedProgress: number;
  readonly faults: number;
  readonly closed: boolean;
}

/** Opens an engine work ticket for the attached session, such as `SessionEngine.beginWork`. */
export type WorkSource = () => WorkTicket | undefined;

export interface JobRunnerOptions {
  readonly sink: JobSink;
  /** Must be the clock of the engine and the executor: deadlines are compared across them. */
  readonly clock?: MonotonicClock;
}

interface OperationTicket extends WorkTicket {
  release(): void;
}

interface Attachment {
  readonly session: number;
  readonly beginWork: WorkSource;
}

/**
 * One job. Callbacks reach it only through `link`, which is cleared at settlement, so a
 * callback that never settles keeps no reference to the record or its result.
 */
interface JobRecord {
  readonly id: string;
  readonly session: number;
  readonly key: string;
  readonly label: string;
  readonly source: ResultSource;
  readonly startedAt: number;
  readonly deadlineAt: number;
  readonly abort: AbortController;
  readonly link: { record: JobRecord | null };
  readonly onTicketAbort: () => void;
  work: JobWork | null;
  ticket: WorkTicket | null;
  timer: Timer | null;
  operation: OperationTicket | null;
  operationsIssued: number;
  phase: JobStatus["phase"];
  outcome: JobOutcomeStatus | null;
  failure: string | null;
  result: JobResult | null;
  progress: JobProgress | null;
  progressPending: boolean;
  progressDelivered: number;
  outcomePending: boolean;
  delivery: DeliveryState;
}

const JOB_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CODE = /^[a-z][a-z0-9_.-]{0,47}$/;
const FAILURE_CODE = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_NAME_LENGTH = 64;
const LOCAL: ResultSource = Object.freeze({ kind: "local" });
const THREW: unique symbol = Symbol("threw");

/**
 * Marks the asynchronous execution of job callbacks and sink deliveries. Node propagates the
 * store through awaits, promise reactions, timers and microtasks they schedule, so a start from
 * anywhere in that continuation is refused, while unrelated callers outside it are not. The
 * store is a constant: it holds no job, session or result. Shared by every runner, so neither a
 * job nor a delivery of one runner can start a job in another.
 */
const jobExecution = new AsyncLocalStorage<true>();

/**
 * Runs bounded, cancellable jobs for one engine session at a time, while the conversation
 * continues. Trusted local code starts jobs; nothing in a transcript, model output or module
 * starts, grants or extends one.
 *
 * State transitions (a job settles exactly once, then never changes):
 *
 * ```text
 * start ── admitted ──▶ starting ── next microtask ──▶ running
 * starting | running ── cancel(id) ──────────────────▶ cancelled
 * starting | running ── deadline ────────────────────▶ expired
 * starting | running ── endSession, newer attach, close,
 *                       engine ticket aborted early ──▶ ended
 * running ── callback report, job still current ─────▶ succeeded | failed | unknown
 * settled ── later callback report ─────────────────▶ discarded (counted)
 * ```
 *
 * Settlement, in order: mark settled and detach callbacks; cancel the timer; abort the job
 * signal (so tool work ends its executor job and grants); release the open operation ticket;
 * finish the engine ticket. On the next microtask the outcome is delivered once to the sink,
 * only if the job's session is still attached then. A job cancelled before its callback ran
 * never runs it.
 */
export class JobRunner {
  readonly #sink: JobSink;
  readonly #clock: MonotonicClock;
  /** Insertion order: the oldest settled record is evicted first. */
  readonly #jobs = new Map<string, JobRecord>();
  readonly #keys = new Map<string, JobRecord>();
  readonly #outbox: JobRecord[] = [];
  #attached: Attachment | undefined;
  /** Highest session ever attached; sessions only move forward. */
  #highest = Number.NEGATIVE_INFINITY;
  #callbacks = 0;
  #drainScheduled = false;
  #closed = false;
  #refused = 0;
  #deduplicated = 0;
  #lateReports = 0;
  #staleDeliveries = 0;
  #rejectedDeliveries = 0;
  #droppedProgress = 0;
  #faults = 0;

  constructor(options: JobRunnerOptions) {
    if (typeof options.sink.deliver !== "function") {
      throw new TypeError("JobRunner requires a sink");
    }
    this.#sink = options.sink;
    this.#clock = options.clock ?? systemClock;
  }

  /**
   * Serve `session`, whose provider confirmed it, opening tickets with `beginWork`. A newer
   * session first ends every job of the previous one. Refused for an older or repeated
   * session, or after `close`.
   */
  attach(session: number, beginWork: WorkSource): boolean {
    if (this.#closed || !Number.isSafeInteger(session) || session <= this.#highest || typeof beginWork !== "function") {
      return false;
    }
    if (this.#attached !== undefined) {
      this.endSession(this.#attached.session);
    }
    this.#highest = session;
    this.#attached = { session, beginWork };
    return true;
  }

  /**
   * The session ended. Call it from the host's synchronous session-end hook, before
   * `executor.endSession(session)`. Detaches first, so no delivery reaches the ended session,
   * then ends its jobs and forgets their records and results. Returns how many jobs ended.
   */
  endSession(session: number): number {
    if (this.#attached?.session === session) {
      this.#attached = undefined;
    }
    let ended = 0;
    for (const record of [...this.#jobs.values()]) {
      if (record.session !== session) {
        continue;
      }
      if (this.#settle(record, { status: "ended" })) {
        ended++;
      }
      this.#forget(record);
    }
    return ended;
  }

  /** End the attached session's jobs and refuse everything afterwards. */
  close(): void {
    if (this.#attached !== undefined) {
      this.endSession(this.#attached.session);
    }
    this.#closed = true;
  }

  start(request: JobRequest): JobStart {
    const refusal = this.#admissible();
    if (refusal !== undefined) {
      return this.#refuse(refusal);
    }
    const spec = parseRequest(request);
    if (spec === null) {
      return this.#refuse("invalid");
    }
    const attached = this.#attached;
    if (attached === undefined) {
      return this.#refuse("not_attached");
    }
    const existing = this.#keys.get(spec.key);
    if (existing !== undefined) {
      this.#deduplicated++;
      return { ok: true, job: statusOf(existing), deduplicated: true };
    }
    if (this.#activeCount() >= JOB_LIMITS.maxActive || this.#callbacks >= JOB_LIMITS.maxCallbacks || !this.#makeRoom()) {
      return this.#refuse("capacity");
    }
    let ticket: WorkTicket | undefined;
    try {
      ticket = attached.beginWork();
    } catch {
      this.#faults++;
      ticket = undefined;
    }
    if (ticket === undefined) {
      return this.#refuse("no_work_ticket");
    }
    if (this.#attached !== attached || ticket.signal.aborted) {
      releaseTicket(ticket);
      return this.#refuse("no_work_ticket");
    }

    const now = this.#clock.now();
    const deadlineAt = Math.min(now + spec.timeoutMs, ticket.deadlineAt);
    const link: JobRecord["link"] = { record: null };
    const record: JobRecord = {
      id: randomUUID(),
      session: attached.session,
      key: spec.key,
      label: spec.label,
      source: spec.source,
      startedAt: now,
      deadlineAt,
      abort: new AbortController(),
      link,
      onTicketAbort: () => {
        const current = link.record;
        if (current !== null) {
          // The ticket aborts at its own deadline or when the engine ends the session.
          this.#settle(current, { status: this.#clock.now() >= current.deadlineAt ? "expired" : "ended" });
        }
      },
      work: spec.work,
      ticket,
      timer: null,
      operation: null,
      operationsIssued: 0,
      phase: "starting",
      outcome: null,
      failure: null,
      result: null,
      progress: null,
      progressPending: false,
      progressDelivered: 0,
      outcomePending: false,
      delivery: "none",
    };
    link.record = record;
    this.#jobs.set(record.id, record);
    this.#keys.set(record.key, record);
    ticket.signal.addEventListener("abort", record.onTicketAbort, { once: true });
    record.timer = this.#clock.setTimer(deadlineAt - now, () => {
      const current = link.record;
      if (current !== null) {
        this.#settle(current, { status: "expired" });
      }
    });
    this.#callbacks++;
    // The callback runs after `start` returns, never on the caller's stack.
    queueMicrotask(() => {
      this.#invoke(record);
    });
    return { ok: true, job: statusOf(record), deduplicated: false };
  }

  /** Cancel a job that has not settled. Returns `false` when there is nothing to cancel. */
  cancel(id: string): boolean {
    const record = this.#jobs.get(id);
    return record !== undefined && this.#settle(record, { status: "cancelled" });
  }

  status(id: string): JobStatus | undefined {
    const record = this.#jobs.get(id);
    return record === undefined ? undefined : statusOf(record);
  }

  /** Retained jobs of the attached session, oldest first. */
  list(): readonly JobStatus[] {
    return [...this.#jobs.values()].map(statusOf);
  }

  /** The result of a succeeded job whose delivery the sink rejected, once. */
  takeResult(id: string): JobResult | undefined {
    const record = this.#jobs.get(id);
    if (record?.delivery !== "rejected" || record.result === null) {
      return undefined;
    }
    const { result } = record;
    record.result = null;
    record.delivery = "taken";
    return result;
  }

  snapshot(): JobRunnerSnapshot {
    return Object.freeze({
      session: this.#attached?.session ?? null,
      active: this.#activeCount(),
      retained: this.#jobs.size,
      callbacks: this.#callbacks,
      refused: this.#refused,
      deduplicated: this.#deduplicated,
      lateReports: this.#lateReports,
      staleDeliveries: this.#staleDeliveries,
      rejectedDeliveries: this.#rejectedDeliveries,
      droppedProgress: this.#droppedProgress,
      faults: this.#faults,
      closed: this.#closed,
    });
  }

  #admissible(): JobRefusal | undefined {
    if (this.#closed) {
      return "closed";
    }
    if (jobExecution.getStore() !== undefined) {
      return "reentrant";
    }
    return undefined;
  }

  #refuse(reason: JobRefusal): JobStart {
    this.#refused++;
    return { ok: false, reason };
  }

  #invoke(record: JobRecord): void {
    const work = record.work;
    record.work = null;
    if (record.phase !== "starting" || work === null) {
      this.#callbacks--;
      return;
    }
    // The microtask may run long after `start` (a busy event loop) and before the deadline
    // timer: the job must still be current when its callback would begin.
    const lapsed = this.#lapse(record);
    if (lapsed !== null) {
      this.#callbacks--;
      this.#settle(record, lapsed);
      return;
    }
    record.phase = "running";
    const { link } = record;
    const context = this.#context(record);
    const running = jobExecution.run(true, (): Promise<unknown> => {
      try {
        return Promise.resolve(work(context));
      } catch {
        return Promise.resolve(THREW);
      }
    });
    running.then(
      (report: unknown) => {
        this.#callbacks--;
        this.#onReport(link, report);
      },
      () => {
        this.#callbacks--;
        this.#onReport(link, THREW);
      },
    );
  }

  #context(record: JobRecord): JobContext {
    const { link } = record;
    return Object.freeze({
      job: record.id,
      session: record.session,
      signal: record.abort.signal,
      deadlineAt: record.deadlineAt,
      progress: (update: JobProgress) => {
        const current = link.record;
        if (current !== null) {
          this.#progress(current, update);
        }
      },
      beginOperation: () => {
        const current = link.record;
        return current === null ? undefined : this.#beginOperation(current);
      },
      isCurrent: () => {
        const current = link.record;
        return current !== null && this.#confirmCurrent(current);
      },
    });
  }

  /**
   * Why a job that has not settled can no longer act, or `null` while it can: its engine ticket
   * is gone or aborted (`expired` past the deadline, otherwise the session `ended`), or the clock
   * reached its deadline. The one currency rule for invocation, operations, handoffs and reports.
   */
  #lapse(record: JobRecord): JobOutcome | null {
    const expired = this.#clock.now() >= record.deadlineAt;
    if (expired) {
      return { status: "expired" };
    }
    if (record.ticket === null || record.ticket.signal.aborted || record.abort.signal.aborted) {
      return { status: "ended" };
    }
    return null;
  }

  /** True while `record` runs and is current; settles it when it has lapsed. */
  #confirmCurrent(record: JobRecord): boolean {
    if (record.phase !== "running") {
      return false;
    }
    const lapsed = this.#lapse(record);
    if (lapsed !== null) {
      this.#settle(record, lapsed);
      return false;
    }
    return true;
  }

  #onReport(link: JobRecord["link"], report: unknown): void {
    const record = link.record;
    if (record?.phase !== "running") {
      this.#lateReports++;
      return;
    }
    // Work aborted at the deadline (for example by the executor, whose grant ends then) can
    // report before the job's own timer fires. The deadline decides.
    const lapsed = this.#lapse(record);
    if (lapsed !== null) {
      this.#settle(record, lapsed);
      return;
    }
    const outcome = report === THREW ? failed("threw") : outcomeOf(report, record.source);
    // Finishing the engine ticket says whether the work is still current.
    const ticket = record.ticket;
    record.ticket = null;
    let current = false;
    if (ticket !== null) {
      ticket.signal.removeEventListener("abort", record.onTicketAbort);
      current = !ticket.signal.aborted && ticket.finish();
    }
    this.#settle(record, current ? outcome : { status: "ended" });
  }

  #progress(record: JobRecord, update: unknown): void {
    if (record.phase !== "running") {
      return;
    }
    const progress = parseProgress(update);
    if (progress === null) {
      this.#droppedProgress++;
      return;
    }
    record.progress = progress;
    record.progressPending = true;
    this.#queue(record);
    this.#drain();
  }

  #beginOperation(record: JobRecord): WorkTicket | undefined {
    const attached = this.#attached;
    if (
      !this.#confirmCurrent(record) ||
      record.operation !== null ||
      record.operationsIssued >= JOB_LIMITS.maxOperationsPerJob ||
      attached?.session !== record.session
    ) {
      return undefined;
    }
    let inner: WorkTicket | undefined;
    try {
      inner = attached.beginWork();
    } catch {
      this.#faults++;
      return undefined;
    }
    if (inner === undefined) {
      return undefined;
    }
    // The work source is an injected callback that may have ended the job meanwhile.
    if (phaseOf(record) !== "running" || operationOf(record) !== null) {
      releaseTicket(inner);
      return undefined;
    }
    record.operationsIssued++;
    const ticket = operationTicket(inner, record, () => {
      if (record.operation === ticket) {
        record.operation = null;
      }
    });
    record.operation = ticket;
    return ticket;
  }

  /** Record the one terminal outcome and release everything the job holds. */
  #settle(record: JobRecord, outcome: JobOutcome): boolean {
    if (record.phase === "settled") {
      return false;
    }
    record.phase = "settled";
    record.link.record = null;
    record.work = null;
    record.outcome = outcome.status;
    record.failure = outcome.status === "failed" ? outcome.code : null;
    record.result = outcome.status === "succeeded" ? outcome.result : null;
    record.timer?.cancel();
    record.timer = null;
    record.abort.abort();
    record.operation?.release();
    record.operation = null;
    const ticket = record.ticket;
    record.ticket = null;
    if (ticket !== null) {
      ticket.signal.removeEventListener("abort", record.onTicketAbort);
      releaseTicket(ticket);
    }
    record.progressPending = false;
    record.outcomePending = true;
    this.#queue(record);
    this.#drain();
    return true;
  }

  #queue(record: JobRecord): void {
    if (!this.#outbox.includes(record)) {
      this.#outbox.push(record);
    }
  }

  /**
   * Deliver pending feedback on the next microtask, never on the stack of the engine,
   * executor or caller that settled the job. The engine aborts work tickets while it
   * invalidates a session and runs the session-end hook in the same synchronous step, so by
   * the time this runs an ended session is already detached and its deliveries are suppressed.
   */
  #drain(): void {
    if (this.#drainScheduled) {
      return;
    }
    this.#drainScheduled = true;
    queueMicrotask(() => {
      this.#drainScheduled = false;
      this.#drainNow();
    });
  }

  /** Deliver in order. A delivery queued from inside the sink is picked up by the same loop. */
  #drainNow(): void {
    for (let record = this.#outbox.shift(); record !== undefined; record = this.#outbox.shift()) {
      this.#deliverPending(record);
    }
  }

  #deliverPending(record: JobRecord): void {
    const current = this.#attached?.session === record.session && this.#jobs.get(record.id) === record;
    if (record.outcomePending) {
      record.outcomePending = false;
      if (!current) {
        record.delivery = "suppressed";
        record.result = null;
        this.#staleDeliveries++;
        return;
      }
      const accepted = this.#deliver({
        type: "outcome",
        session: record.session,
        job: record.id,
        label: record.label,
        outcome: outcomeView(record),
      });
      // A reentrant endSession may have forgotten the record meanwhile; it stays suppressed.
      if (this.#jobs.get(record.id) !== record) {
        return;
      }
      if (accepted) {
        record.delivery = "accepted";
        record.result = null;
      } else {
        record.delivery = "rejected";
        this.#rejectedDeliveries++;
      }
      return;
    }
    if (!record.progressPending || record.progress === null) {
      return;
    }
    record.progressPending = false;
    if (!current || record.phase !== "running") {
      this.#staleDeliveries++;
      return;
    }
    if (record.progressDelivered >= JOB_LIMITS.maxProgressDeliveries) {
      this.#droppedProgress++;
      return;
    }
    record.progressDelivered++;
    this.#deliver({ type: "progress", session: record.session, job: record.id, label: record.label, progress: record.progress });
  }

  #deliver(delivery: JobDelivery): boolean {
    try {
      const accepted: unknown = jobExecution.run(true, () => this.#sink.deliver(Object.freeze(delivery)));
      return accepted === true;
    } catch {
      this.#faults++;
      return false;
    }
  }

  #activeCount(): number {
    let active = 0;
    for (const record of this.#jobs.values()) {
      if (record.phase !== "settled") {
        active++;
      }
    }
    return active;
  }

  /** Evict the oldest settled records whose outcome was already handled. */
  #makeRoom(): boolean {
    for (const record of [...this.#jobs.values()]) {
      if (this.#jobs.size < JOB_LIMITS.maxRetained) {
        break;
      }
      if (record.phase === "settled" && !record.outcomePending) {
        this.#forget(record);
      }
    }
    return this.#jobs.size < JOB_LIMITS.maxRetained;
  }

  #forget(record: JobRecord): void {
    if (this.#jobs.get(record.id) === record) {
      this.#jobs.delete(record.id);
    }
    if (this.#keys.get(record.key) === record) {
      this.#keys.delete(record.key);
    }
    record.result = null;
  }
}

/** Read after a callback, where the job may have changed. */
function phaseOf(record: JobRecord): JobStatus["phase"] {
  return record.phase;
}

function operationOf(record: JobRecord): OperationTicket | null {
  return record.operation;
}

/** Finish a ticket that is still open; an aborted one is already gone from the engine. */
function releaseTicket(ticket: WorkTicket): void {
  if (!ticket.signal.aborted) {
    ticket.finish();
  }
}

/**
 * A ticket for one operation of `record`. It aborts with the job, its deadline is no later
 * than the job's, and the engine ticket is finished exactly once, by whichever of the owner
 * (`finish`) and the job's end (`release`) comes first.
 */
function operationTicket(inner: WorkTicket, record: JobRecord, onClosed: () => void): OperationTicket {
  let open = true;
  const close = (): boolean => {
    if (!open) {
      return false;
    }
    open = false;
    onClosed();
    return true;
  };
  return Object.freeze({
    signal: AbortSignal.any([inner.signal, record.abort.signal]),
    deadlineAt: Math.min(inner.deadlineAt, record.deadlineAt),
    finish: () => {
      if (!close()) {
        return false;
      }
      if (record.abort.signal.aborted) {
        // The job ended first: free the engine slot, but the operation is no longer current.
        releaseTicket(inner);
        return false;
      }
      return !inner.signal.aborted && inner.finish();
    },
    release: () => {
      if (close()) {
        releaseTicket(inner);
      }
    },
  });
}

interface ParsedRequest {
  readonly key: string;
  readonly label: string;
  readonly source: ResultSource;
  readonly timeoutMs: number;
  readonly work: JobWork;
}

function parseRequest(request: unknown): ParsedRequest | null {
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const { key, label, source, timeoutMs, work } = request as Partial<Record<keyof JobRequest, unknown>>;
  const frozen = freezeSource(source);
  if (
    typeof key !== "string" ||
    !JOB_KEY.test(key) ||
    typeof label !== "string" ||
    !CODE.test(label) ||
    frozen === null ||
    !Number.isSafeInteger(timeoutMs) ||
    (timeoutMs as number) < 1 ||
    (timeoutMs as number) > JOB_LIMITS.maxTimeoutMs ||
    typeof work !== "function"
  ) {
    return null;
  }
  return { key, label, source: frozen, timeoutMs: timeoutMs as number, work: work as JobWork };
}

/** A frozen copy of a valid source. A model source must name a reasoning destination. */
function freezeSource(source: unknown): ResultSource | null {
  if (typeof source !== "object" || source === null) {
    return null;
  }
  const { kind, tool, destination } = source as { kind?: unknown; tool?: unknown; destination?: unknown };
  switch (kind) {
    case "local":
      return LOCAL;
    case "tool": {
      if (typeof tool !== "object" || tool === null) {
        return null;
      }
      const { module, server, tool: name } = tool as Partial<Record<keyof ToolReference, unknown>>;
      if (!isName(module) || !isName(server) || !isName(name)) {
        return null;
      }
      return Object.freeze({ kind: "tool", tool: Object.freeze({ module, server, tool: name }) });
    }
    case "model": {
      const frozen = freezeDestination(destination);
      return frozen?.role === "reasoning" ? Object.freeze({ kind: "model", destination: frozen }) : null;
    }
    default:
      return null;
  }
}

/** A bounded display name. The executor remains the authority on tool identity. */
function isName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_NAME_LENGTH && !hasControlCharacters(value);
}

function parseProgress(update: unknown): JobProgress | null {
  if (typeof update !== "object" || update === null) {
    return null;
  }
  const { stage, completed, total } = update as Partial<Record<keyof JobProgress, unknown>>;
  if (typeof stage !== "string" || !CODE.test(stage) || !isCount(completed) || !isCount(total)) {
    return null;
  }
  if (completed !== undefined && total !== undefined && completed > total) {
    return null;
  }
  return Object.freeze({
    stage,
    ...(completed === undefined ? {} : { completed }),
    ...(total === undefined ? {} : { total }),
  });
}

function isCount(value: unknown): value is number | undefined {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
}

function failed(code: string): JobOutcome {
  return { status: "failed", code: FAILURE_CODE.test(code) ? code : "failed" };
}

/** Validate a callback report. The label comes from the job's source, never from the report. */
function outcomeOf(report: unknown, source: ResultSource): JobOutcome {
  if (typeof report !== "object" || report === null) {
    return failed("malformed_report");
  }
  const { status, code, content } = report as { status?: unknown; code?: unknown; content?: unknown };
  switch (status) {
    case "succeeded": {
      const bounded = boundedContent(content);
      if (bounded === null) {
        return failed("malformed_result");
      }
      return {
        status: "succeeded",
        result: Object.freeze({ source, untrusted: source.kind !== "local", content: bounded }),
      };
    }
    case "failed":
      return failed(typeof code === "string" ? code : "failed");
    case "unknown":
      return { status: "unknown" };
    default:
      return failed("malformed_report");
  }
}

/**
 * Bounded, frozen content. Text may contain line breaks and tabs but no other control or
 * bidirectional override characters. Data is copied through JSON.
 */
function boundedContent(content: unknown): JobContent | null {
  if (typeof content !== "object" || content === null) {
    return null;
  }
  const { type, text, value, reason } = content as { type?: unknown; text?: unknown; value?: unknown; reason?: unknown };
  switch (type) {
    case "text":
      if (typeof text !== "string" || hasControlCharacters(text.replace(/[\n\t]/g, " "))) {
        return null;
      }
      return utf8ByteLength(text) > JOB_LIMITS.maxTextBytes ? omitted("too_large") : Object.freeze({ type, text });
    case "data": {
      let json: unknown;
      try {
        json = JSON.stringify(value);
      } catch {
        return omitted("not_json");
      }
      if (typeof json !== "string") {
        return omitted("not_json");
      }
      if (utf8ByteLength(json) > JOB_LIMITS.maxDataBytes) {
        return omitted("too_large");
      }
      return Object.freeze({ type, value: deepFreeze(JSON.parse(json)) });
    }
    case "omitted":
      return reason === "too_large" || reason === "not_json" ? omitted(reason) : null;
    default:
      return null;
  }
}

function omitted(reason: "too_large" | "not_json"): JobContent {
  return Object.freeze({ type: "omitted", reason });
}

function deepFreeze(value: unknown): unknown {
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) {
      deepFreeze(item);
    }
    Object.freeze(value);
  }
  return value;
}

function outcomeView(record: JobRecord): JobOutcome {
  switch (record.outcome) {
    case "succeeded":
      // Only reached before the result is dropped, which happens after delivery.
      return record.result === null ? { status: "ended" } : { status: "succeeded", result: record.result };
    case "failed":
      return { status: "failed", code: record.failure ?? "failed" };
    case "unknown":
    case "cancelled":
    case "expired":
    case "ended":
      return { status: record.outcome };
    case null:
      return { status: "ended" };
  }
}

function statusOf(record: JobRecord): JobStatus {
  return Object.freeze({
    id: record.id,
    session: record.session,
    label: record.label,
    source: record.source,
    phase: record.phase,
    outcome: record.outcome,
    failure: record.failure,
    progress: record.progress,
    delivery: record.delivery,
    resultAvailable: record.delivery === "rejected" && record.result !== null,
    startedAt: record.startedAt,
    deadlineAt: record.deadlineAt,
  });
}
