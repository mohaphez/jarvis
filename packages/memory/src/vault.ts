import { randomBytes } from "node:crypto";

import { calendarDay, type CalendarDayRequest, isCalendarDayRequest, isTimeZone, resolveCalendarDay } from "@jarvis/configuration";
import { isMemoryId, memoryDirectoryPath } from "@jarvis/configuration/files";
import { claimMemoryWriter, type ProfileOwnership, type WriterLease } from "@jarvis/security";

import { countRecords, dropRecord, loadStored, loadVault, storeRecord, storedDigest, type VaultFileError } from "./files.js";
import { rankByTopic, topicTerms } from "./search.js";
import {
  freezeProvenance, MEMORY_LIMITS, type MemoryContribution, type MemoryProvenance, type MemoryRecord, summaryText,
} from "./summary.js";

/**
 * The trusted caller's view of one source session or owner action. Memory reads and writes need a
 * non-private scope at every step, including after each wait and right before publishing.
 */
export interface MemoryScope {
  /** Aborts when the session ends, turns private, withdraws memory or the caller stops trusting it. */
  readonly signal: AbortSignal;
  /** Fresh synchronous sample. Anything but literal `false` is treated as private. */
  isPrivate(): boolean;
}

/** Exactly what the owner approves. Frozen before the review starts. */
export interface MemoryReview {
  readonly action: "save" | "correct" | "forget";
  readonly id: string;
  /** Proposed text for save and correct; current text for forget, `null` when the file is not a valid record. */
  readonly text: string | null;
  /** Current text that a correction replaces. */
  readonly previousText: string | null;
  readonly provenance: MemoryProvenance | null;
  /** Wall-clock time after which the approval no longer counts. */
  readonly expiresAt: number;
}

export interface MemoryReviewer {
  /**
   * Show the frozen view to the owner locally and resolve literal `true` only for an explicit
   * approval. `signal` aborts when the proposal expires or is invalidated: withdraw the prompt.
   */
  review(view: MemoryReview, signal: AbortSignal): Promise<boolean>;
}

export interface MemoryProposal {
  readonly provenance: MemoryProvenance;
  /** A short summary the caller proposes. Never a transcript or tool result captured automatically. */
  readonly text: string;
}

export interface MemoryQuery {
  /** Words to find, in any mix of languages. Treated as data, never as search syntax. */
  readonly topic?: string;
  /** Source day: `today`, `yesterday` or `YYYY-MM-DD`. Requires `timeZone`. */
  readonly day?: CalendarDayRequest;
  /** IANA zone for `day`; required with it. */
  readonly timeZone?: string;
  /** 1 to {@link MEMORY_LIMITS.maxResults}; default {@link MEMORY_LIMITS.defaultResults}. */
  readonly limit?: number;
}

export type MemoryFailure =
  | "invalid" | "private" | "withdrawn" | "closed" | "busy" | "declined" | "expired"
  | "conflict" | "not_found" | "full" | "unreadable" | "storage" | "unavailable";

export interface MemoryRefusal {
  readonly ok: false;
  readonly reason: MemoryFailure;
  /** File-level code for `unreadable` and `storage`; never file text. */
  readonly error?: VaultFileError;
}

export type MemoryMutation =
  | { readonly ok: true; readonly action: MemoryReview["action"]; readonly id: string; readonly revision: number | null }
  | MemoryRefusal;

export type MemoryRecall =
  | {
      readonly ok: true;
      /** `list` without filters; otherwise `none`, one `match` or `ambiguous` (the owner selects by ID). */
      readonly status: "list" | "none" | "match" | "ambiguous";
      readonly hits: readonly MemoryRecord[];
      /** More records matched than `limit`. */
      readonly more: boolean;
      /** Files that exist but supplied nothing because they are unreadable or invalid. */
      readonly unreadable: number;
    }
  | MemoryRefusal;

export type MemoryInspection = { readonly ok: true; readonly record: MemoryRecord } | MemoryRefusal;

export interface MemoryVaultOptions {
  readonly ownership: ProfileOwnership;
  /** The owner's normalized profile path, spelled exactly as when ownership was acquired. */
  readonly profilePath: string;
  /** The owner's explicit opt-in from a trusted local setting. Memory stays off unless literally `true`. */
  readonly optedIn: boolean;
  /** Review window in milliseconds, 10 to {@link MEMORY_LIMITS.reviewMs}. */
  readonly reviewMs?: number;
  readonly wallNow?: () => number;
}

export type MemoryErrorCode = "disabled" | "invalid" | "ownership" | "storage";

export class MemoryError extends Error {
  readonly code: MemoryErrorCode;
  constructor(code: MemoryErrorCode) {
    super(`memory ${code}`);
    this.name = "MemoryError";
    this.code = code;
  }
}

interface FrozenQuery {
  readonly terms: readonly string[] | null;
  readonly day: CalendarDayRequest | null;
  readonly timeZone: string | null;
  readonly limit: number;
}

type PublishResult = { readonly ok: true } | { readonly ok: false; readonly error: VaultFileError };

/** One reviewed change: what the owner sees, the digest it must still match, and its single write. */
interface MutationPlan {
  readonly view: Omit<MemoryReview, "expiresAt">;
  /** Digest of the file the review was based on; `null` when it must still be absent. */
  readonly expected: string | null;
  readonly revision: number | null;
  /** Extra check inside the serialized section, before the digest comparison. */
  readonly precondition?: () => Promise<MemoryRefusal | null>;
  readonly publish: (now: number) => Promise<PublishResult>;
}

const QUERY_KEYS = new Set(["topic", "day", "timeZone", "limit"]);
const ABORTED = Symbol("aborted");

function refuse(reason: MemoryFailure, error?: VaultFileError): MemoryRefusal {
  return Object.freeze(error === undefined ? { ok: false, reason } : { ok: false, reason, error });
}

/**
 * Profile-local reviewed memory. One vault per owner, in its own writer slot beside the
 * independent job writer. Markdown files are canonical; every change is reviewed, then published
 * once inside one serialized section after a compare-and-set on the file's current digest.
 */
export class MemoryVault {
  readonly #profile: string;
  readonly #lease: WriterLease;
  readonly #reviewMs: number;
  readonly #wallNow: () => number;
  readonly #closer = new AbortController();
  readonly #onOwnershipLost: () => void;
  #tail: Promise<unknown> = Promise.resolve();
  #pending = 0;
  #closed = false;
  #poisoned = false;
  #closing: Promise<void> | null = null;

  private constructor(profile: string, lease: WriterLease, reviewMs: number, wallNow: () => number) {
    this.#profile = profile;
    this.#lease = lease;
    this.#reviewMs = reviewMs;
    this.#wallNow = wallNow;
    this.#onOwnershipLost = () => { void this.close(); };
  }

  /** Claim the memory writer slot and check the vault directory. Creates nothing. */
  static async open(options: MemoryVaultOptions): Promise<MemoryVault> {
    const optedIn: unknown = options.optedIn;
    if (optedIn !== true) throw new MemoryError("disabled");
    const { profilePath, reviewMs = MEMORY_LIMITS.reviewMs, wallNow = Date.now } = options;
    if (typeof profilePath !== "string" || memoryDirectoryPath(profilePath) === null || typeof wallNow !== "function" ||
      !Number.isSafeInteger(reviewMs) || reviewMs < 10 || reviewMs > MEMORY_LIMITS.reviewMs) throw new MemoryError("invalid");
    const lease = claimMemoryWriter(options.ownership, profilePath);
    if (lease === null) throw new MemoryError("ownership");
    const vault = new MemoryVault(profilePath, lease, reviewMs, wallNow);
    lease.signal.addEventListener("abort", vault.#onOwnershipLost, { once: true });
    // A refused directory is reported now, never treated as an empty vault.
    const counted = await countRecords(profilePath);
    if (!vault.#usable() || !counted.ok) {
      await vault.close();
      throw new MemoryError(counted.ok ? "ownership" : "storage");
    }
    return vault;
  }

  /** Propose a new summary; it is written only after the owner approves the frozen text. */
  save(scope: MemoryScope, proposal: MemoryProposal, reviewer: MemoryReviewer): Promise<MemoryMutation> {
    // Read each caller field once, now: later changes to the caller's object cannot reach the review.
    const value: unknown = proposal;
    const fields = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
    const text = summaryText(fields["text"]);
    const provenance = freezeProvenance(fields["provenance"], this.#wallNow());
    const capacity = async (): Promise<MemoryRefusal | null> => {
      const counted = await countRecords(this.#profile);
      if (!counted.ok) return refuse("unreadable", counted.error);
      return counted.count >= MEMORY_LIMITS.maxRecords ? refuse("full") : null;
    };
    return this.#mutate(scope, reviewer, async () => {
      if (text === null || provenance === null) return refuse("invalid");
      // Checked before the review so the owner is not asked for a save that cannot happen, and again before publishing.
      const full = await capacity();
      if (full !== null) return full;
      const id = randomBytes(16).toString("hex");
      return {
        view: { action: "save", id, text, previousText: null, provenance }, expected: null, revision: 1, precondition: capacity,
        publish: (now) => storeRecord(this.#profile, { id, revision: 1, provenance, createdAt: now, reviewedAt: now, text }),
      };
    });
  }

  /** Propose replacement text for one record. Published only if the file is still what was reviewed. */
  correct(scope: MemoryScope, id: string, text: string, reviewer: MemoryReviewer): Promise<MemoryMutation> {
    const replacement = summaryText(text);
    return this.#mutate(scope, reviewer, async () => {
      if (!isMemoryId(id) || replacement === null) return refuse("invalid");
      const stored = await loadStored(this.#profile, id);
      if (!stored.ok) return refuse("unreadable", stored.error);
      if (stored.state === "absent") return refuse("not_found");
      if (stored.state === "invalid") return refuse("unreadable", { code: "invalid_record" });
      const current = stored.record;
      if (current.text === replacement) return refuse("invalid");
      return {
        view: { action: "correct", id, text: replacement, previousText: current.text, provenance: current.provenance },
        expected: current.digest, revision: current.revision + 1,
        // A clock that moved back never makes the latest review look older than the previous one.
        publish: (now) => storeRecord(this.#profile,
          { ...current, revision: current.revision + 1, reviewedAt: Math.max(now, current.reviewedAt), text: replacement }),
      };
    });
  }

  /** Propose removing one record, including a file that is no longer a valid record. */
  forget(scope: MemoryScope, id: string, reviewer: MemoryReviewer): Promise<MemoryMutation> {
    return this.#mutate(scope, reviewer, async () => {
      if (!isMemoryId(id)) return refuse("invalid");
      const stored = await loadStored(this.#profile, id);
      if (!stored.ok) return refuse("unreadable", stored.error);
      if (stored.state === "absent") return refuse("not_found");
      const record = stored.state === "valid" ? stored.record : null;
      return {
        view: { action: "forget", id, text: record?.text ?? null, previousText: null, provenance: record?.provenance ?? null },
        expected: storedDigest(stored), revision: null, publish: () => dropRecord(this.#profile, id),
      };
    });
  }

  /** Find current records by topic and/or local source day. Reads the vault once; no index survives. */
  recall(scope: MemoryScope, query: MemoryQuery = {}): Promise<MemoryRecall> {
    const gate = this.#gate(scope);
    if (gate !== null) return Promise.resolve(gate);
    const frozen = freezeQuery(query);
    if (frozen === null) return Promise.resolve(refuse("invalid"));
    return this.#read(scope, async (): Promise<MemoryRecall> => {
      const loaded = await loadVault(this.#profile);
      if (!loaded.ok) return refuse("unreadable", loaded.error);
      const { records, unreadable } = loaded.vault;
      const zone = frozen.timeZone;
      const day = frozen.day === null || zone === null ? null : resolveCalendarDay(frozen.day, this.#wallNow(), zone);
      const onDay = day === null || zone === null ? records : records.filter((record) => calendarDay(record.provenance.sourceAt, zone) === day);
      let found: MemoryRecord[];
      if (frozen.terms === null) {
        found = [...onDay].sort((a, b) => b.provenance.sourceAt - a.provenance.sourceAt || a.id.localeCompare(b.id)).slice(0, frozen.limit + 1);
      } else {
        try {
          found = rankByTopic(onDay, frozen.terms, frozen.limit);
        } catch {
          return refuse("unavailable");
        }
      }
      const hits = Object.freeze(found.slice(0, frozen.limit));
      const filtered = frozen.terms !== null || frozen.day !== null;
      return Object.freeze({
        ok: true, hits, more: found.length > frozen.limit, unreadable,
        status: !filtered ? "list" : hits.length === 0 ? "none" : found.length === 1 ? "match" : "ambiguous",
      });
    });
  }

  /** The current record and its exact provenance. */
  inspect(scope: MemoryScope, id: string): Promise<MemoryInspection> {
    const gate = this.#gate(scope);
    if (gate !== null) return Promise.resolve(gate);
    if (!isMemoryId(id)) return Promise.resolve(refuse("invalid"));
    return this.#read(scope, async (): Promise<MemoryInspection> => {
      const stored = await loadStored(this.#profile, id);
      if (!stored.ok) return refuse("unreadable", stored.error);
      if (stored.state === "absent") return refuse("not_found");
      return stored.state === "invalid" ? refuse("unreadable", { code: "invalid_record" }) : Object.freeze({ ok: true, record: stored.record });
    });
  }

  /** Right before a prepared contribution is used: true only if every source is still exactly as serialized. */
  async confirm(scope: MemoryScope, contribution: MemoryContribution): Promise<boolean> {
    const listed: unknown = (contribution as { readonly sources?: unknown } | null)?.sources;
    if (this.#gate(scope) !== null || !Array.isArray(listed) || listed.length > MEMORY_LIMITS.maxResults) return false;
    const sources: { readonly id: string; readonly digest: string }[] = [];
    for (const entry of listed as readonly unknown[]) {
      const { id, digest } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
      if (!isMemoryId(id) || typeof digest !== "string") return false;
      sources.push({ id, digest });
    }
    const result = await this.#read(scope, async () => {
      for (const source of sources) {
        const stored = await loadStored(this.#profile, source.id);
        if (!stored.ok || stored.state !== "valid" || stored.record.digest !== source.digest) return refuse("conflict");
      }
      return Object.freeze({ ok: true } as const);
    });
    return result.ok;
  }

  snapshot(): { readonly pending: number; readonly closed: boolean; readonly storageFault: boolean } {
    return Object.freeze({ pending: this.#pending, closed: this.#closed, storageFault: this.#poisoned });
  }

  /** Withdraw every review, drain the serialized section, then release the writer slot. Idempotent. */
  close(): Promise<void> {
    if (this.#closing !== null) return this.#closing;
    this.#closed = true;
    this.#closer.abort();
    this.#closing = this.#tail.then(() => undefined).finally(() => {
      this.#lease.signal.removeEventListener("abort", this.#onOwnershipLost);
      this.#lease.release();
    });
    return this.#closing;
  }

  #usable(): boolean {
    return !this.#closed && !this.#lease.signal.aborted;
  }

  #inactive(scope: MemoryScope): MemoryFailure | null {
    if (!this.#usable()) return "closed";
    return scope.signal.aborted ? "withdrawn" : null;
  }

  /** Eligibility right now: open, owned, scope live and not private. */
  #allowed(scope: MemoryScope): MemoryFailure | null {
    const inactive = this.#inactive(scope);
    if (inactive !== null) return inactive;
    let isPrivate: unknown;
    try {
      isPrivate = scope.isPrivate();
    } catch {
      return "private";
    }
    return isPrivate === false ? this.#inactive(scope) : "private";
  }

  /** Shape, eligibility and capacity before any work. A refused call leaves nothing behind. */
  #gate(scope: MemoryScope): MemoryRefusal | null {
    if (!isScope(scope)) return refuse("invalid");
    const allowed = this.#allowed(scope);
    if (allowed !== null) return refuse(allowed);
    return this.#pending >= MEMORY_LIMITS.maxPending ? refuse("busy") : null;
  }

  /** A read ordered after every earlier publication, rechecked after its own waits. */
  async #read<T extends { readonly ok: boolean }>(scope: MemoryScope, task: () => Promise<T | MemoryRefusal>): Promise<T | MemoryRefusal> {
    this.#pending++;
    try {
      const result = await this.#serialized(async () => {
        const before = this.#allowed(scope);
        return before !== null ? refuse(before) : task();
      });
      const after = this.#allowed(scope);
      return after !== null ? refuse(after) : result;
    } finally {
      this.#pending--;
    }
  }

  /**
   * Plan and review outside the serialized section, then publish once inside it. Scope, ownership,
   * expiry and the file's digest are checked again after the review and after every wait before the write.
   */
  async #mutate(scope: MemoryScope, reviewer: MemoryReviewer, plan: () => Promise<MutationPlan | MemoryRefusal>): Promise<MemoryMutation> {
    if (!isReviewer(reviewer)) return refuse("invalid");
    const gate = this.#gate(scope);
    if (gate !== null) return gate;
    if (this.#poisoned) return refuse("storage");
    this.#pending++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const planned = await plan();
      // A private or ended source produces no draft: check again after the plan's read.
      const eligible = this.#allowed(scope);
      if (eligible !== null) return refuse(eligible);
      if ("ok" in planned) return planned;
      const { view, expected, revision, precondition, publish } = planned;
      const deadline = performance.now() + this.#reviewMs;
      const expiry = new AbortController();
      timer = setTimeout(() => { expiry.abort(); }, this.#reviewMs);
      const signal = AbortSignal.any([expiry.signal, scope.signal, this.#lease.signal, this.#closer.signal]);
      const expired = (): boolean => expiry.signal.aborted || performance.now() > deadline;
      const frozen: MemoryReview = Object.freeze({ ...view, provenance: view.provenance === null ? null : Object.freeze({ ...view.provenance }),
        expiresAt: this.#wallNow() + this.#reviewMs });
      const beforeReview = this.#allowed(scope);
      if (beforeReview !== null) return refuse(beforeReview);
      if (expired()) return refuse("expired");
      let answer: unknown;
      try {
        answer = await untilAborted(Promise.resolve(reviewer.review(frozen, signal)), signal);
      } catch {
        answer = false;
      }
      const reviewed = this.#allowed(scope);
      if (reviewed !== null) return refuse(reviewed);
      if (answer === ABORTED || expired()) return refuse("expired");
      if (answer !== true) return refuse("declined");
      return await this.#serialized(async (): Promise<MemoryMutation> => {
        const check = (): MemoryRefusal | null => {
          const allowed = this.#allowed(scope);
          return allowed !== null ? refuse(allowed) : expired() ? refuse("expired") : this.#poisoned ? refuse("storage") : null;
        };
        const queued = check() ?? await precondition?.() ?? null;
        if (queued !== null) return queued;
        const ready = check();
        if (ready !== null) return ready;
        const current = await loadStored(this.#profile, view.id);
        if (!current.ok) return refuse("unreadable", current.error);
        if (storedDigest(current) !== expected) return refuse("conflict");
        const now = this.#wallNow();
        const final = check();
        if (final !== null) return final;
        const written = await publish(now);
        if (!written.ok) {
          // The rename or unlink may have happened. Never retry blindly: refuse changes until reopened.
          this.#poisoned = true;
          return refuse("storage", written.error);
        }
        return Object.freeze({ ok: true, action: view.action, id: view.id, revision });
      });
    } finally {
      clearTimeout(timer);
      this.#pending--;
    }
  }

  #serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(task, task);
    this.#tail = run.catch(() => undefined);
    return run;
  }
}

function freezeQuery(value: unknown): FrozenQuery | null {
  if (typeof value !== "object" || value === null) return null;
  const query = value as Record<string, unknown>;
  if (Object.keys(query).some((key) => !QUERY_KEYS.has(key))) return null;
  const { topic, day, timeZone, limit = MEMORY_LIMITS.defaultResults } = query;
  const terms = topic === undefined ? null : topicTerms(topic);
  if (topic !== undefined && terms === null) return null;
  if ((day === undefined) !== (timeZone === undefined)) return null;
  if (day !== undefined && (!isCalendarDayRequest(day) || !isTimeZone(timeZone))) return null;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > MEMORY_LIMITS.maxResults) return null;
  return Object.freeze({ terms, day: day ?? null, timeZone: typeof timeZone === "string" ? timeZone : null, limit });
}

function isScope(value: unknown): value is MemoryScope {
  if (typeof value !== "object" || value === null) return false;
  const { signal, isPrivate } = value as Record<string, unknown>;
  return signal instanceof AbortSignal && typeof isPrivate === "function";
}

function isReviewer(value: unknown): value is MemoryReviewer {
  return typeof value === "object" && value !== null && typeof (value as Record<string, unknown>)["review"] === "function";
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => { resolve(ABORTED); };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error instanceof Error ? error : new Error("review failed")); },
    );
  });
}
