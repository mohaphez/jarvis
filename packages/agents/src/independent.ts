import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { type MonotonicClock, systemClock, type Timer } from "@jarvis/core";
import { claimIndependentWriter, type IndependentWriterLease, type ProfileOwnership } from "@jarvis/security";

import { type Checkpoint, IndependentJobError, loadCheckpoint, saveCheckpoint } from "./checkpoints.js";
import {
  CODE, digest, freezeIntent, freezeReport, INDEPENDENT_JOB_LIMITS, integer,
  type IndependentApproval, type IndependentIntent, type IndependentLocalAdapter,
  type IndependentRecord, type IndependentRequest, type IndependentState,
} from "./independent-job.js";

const callbackScope = new AsyncLocalStorage<boolean>();

export interface IndependentRunnerOptions {
  readonly ownership: ProfileOwnership;
  readonly profilePath: string;
  readonly adapter: IndependentLocalAdapter;
  readonly approval: IndependentApproval;
  readonly clock?: MonotonicClock;
  readonly wallNow?: () => number;
}

export interface IndependentStatus {
  readonly job: string;
  readonly requestId: string;
  readonly state: IndependentState | "approving" | "denied";
}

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
  state: IndependentStatus["state"];
  dispatched: boolean;
  callbackPending: boolean;
  pending: TerminalTransition | null;
  timer: Timer | null;
}

type TerminalTransition = Pick<IndependentRecord, "unresolved" | "text" | "pendingResult" | "failure"> & {
  readonly state: Exclude<IndependentState, "claimed">;
};

/**
 * One separately approved local operation, independent of voice. No delivery, tool access,
 * session grants or recovery authority. Every durable mutation passes through one writer.
 */
export class IndependentJobRunner {
  readonly #options: IndependentRunnerOptions;
  readonly #adapter: IndependentLocalAdapter;
  readonly #lease: IndependentWriterLease;
  readonly #clock: MonotonicClock;
  readonly #wallNow: () => number;
  readonly #origin: number;
  readonly #wallOrigin: number;
  readonly #live = new Map<string, LiveJob>();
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
  #retentionTimer: Timer | null = null;
  #closing: Promise<void> | null = null;
  #maintenance: Promise<void> | null = null;
  #maintenanceRequested = false;

  private constructor(options: IndependentRunnerOptions, adapter: IndependentLocalAdapter, lease: IndependentWriterLease, checkpoint: Checkpoint) {
    this.#options = options;
    this.#adapter = adapter;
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
    options = Object.freeze({ ...options, approval: Object.freeze({
      approve: options.approval.approve.bind(options.approval), isAllowed: options.approval.isAllowed.bind(options.approval),
    }) });
    // This is a trusted host seam, not an adapter registry selected by a request.
    const source = options.adapter;
    const inputFields: unknown = source.inputFields;
    if (typeof source.id !== "string" || !CODE.test(source.id) || typeof source.version !== "string" || !CODE.test(source.version) ||
      !validInputFields(inputFields) ||
      typeof source.run !== "function" || typeof options.approval.approve !== "function" || typeof options.approval.isAllowed !== "function") {
      throw new IndependentJobError("invalid");
    }
    const adapter: IndependentLocalAdapter = Object.freeze({
      id: source.id, version: source.version, inputFields: Object.freeze([...inputFields]), run: source.run.bind(source),
    });
    const lease = claimIndependentWriter(options.ownership, options.profilePath);
    if (lease === null) throw new IndependentJobError("ownership");
    let initializing: IndependentJobRunner | null = null;
    try {
      const now = (options.wallNow ?? Date.now)();
      if (!integer(now, 0, Number.MAX_SAFE_INTEGER - INDEPENDENT_JOB_LIMITS.maxMetadataMs)) throw new IndependentJobError("invalid");
      const checkpoint = await loadCheckpoint(options.profilePath, digest(options.profilePath), now);
      if (now < checkpoint.highWaterMs) throw new IndependentJobError("invalid");
      if (lease.signal.aborted) throw new IndependentJobError("ownership");
      const runner = new IndependentJobRunner(options, adapter, lease, checkpoint);
      initializing = runner;
      lease.signal.addEventListener("abort", runner.#onOwnershipLost, { once: true });
      if (!runner.#usable()) throw new IndependentJobError("ownership");
      // Recovery never invokes approval or work. Claimed operations become unknown once.
      await runner.#write(async () => {
        const records = checkpoint.records.map((record): IndependentRecord => record.state === "claimed"
          ? Object.freeze({ ...record, state: "unknown", version: 2, unresolved: true }) : record);
        if (records.some((record, index) => record !== checkpoint.records[index])) await runner.#commit(records);
        await runner.#prune();
      });
      runner.#scheduleRetention();
      if (!runner.#usable()) throw new IndependentJobError("ownership");
      return runner;
    } catch (error) {
      await initializing?.stop("shutdown").catch(() => undefined);
      lease.release();
      throw error;
    }
  }

  /** Reserves identity before any prompt. Returns without waiting for approval or work. */
  start(request: IndependentRequest): IndependentStart {
    if (callbackScope.getStore() === true || this.#parsing) return { ok: false, reason: "reentrant" };
    if (!this.#usable()) return { ok: false, reason: "closed" };
    let intent: IndependentIntent | null;
    this.#parsing = true;
    try { intent = freezeIntent(request, this.#checkpoint.profile, this.#adapter, this.#now()); }
    finally { this.#parsing = false; }
    if (intent === null) return { ok: false, reason: "invalid" };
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
    if (this.#checkpoint.sealed || this.#checkpoint.records.some((record) => record.unresolved && record.adapter === this.#adapter.id)) {
      return { ok: false, reason: "reconcile_required" };
    }
    if ([...this.#live.values()].some((job) => job.operationId === intent.operationId) ||
      this.#checkpoint.records.some((record) => record.operationId === intent.operationId)) return { ok: false, reason: "conflict" };
    if (this.#live.size + this.#checkpoint.records.filter((record) => !this.#live.has(record.requestId)).length >= INDEPENDENT_JOB_LIMITS.maxRecords ||
      [...this.#live.values()].filter((job) => !job.abort.signal.aborted).length >= INDEPENDENT_JOB_LIMITS.maxActive ||
      this.#callbacks >= INDEPENDENT_JOB_LIMITS.maxCallbacks) return { ok: false, reason: "capacity" };
    const live: LiveJob = {
      job: randomUUID(), requestId: intent.requestId, operationId: intent.operationId, fingerprint,
      abort: new AbortController(), state: "approving", dispatched: false, timer: null, pending: null, callbackPending: true,
      deadlineAt: Math.min(intent.expiresAt, now + intent.limits.timeoutMs), forgetAt: now + intent.retention.metadataMs,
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
      void this.#drive(live, intent).finally(() => {
        live.callbackPending = false;
        this.#callbacks--;
        this.#scheduleRetention();
      }).catch(() => undefined);
    });
    return { ok: true, job: status(live), deduplicated: false };
  }

  /** Content-bearing local inspection requires the same current trusted policy as start. */
  async inspect(): Promise<readonly IndependentRecord[]> {
    const generation = this.#generation;
    if (!this.#allowed() || generation !== this.#generation) throw new IndependentJobError("closed");
    return this.#write(async () => {
      await this.#prune();
      if (!this.#allowed() || generation !== this.#generation) throw new IndependentJobError("closed");
      const now = this.#now();
      if (!this.#usable() || generation !== this.#generation) throw new IndependentJobError("closed");
      return Object.freeze(this.#checkpoint.records.flatMap((record) => retainedRecord(record, now) ?? []));
    });
  }

  /** Delete retained content and pending delivery, preserving bounded replay protection. */
  async delete(job: string): Promise<boolean> {
    if (!this.#usable()) throw new IndependentJobError("closed");
    this.#generation++;
    const live = [...this.#live.values()].find((entry) => entry.job === job);
    if (live !== undefined && !live.abort.signal.aborted) await this.#end(live, "cancelled");
    if (!this.#usable()) throw new IndependentJobError("closed");
    return this.#write(async () => {
      const record = this.#checkpoint.records.find((entry) => entry.job === job);
      if (record === undefined) return false;
      return this.#commit(this.#checkpoint.records.map((entry) => entry === record ? Object.freeze({ ...entry, text: null, pendingResult: null }) : entry));
    });
  }

  async cancel(job: string): Promise<boolean> {
    const live = [...this.#live.values()].find((entry) => entry.job === job);
    return live !== undefined && this.#usable() ? this.#end(live, "cancelled") : false;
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
    this.#generation++;
    this.#retentionTimer?.cancel();
    this.#retentionTimer = null;
    for (const live of this.#live.values()) {
      if (live.abort.signal.aborted) continue;
      live.pending = terminal("cancelled", live.dispatched);
      live.state = "cancelled";
      live.timer?.cancel();
      live.timer = null;
      live.abort.abort();
    }
    // Close shares the one reserved maintenance slot, then drains already admitted readers.
    const maintenance = this.#requestMaintenance();
    this.#closing = Promise.all([maintenance, this.#tail]).then(() => undefined).finally(() => {
      this.#lease.signal.removeEventListener("abort", this.#onOwnershipLost);
      this.#lease.release();
    });
    return this.#closing;
  }

  async #drive(live: LiveJob, intent: IndependentIntent): Promise<void> {
    try {
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      const approved: unknown = await callbackScope.run(true, async () => this.#options.approval.approve(intent, live.abort.signal));
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      if (approved !== true) { live.state = "denied"; live.timer?.cancel(); live.abort.abort(); return; }
      await this.#write(async () => {
        await this.#prune();
        const now = this.#now();
        if (!this.#authorized(live)) return;
        if (this.#checkpoint.sealed || this.#checkpoint.records.some((record) => record.unresolved && record.adapter === this.#adapter.id)) {
          live.state = "denied"; live.timer?.cancel(); live.abort.abort(); return;
        }
        const record: IndependentRecord = Object.freeze({
          job: live.job, requestId: intent.requestId, operationId: intent.operationId, fingerprint: live.fingerprint,
          adapter: intent.adapter.id, adapterVersion: intent.adapter.version, label: intent.label,
          version: 1, state: "claimed", unresolved: true, createdAt: now, deadlineAt: live.deadlineAt,
          contentUntil: now + intent.retention.contentMs, metadataUntil: now + intent.retention.metadataMs,
          resultBytes: intent.limits.resultBytes, pendingResult: null, text: null, failure: null,
        });
        await this.#commit([...this.#checkpoint.records, record]);
      });
      // Durable claim is complete; no awaited work or policy callback between final check and dispatch.
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      const claim = this.#checkpoint.records.find((record) => record.job === live.job);
      if (claim?.state !== "claimed" || claim.version !== 1) return;
      live.dispatched = true;
      live.state = "claimed";
      const report = await callbackScope.run(true, async () => this.#adapter.run(Object.freeze({
        inputs: intent.inputs, signal: live.abort.signal, operationId: intent.operationId, resultBytes: intent.limits.resultBytes,
      })));
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      const outcome = callbackScope.run(true, () => freezeReport(report, intent.limits.resultBytes));
      if (!this.#authorized(live)) { await this.#end(live, "cancelled"); return; }
      live.pending = Object.freeze({ state: outcome.status, unresolved: outcome.status === "unknown",
        text: outcome.status === "succeeded" ? outcome.text : null,
        pendingResult: outcome.status === "succeeded" ? randomUUID() : null,
        failure: outcome.status === "failed" ? outcome.code : null });
      await this.#requestMaintenance();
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
    if (live.abort.signal.aborted || this.#live.get(live.requestId) !== live) return false;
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
    try { return (this.#options.approval.isAllowed() as unknown) === true && this.#usable(); }
    catch { return false; }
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
    if (!live.abort.signal.aborted && !this.#authorized(live)) this.#invalidate(live, "cancelled");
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
      if (!await this.#commit(this.#checkpoint.records.map((record) => record === current ? next : record))) {
        live.pending ??= pending;
        this.#maintenanceRequested = true;
        return;
      }
    }
    if (transitionOf(live) === null) {
      live.state = pending.state;
      live.timer?.cancel(); live.timer = null; live.abort.abort();
    }
  }

  async #commit(records: readonly IndependentRecord[], sealed = this.#checkpoint.sealed): Promise<boolean> {
    const generation = this.#generation;
    const now = this.#now();
    if (this.#poisoned || this.#lease.signal.aborted) throw new IndependentJobError("storage");
    if (generation !== this.#generation) return false;
    const next: Checkpoint = Object.freeze({ ...this.#checkpoint, records: Object.freeze([...records]), highWaterMs: now, sealed });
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

function validInputFields(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= INDEPENDENT_JOB_LIMITS.maxFields &&
    value.every((field: unknown) => typeof field === "string" && CODE.test(field)) && new Set(value).size === value.length;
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
    ? Object.freeze({ ...record, text: null, pendingResult: null }) : record;
}
