import { randomUUID } from "node:crypto";

import { IndependentJobRunner, type IndependentInbox } from "@jarvis/agents";
import type { ConversationActionRequest } from "@jarvis/conversation";
import type { LocalActionsSession, LocalEvent } from "@jarvis/mcp";
import { timerStatusText, type ClientActionResult, type TimerStatus } from "@jarvis/providers";
import { remainingCue, type TimerCue } from "@jarvis/voice";
import type { ProfileOwnership } from "@jarvis/security";

import type { DesktopJobs } from "../desktop-jobs.js";
import { ReviewedModuleBroker } from "../modules/broker.js";
import type { JobQuestion, JobsTerminal } from "../owner-jobs.js";
import { resolveTimerTargetAnswer, type TimerIntent } from "./intent.js";
import { parseTimerProposal, parseTimerSeconds } from "./proposal.js";
import { REVIEWED_TIMER_PIN } from "./source.js";

type Mode = "review" | "hands-free";
type Sound = "chime" | "bell" | "off";

interface TimerRow {
  readonly id: string;
  readonly title: string | null;
  readonly seconds: string;
  readonly alarm: "on" | "off";
  readonly sound: Sound;
  readonly status: "pending" | "elapsed" | "cancelled";
  readonly remainingSeconds: number | null;
  readonly elapsedAt?: string;
  readonly cancelledAt?: string;
}

interface TrackedTimer {
  readonly id: string;
  readonly title: string | null;
  readonly seconds: string;
  readonly alarm: "on" | "off";
  readonly sound: Sound;
  readonly mode: Mode;
  readonly origin: symbol | null;
  readonly outcome?: ((event: string) => void) | undefined;
}

interface PendingCue {
  readonly mode: Mode;
  readonly text?: string;
  readonly fallback?: string;
  readonly cue: TimerCue;
  readonly localFallback: boolean;
  readonly dueAt: number;
  readonly expiresAt: number;
  readonly eventId?: string;
  shownText?: boolean;
  deferred?: boolean;
}

interface TargetClarification {
  readonly operation: "status" | "cancel";
  readonly candidates: readonly TimerRow[];
  readonly session: number;
  readonly askedAt: number;
  readonly expiresAt: number;
  readonly handsFree: boolean;
  readonly origin: symbol | null;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface TimerOwnerOptions {
  readonly ownership: ProfileOwnership;
  readonly profilePath: string;
  readonly storePath: string;
  readonly desktop: DesktopJobs;
  readonly terminal: JobsTerminal;
}

/** Bounded wait for a hosted pause before an in-conversation local feedback cue falls back. */
const LOCAL_CUE_FALLBACK_MS = 600;
const TARGET_ANSWER_TTL_MS = 15_000;
const SESSION_CALL_MS = 8_000;
const PAGE_LIMIT = 8;
const MAX_PAGES = 64;

/** Jarvis client for the authoritative Timer module service. */
export class TimerOwner {
  readonly #options: TimerOwnerOptions;
  #broker: ReviewedModuleBroker | undefined;
  #retiring: Promise<void> = Promise.resolve();
  #work: Promise<void> = Promise.resolve();
  #inbox: IndependentInbox | undefined;
  #openingInbox: Promise<IndependentInbox> | undefined;
  #closed = false;
  #lifecycle = 0;
  #lifecycleAbort = new AbortController();
  #poll: ReturnType<typeof setInterval> | undefined;
  #polling = false;
  #notices: PendingCue[] = [];
  #noticeTimer: ReturnType<typeof setTimeout> | undefined;
  #tracked = new Map<string, TrackedTimer>();
  #known = new Map<string, TimerRow>();
  #seenEvents = new Set<string>();
  #pendingAcks = new Set<string>();
  #acking = false;
  #eventsCursor = 0;
  #eventsGeneration = -1;
  #lastHandsFreeElapsed = false;
  #targetClarification: TargetClarification | undefined;
  #seenSession: number | undefined;
  #seenDelegations = new Set<string>();
  #reply: PendingCue | undefined;
  #lastVoiceState: TimerStatus = { state: "idle" };
  readonly #diag = {
    requests: 0,
    starts: 0,
    refusals: 0,
    failures: 0,
    statusQueries: 0,
    cancels: 0,
    events: 0,
    reconciles: 0,
    acks: 0,
    ackFailures: 0,
    deliveryAttempts: 0,
    deliveryAccepted: 0,
    deliveryRefused: 0,
    lastStage: 0,
    lastRefusal: 0,
  };

  constructor(options: TimerOwnerOptions) { this.#options = options; }

  diagnostics(): Readonly<Record<string, number>> { return Object.freeze({ ...this.#diag }); }

  async supportsVoiceActions(): Promise<boolean> {
    if (this.#closed) return false;
    try {
      const probe = new ReviewedModuleBroker({
        storePath: this.#options.storePath, profilePath: this.#options.profilePath,
        pin: REVIEWED_TIMER_PIN, isAllowed: () => false, onEvent: () => undefined, lifetimeMs: 1_000,
      });
      return (await probe.verifyInstallation()).ok;
    } catch { return false; }
  }

  invalidate(): void { if (this.#reply !== undefined) this.#reply = undefined; }
  turnChanged(): void { /* Cues are delivered from explicit safe-pause checks. */ }
  activate(): void { void this.#pollTick(); }

  voiceStatus(): TimerStatus {
    if (!this.#timerAllowed("hands-free") || !this.#options.terminal.disclosable()) return { state: "unknown" };
    return this.#lastVoiceState;
  }

  statusFromCache(): TimerStatus { return this.voiceStatus(); }

  voiceReply(signal: AbortSignal, kind: "status" | "upgrade" | "unavailable" | "retry" | "refused" | "ambiguous" | "clarify-duration" | "clarify-unit", session?: number): void {
    if (signal.aborted || !this.#timerAllowed("hands-free")) return;
    if (kind === "status") {
      void this.#queryStatus(undefined, "hands-free", signal, session);
      return;
    }
    if (kind === "upgrade" || kind === "unavailable") {
      // The inventory has already displayed the exact reason. A duration retry cannot fix it.
      this.#queueReply("hands-free", kind === "upgrade" ? "timer-upgrade" : "timer-refused", true);
      return;
    }
    if (kind === "retry") {
      const retry = "Timer request could not be verified. Please say the request again.";
      this.#showFeedback(signal, "hands-free", retry, "timer-refused", true, retry);
      return;
    }
    const text = kind === "refused"
      ? "No new Timer started. Say a duration from 1 second through 24 hours, for example one minute."
      : kind === "ambiguous"
        ? "Timer not started because speech overlapped another reply. Please say the request again."
        : kind === "clarify-duration" ? "How long should the timer be? For example, one minute."
          : "Seconds, minutes, or hours?";
    const cue: TimerCue = kind === "refused" || kind === "ambiguous" ? "timer-refused"
      : kind === "clarify-duration" ? "timer-ask-duration" : "timer-ask-unit";
    this.#showFeedback(signal, "hands-free", text, cue, true, text);
  }

  #showPrivate(text: string, fallback: string): boolean {
    const shown = this.#options.terminal.showPrivate([text]);
    if (shown === "written") return true;
    this.#options.terminal.line(fallback);
    return false;
  }

  #showFeedback(signal: AbortSignal, mode: Mode, text: string, cue: TimerCue, localFallback: boolean, fallback = "Local Timer feedback is available in the private terminal."): void {
    if (signal.aborted || !this.#timerAllowed(mode) || !this.#options.terminal.disclosable()) return;
    this.#showPrivate(text, fallback);
    if (isAborted(signal) || !this.#timerAllowed(mode) || !this.#options.terminal.disclosable()) return;
    if (mode !== "hands-free") return;
    this.#queueReply(mode, cue, localFallback);
  }

  #queueReply(mode: Mode, cue: TimerCue, localFallback: boolean): void {
    const now = performance.now();
    this.#reply = { mode, cue, localFallback, dueAt: now + LOCAL_CUE_FALLBACK_MS, expiresAt: now + 12_000, shownText: true };
    this.#scheduleNoticeTimer(LOCAL_CUE_FALLBACK_MS);
    this.noticeOpportunity();
  }

  #scheduleNoticeTimer(delayMs: number): void {
    if (this.#noticeTimer !== undefined) return;
    this.#noticeTimer = setTimeout(() => {
      this.#noticeTimer = undefined;
      this.noticeOpportunity();
    }, Math.max(0, delayMs));
    this.#noticeTimer.unref();
  }

  #localPause(pause: { readonly conversation: symbol | null; readonly safe: boolean; readonly kind: string } | undefined, dueAt: number): boolean {
    if (pause?.conversation == null) return false;
    if (pause.safe) return true;
    if (performance.now() < dueAt) return false;
    return pause.kind === "unanswered" || pause.kind === "waiting" || pause.kind === "silent" || pause.kind === "cancelled";
  }

  noticeOpportunity(): void {
    const terminal = this.#options.terminal;
    const pause = terminal.pause();
    const now = performance.now();
    const deliver = (item: PendingCue): boolean => {
      const completion = item.cue === "timer-complete" || item.cue === "timer-expired";
      if (!this.#timerAllowed(item.mode) || now >= item.expiresAt) {
        if (item.eventId !== undefined) this.#ackEvent(item.eventId);
        return true;
      }
      if (!terminal.disclosable()) {
        if (completion) { item.deferred = true; this.#scheduleNoticeTimer(250); return false; }
        return true;
      }
      const ready = pause?.safe === true || (item.localFallback && this.#localPause(pause, item.dueAt));
      if (!ready) {
        if (!completion && item.localFallback && pause?.conversation === null) return true;
        this.#scheduleNoticeTimer(Math.max(0, Math.min(Math.max(item.dueAt, now + 250), item.expiresAt) - now));
        return false;
      }
      if (!item.shownText && item.text !== undefined) {
        this.#showPrivate(item.text, item.fallback ?? (completion ? "Timer finished." : "Timer update is available privately."));
        item.shownText = true;
        // Recheck authority, privacy and expiry after the output attempt and before any audio.
        if (!this.#timerAllowed(item.mode) || !terminal.disclosable() || performance.now() >= item.expiresAt) return true;
      }
      if (!this.#timerAllowed(item.mode) || !terminal.disclosable() || performance.now() >= item.expiresAt) return true;
      this.#diag.deliveryAttempts++;
      this.#diag.lastStage = 7;
      const authority = this.#lifecycleAbort.signal;
      // Only a fresh hands-free receipt may trigger hosted speech. A deferred alarm stays local.
      const announced = item.mode === "hands-free" && !item.deferred && now - item.dueAt < 3_000 &&
        terminal.announceVoiceTimer?.(authority, item.cue) === true;
      const accepted = announced || terminal.timerAlert?.(authority, item.cue, item.localFallback) === true;
      if (!accepted) {
        this.#diag.deliveryRefused++;
        this.#diag.lastRefusal = 7;
        if (item.mode === "hands-free") {
          terminal.line(completion ? "Timer finished, but local audio was unavailable." : "Local Timer audio was unavailable.");
        }
      } else {
        this.#diag.deliveryAccepted++;
      }
      if (item.eventId !== undefined) this.#ackEvent(item.eventId);
      return true;
    };
    if (this.#reply !== undefined) {
      if (!this.#timerAllowed(this.#reply.mode) || !terminal.disclosable() || now >= this.#reply.expiresAt) this.#reply = undefined;
      else if (deliver(this.#reply)) this.#reply = undefined;
    }
    const keep: PendingCue[] = [];
    for (const item of this.#notices) {
      if (!deliver(item)) keep.push(item);
    }
    this.#notices = keep;
  }

  withdrawQuestion(): void { this.#clearTargetClarification(); }

  async history(): Promise<IndependentInbox | IndependentJobRunner> {
    if (!this.#timerAllowed("review")) throw new Error("history_unavailable");
    if (this.#inbox !== undefined) return this.#inbox;
    if (this.#openingInbox !== undefined) return this.#openingInbox;
    const generation = this.#lifecycle;
    this.#openingInbox = (async () => {
      const inbox = await this.#openInbox();
      if (generation !== this.#lifecycle || !this.#timerAllowed("review")) {
        await inbox.stop("revoked");
        throw new Error("history_withdrawn");
      }
      this.#inbox = inbox;
      return inbox;
    })();
    try { return await this.#openingInbox; } finally { this.#openingInbox = undefined; }
  }

  async #openInbox(): Promise<IndependentInbox> {
    return IndependentJobRunner.openInbox({
      ownership: this.#options.ownership, profilePath: this.#options.profilePath,
      isAllowed: () => this.#timerAllowed("review"),
    });
  }

  typed(text: string): void {
    const rest = text.trim().replace(/^timer\b/u, "").trim();
    if (rest.length === 0) {
      this.#options.terminal.line("Use timer <duration> [silent], timer list, timer status [title], or timer cancel [title]. This proposes a local action; it grants no permission.");
      return;
    }
    if (/^list$/u.test(rest)) { void this.#listTimers("review"); return; }
    const statusMatch = /^status(?:\s+(.+))?$/u.exec(rest);
    if (statusMatch !== null) { void this.#queryStatus(statusMatch[1]?.trim(), "review"); return; }
    const cancelMatch = /^cancel(?:\s+(.+))?$/u.exec(rest);
    if (cancelMatch !== null) { void this.#cancelTimer(cancelMatch[1]?.trim(), "review"); return; }
    const silent = /\s+(?:silent|no alarm)$/u.test(rest);
    const durationText = silent ? rest.replace(/\s+(?:silent|no alarm)$/u, "").trim() : rest;
    const proposal = parseTimerProposal(durationText);
    const seconds = proposal !== null ? proposal.seconds : parseTimerSeconds(durationText);
    if (seconds === null) {
      this.#options.terminal.line("Use timer <duration>, from 1 second through 24 hours, for example timer 2 minutes. This proposes a local action; it grants no permission.");
      return;
    }
    void this.#startTimer({ seconds, alarm: silent ? "off" : "on", mode: "review", outcome: undefined, signal: undefined });
  }

  localProposal(seconds: string, signal: AbortSignal, mode: Mode = "review", outcome?: (event: string) => void, title?: string): void {
    void this.#startTimer({ seconds, ...(title === undefined ? {} : { title }), alarm: "on", mode, outcome, signal });
  }

  localIntent(intent: TimerIntent, signal: AbortSignal, mode: Mode, outcome?: (event: string) => void, session?: number): boolean {
    switch (intent.kind) {
      case "start":
        void this.#startTimer({ seconds: intent.seconds, ...(intent.title === undefined ? {} : { title: intent.title }), alarm: "on", mode, outcome, signal });
        return true;
      case "status":
        void this.#queryStatus(intent.target, mode, signal, session);
        return true;
      case "cancel":
        void this.#cancelTimer(intent.target, mode, signal, session);
        return true;
      case "list":
        void this.#listTimers(mode, signal);
        return true;
      case "clarify-duration":
      case "clarify-unit":
      case "refused":
      case "none":
        return false;
    }
  }

  hasTargetClarification(): boolean {
    if (this.#targetClarification === undefined) return false;
    if (performance.now() >= this.#targetClarification.expiresAt) { this.#clearTargetClarification(); return false; }
    return true;
  }

  /** Fresh answer to "which timer?"; false clears stale/unrelated/new-request input and lets normal handling continue. */
  answerTargetClarification(input: string, signal: AbortSignal, session: number, startedAt: number, speechStartedAt: number | undefined): boolean {
    const pending = this.#targetClarification;
    if (pending === undefined) return false;
    if (performance.now() >= pending.expiresAt || startedAt < pending.askedAt || speechStartedAt === undefined || speechStartedAt < pending.askedAt ||
        (pending.session !== 0 && pending.session !== session)) {
      this.#clearTargetClarification();
      return false;
    }
    const answer = resolveTimerTargetAnswer(input);
    if (answer === null || answer === "new-request") { this.#clearTargetClarification(); return false; }
    const matches = matchTimers(pending.candidates, answer);
    if (matches.length === 0) { this.#clearTargetClarification(); return false; }
    if (matches.length > 1) {
      const origin = this.#options.terminal.pause()?.conversation ?? null;
      this.#askTarget(pending.operation, matches, "hands-free", session, origin);
      return true;
    }
    const chosen = matches[0];
    if (chosen === undefined) { this.#clearTargetClarification(); return false; }
    this.#clearTargetClarification();
    const expected = { id: chosen.id, title: chosen.title };
    if (pending.operation === "cancel") void this.#cancelTimer(answer, "hands-free", signal, session, expected);
    else void this.#queryStatus(answer, "hands-free", signal, session, expected);
    return true;
  }

  clearTargetClarification(): void { this.#clearTargetClarification(); }

  spoken(request: ConversationActionRequest): Promise<ClientActionResult> {
    const proposal = parseTimerProposal(request.input);
    const terminal = this.#options.terminal;
    const pause = terminal.pause();
    if (proposal === null || request.signal.aborted || !Number.isSafeInteger(request.session) || request.session < 1 ||
        request.sessionId.length === 0 || request.delegationId.length === 0 || request.sessionId === request.delegationId ||
        pause?.conversation === null || pause?.conversation === undefined || !terminal.disclosable()) return Promise.resolve({ status: "unavailable" });
    if (this.#seenSession !== request.session) {
      if (this.#seenSession !== undefined && request.session <= this.#seenSession) return Promise.resolve({ status: "unavailable" });
      this.#seenSession = request.session;
      this.#seenDelegations = new Set();
    }
    if (this.#seenDelegations.has(request.delegationId) || this.#seenDelegations.size >= 128) return Promise.resolve({ status: "unavailable" });
    this.#seenDelegations.add(request.delegationId);
    return this.#startAndConfirm(proposal.seconds);
  }

  async #startAndConfirm(seconds: string): Promise<ClientActionResult> {
    if (!(await this.#confirmReview(seconds, "on"))) return { status: "denied" };
    return this.#startCore({ seconds, alarm: "on", mode: "review", outcome: undefined, signal: undefined });
  }

  #brokerInstance(): ReviewedModuleBroker {
    if (this.#broker !== undefined && !this.#broker.closed) return this.#broker;
    const broker = new ReviewedModuleBroker({
      storePath: this.#options.storePath,
      profilePath: this.#options.profilePath,
      pin: REVIEWED_TIMER_PIN,
      isAllowed: () => this.#brokerAllowed(),
      onEvent: (event) => { this.#handleEvent(event); },
      lifetimeMs: 86_700_000,
    });
    this.#broker = broker;
    this.#ensurePoll();
    return broker;
  }

  #brokerAllowed(): boolean {
    if (this.#closed) return false;
    try { return this.#options.desktop.allowsVoice("timer") || this.#options.desktop.available(); } catch { return false; }
  }

  #timerAllowed(mode: Mode): boolean {
    if (this.#closed) return false;
    try { return mode === "hands-free" ? this.#options.desktop.allowsVoice("timer") : this.#options.desktop.available(); } catch { return false; }
  }

  async #withTimeout<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([this.#lifecycleAbort.signal, AbortSignal.timeout(SESSION_CALL_MS)]);
    return operation(signal);
  }

  #needsPoll(): boolean {
    return this.#tracked.size > 0 || this.#pendingAcks.size > 0 || this.#notices.length > 0 || this.#reply !== undefined;
  }

  #ensurePoll(): void {
    if (this.#poll !== undefined) return;
    this.#poll = setInterval(() => { void this.#pollTick(); }, 1_000);
    this.#poll.unref();
  }

  async #pollTick(): Promise<void> {
    if (this.#polling || this.#closed || !this.#needsPoll()) return;
    const broker = this.#broker;
    if (broker === undefined || broker.closed || !this.#brokerAllowed()) { this.noticeOpportunity(); return; }
    this.#polling = true;
    try {
      await this.#flushAcks();
      await this.#maybeReconcileEvents(broker);
      const rows = await this.#listRows(false, broker);
      if (rows === null) {
        this.#setUnknown();
      } else {
        for (const row of rows) this.#known.set(row.id, row);
        const activeIds = new Set(rows.map((row) => row.id));
        const missing = [...this.#tracked.keys()].some((id) => this.#known.get(id)?.status === "pending" && !activeIds.has(id));
        if (missing) this.#setUnknown();
        else this.#recomputeVoiceStatus();
      }
      this.noticeOpportunity();
    } finally { this.#polling = false; }
  }

  #setUnknown(): void {
    this.#lastVoiceState = { state: "unknown" };
  }

  #recomputeVoiceStatus(): void {
    const pending: TimerRow[] = [];
    for (const tracked of this.#tracked.values()) {
      if (tracked.mode !== "hands-free") continue;
      const row = this.#known.get(tracked.id);
      if (row?.status === "pending") pending.push(row);
    }
    if (pending.length === 0) {
      this.#lastVoiceState = this.#lastHandsFreeElapsed ? { state: "elapsed" } : { state: "idle" };
    } else if (pending.length === 1) {
      const remaining = pending[0]?.remainingSeconds;
      this.#lastVoiceState = typeof remaining === "number" && Number.isSafeInteger(remaining) && remaining > 0
        ? { state: "running", remainingSeconds: Math.min(86_400, remaining) }
        : { state: "pending" };
    } else {
      this.#lastVoiceState = { state: "multiple", count: Math.min(32, pending.length) };
    }
  }

  async #maybeReconcileEvents(broker: ReviewedModuleBroker): Promise<void> {
    if (broker.generation !== this.#eventsGeneration) {
      this.#eventsGeneration = broker.generation;
      this.#eventsCursor = 0;
    }
    await this.#reconcileEvents(broker);
  }

  async #listRows(includeCompleted: boolean, broker = this.#broker ?? this.#brokerInstance()): Promise<TimerRow[] | null> {
    const rows: TimerRow[] = [];
    let cursor: number | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const args: Record<string, unknown> = { contract: "jarvis.local-actions/1", includeCompleted, limit: PAGE_LIMIT };
      if (cursor !== undefined) args["cursor"] = cursor;
      let outcome;
      try {
        outcome = await this.#withTimeout((signal) => broker.call("timer.list", args, signal));
      } catch { return null; }
      if (outcome.kind !== "receipt" || outcome.receipt.action !== "timer.list" || !outcome.receipt.accepted) return null;
      const pageRows = parseRows(outcome.receipt["timers"]);
      if (pageRows === null) return null;
      rows.push(...pageRows);
      const next = outcome.receipt["nextCursor"];
      if (next === undefined || next === null) return rows;
      if (!Number.isSafeInteger(next) || typeof next !== "number" || next < 0 || (cursor !== undefined && next >= cursor)) return null;
      cursor = next;
    }
    return null;
  }

  #duplicateRow(timer: TimerRow): TimerRow {
    return { ...timer };
  }

  async #startCore(options: {
    readonly seconds: string;
    readonly title?: string;
    readonly alarm: "on" | "off";
    readonly mode: Mode;
    readonly outcome?: ((event: string) => void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ClientActionResult> {
    const terminal = this.#options.terminal;
    const origin = terminal.pause()?.conversation ?? null;
    this.#diag.requests++;
    this.#diag.lastStage = 1;
    if (isAborted(options.signal)) return { status: "unavailable" };
    if (!this.#timerAllowed(options.mode) || !terminal.disclosable() ||
        (options.mode === "hands-free" && origin === null)) {
      this.#diag.refusals++;
      this.#diag.lastRefusal = 2;
      options.outcome?.("Timer not started.");
      if (terminal.disclosable()) {
        const text = !this.#timerAllowed(options.mode) ? `Timer not started. ${this.#options.desktop.guidance()}` : "Timer not started while another prompt is open.";
        this.#showPrivate(text, "Timer not started.");
      }
      return { status: "unavailable" };
    }
    const key = `jarvis-${randomUUID()}`;
    const sound: Sound = options.alarm === "on" ? "chime" : "off";
    const args: Record<string, unknown> = {
      contract: "jarvis.local-actions/1", seconds: options.seconds, alarm: options.alarm, sound, idempotencyKey: key,
      ...(options.title === undefined ? {} : { title: options.title }),
    };
    const broker = this.#brokerInstance();
    const guard = (): boolean => this.#timerAllowed(options.mode) && terminal.disclosable() && !this.#closed &&
      (!options.signal?.aborted) &&
      (options.mode !== "hands-free" || terminal.pause()?.conversation === origin);
    try {
      const outcome = await this.#withTimeout((signal) => broker.call("timer.start", args, signal, { effect: true, beforeEffect: guard }));
      if (outcome.kind === "receipt" && outcome.receipt.accepted) {
        const receipt = outcome.receipt;
        const timer = parseTimer(receipt["timer"]);
        if (timer === null || receipt.action !== "timer.start" || receipt.idempotencyKey !== key ||
            timer.seconds !== options.seconds || timer.alarm !== options.alarm || timer.sound !== sound ||
            (timer.title ?? null) !== (options.title ?? null) || timer.status !== "pending" ||
            !this.#timerAllowed(options.mode) || !terminal.disclosable()) {
          this.#diag.failures++;
          options.outcome?.("Timer result was unrecognized. Nothing was retried.");
          this.#showPrivate("Timer returned an unrecognized receipt. Nothing was retried.", "Timer receipt was unrecognized.");
          return { status: "indeterminate" };
        }
        return this.#announceStarted(timer, options);
      }
      if (outcome.kind === "receipt") {
        this.#diag.refusals++;
        this.#diag.lastStage = 2;
        const code = outcome.receipt.action === "timer.start" && typeof outcome.receipt.code === "string" ? outcome.receipt.code : "refused";
        options.outcome?.(`Timer not started (${code}).`);
        this.#showFeedback(options.signal ?? this.#lifecycleAbort.signal, options.mode, `Timer not started: ${safeReason(code)}.`, "timer-refused", true, "Timer not started.");
        return { status: "denied" };
      }
      if (outcome.kind === "unknown") {
        const recovered = await this.#reconcileStart(key, options);
        if (recovered !== null) return recovered;
        this.#diag.failures++;
        options.outcome?.("Timer start is unknown. Nothing was retried.");
        this.#showPrivate("Timer start outcome is unknown. Nothing was retried; check timer list.", "Timer start outcome is unknown.");
        return { status: "indeterminate" };
      }
      this.#diag.refusals++;
      options.outcome?.("Timer not started.");
      this.#showPrivate("Timer not started.", "Timer not started.");
      return { status: "unavailable" };
    } catch {
      this.#diag.failures++;
      options.outcome?.("Timer preparation failed. Nothing was retried.");
      this.#showPrivate("Timer preparation or storage failed. Nothing was retried.", "Timer preparation failed.");
      return { status: "unavailable" };
    }
  }

  #announceStarted(timer: TimerRow, options: { readonly mode: Mode; readonly outcome?: ((event: string) => void) | undefined }): ClientActionResult {
    const terminal = this.#options.terminal;
    const origin = terminal.pause()?.conversation ?? null;
    if (options.mode === "hands-free") this.#lastHandsFreeElapsed = false;
    this.#tracked.set(timer.id, {
      id: timer.id, title: timer.title, seconds: timer.seconds, alarm: timer.alarm, sound: timer.sound,
      mode: options.mode, origin, outcome: options.outcome,
    });
    this.#known.set(timer.id, timer);
    this.#recomputeVoiceStatus();
    this.#diag.starts++;
    this.#diag.lastStage = 5;
    options.outcome?.(`Timer started for ${durationText(timer.seconds)}.`);
    if (this.#timerAllowed(options.mode) && terminal.disclosable()) {
      this.#showPrivate(`Timer started for ${durationText(timer.seconds)}${timer.title === null ? "" : ` (${timer.title})`}.`, "Timer started.");
      if (options.mode === "hands-free") {
        const now = performance.now();
        this.#notices.push({ mode: options.mode, cue: "timer-started", localFallback: true, dueAt: now + LOCAL_CUE_FALLBACK_MS, expiresAt: now + 10_000, shownText: true });
        this.#scheduleNoticeTimer(LOCAL_CUE_FALLBACK_MS);
        this.noticeOpportunity();
      }
    }
    return { status: "confirmed" };
  }

  async #startTimer(options: {
    readonly seconds: string;
    readonly title?: string;
    readonly alarm: "on" | "off";
    readonly mode: Mode;
    readonly outcome?: ((event: string) => void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    if (options.signal?.aborted === true) return;
    if (parseTimerSeconds(options.seconds) !== options.seconds) return;
    if (options.mode === "review" && !(await this.#confirmReview(options.seconds, options.alarm, options.title))) return;
    if (isAborted(options.signal)) return;
    await this.#startCore(options);
  }

  async #confirmReview(seconds: string, alarm: "on" | "off", title?: string): Promise<boolean> {
    const terminal = this.#options.terminal;
    if (!this.#timerAllowed("review") || !terminal.disclosable()) return false;
    const question: JobQuestion = {
      lines: [
        "Jarvis proposes one local Timer:",
        `  Countdown: exactly ${durationText(seconds)}.`,
        ...(title === undefined ? [] : [`  Title: ${title}`]),
        `  Alarm: ${alarm === "on" ? "one generated chime while Jarvis remains open and unlocked" : "off; no completion alert"}.`,
        "  The module owns timer state; this grants no network, device or provider access. Titles and ids stay local.",
        "  Quit, lock or withdrawal cancels this run's Jarvis-owned timers. Standalone timers are separate.",
      ],
      prompt: "Type start to approve this Timer; anything else declines [decline]: ",
      word: "start",
      accepted: "Timer approved. The module must still accept it.",
      declined: "Timer declined. Nothing was started.",
      withdrawn: "The Timer question closed. Nothing was approved.",
    };
    const signal = this.#lifecycleAbort.signal;
    if (signal.aborted) return false;
    const approved = await terminal.confirm(question, signal);
    return approved && this.#timerAllowed("review") && terminal.disclosable() && !signal.aborted;
  }

  async #confirmCancelReview(row: TimerRow): Promise<boolean> {
    const terminal = this.#options.terminal;
    if (!this.#timerAllowed("review") || !terminal.disclosable()) return false;
    const question: JobQuestion = {
      lines: [
        "Cancel this local Timer?",
        `  Target title: ${row.title ?? "untitled"}`,
        `  Stable timer id: ${row.id}`,
        "  Only this exact Jarvis-owned pending Timer is cancelled. Standalone timers are untouched.",
      ],
      prompt: "Type cancel to confirm; anything else keeps it [keep]: ",
      word: "cancel",
      accepted: "Cancellation approved. The module must still accept it.",
      declined: "Not cancelled. Nothing changed.",
      withdrawn: "The cancellation question closed. Nothing changed.",
    };
    const signal = this.#lifecycleAbort.signal;
    if (signal.aborted) return false;
    const approved = await terminal.confirm(question, signal);
    return approved && this.#timerAllowed("review") && terminal.disclosable() && !signal.aborted;
  }

  async #reconcileEvents(broker: ReviewedModuleBroker): Promise<void> {
    this.#diag.reconciles++;
    let after = this.#eventsCursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      let outcome;
      try {
        outcome = await this.#withTimeout((signal) => broker.call("timer.events", {
          contract: "jarvis.local-actions/1", after, limit: PAGE_LIMIT, includeAcked: false,
        }, signal));
      } catch { return; }
      if (outcome.kind !== "receipt" || outcome.receipt.action !== "timer.events" || !outcome.receipt.accepted) return;
      const rawEvents = outcome.receipt["events"];
      if (!Array.isArray(rawEvents) || rawEvents.length > PAGE_LIMIT) return;
      if (rawEvents.length === 0) {
        const reportedEmpty = outcome.receipt["nextAfter"];
        if (reportedEmpty !== after) return;
        this.#eventsCursor = after;
        return;
      }
      const parsed: { readonly seq: number; readonly event: LocalEvent }[] = [];
      let next = after;
      for (const raw of rawEvents) {
        if (!isRecord(raw)) return;
        const seq = raw["seq"];
        if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= next) return;
        const event = parseEvent(raw);
        if (event === null) return;
        next = seq;
        parsed.push({ seq, event });
      }
      const reportedNext = outcome.receipt["nextAfter"];
      if (typeof reportedNext !== "number" || !Number.isSafeInteger(reportedNext) || reportedNext !== next) return;
      for (const item of parsed) this.#handleEvent(item.event);
      this.#eventsCursor = next;
      after = next;
      if (rawEvents.length < PAGE_LIMIT) {
        // Probe once more to collect any event added while this page was in flight.
        continue;
      }
    }
  }

  async #reconcileStart(key: string, options: { readonly seconds: string; readonly title?: string; readonly alarm: "on" | "off"; readonly mode: Mode; readonly outcome?: ((event: string) => void) | undefined }): Promise<ClientActionResult | null> {
    const broker = this.#broker;
    if (broker === undefined || broker.closed) return null;
    try {
      let after = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const eventsOutcome = await this.#withTimeout((signal) => broker.call("timer.events", { contract: "jarvis.local-actions/1", after, limit: PAGE_LIMIT, includeAcked: true }, signal));
        if (eventsOutcome.kind !== "receipt" || eventsOutcome.receipt.action !== "timer.events" || !eventsOutcome.receipt.accepted) return null;
        const rawEvents = eventsOutcome.receipt["events"];
        if (!Array.isArray(rawEvents) || rawEvents.length > PAGE_LIMIT) return null;
        if (rawEvents.length === 0) return null;
        let next = after;
        for (const raw of rawEvents) {
          if (!isRecord(raw)) return null;
          const seq = raw["seq"];
          if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= next) return null;
          next = seq;
          const event = parseEvent(raw);
          if (event === null) return null;
          if (event.action !== "timer.started" || raw["idempotencyKey"] !== key) continue;
          const timerId = raw["timerId"];
          if (typeof timerId !== "string" || parseTimerSeconds(raw["seconds"]) !== options.seconds ||
              (raw["title"] ?? null) !== (options.title ?? null) || raw["alarm"] !== options.alarm ||
              raw["sound"] !== (options.alarm === "on" ? "chime" : "off")) continue;
          const statusOutcome = await this.#withTimeout((signal) => broker.call("timer.status", { contract: "jarvis.local-actions/1", timerId }, signal));
          if (statusOutcome.kind !== "receipt" || statusOutcome.receipt.action !== "timer.status" || !statusOutcome.receipt.accepted ||
              statusOutcome.receipt["timerId"] !== timerId) return null;
          const timer = parseTimer(statusOutcome.receipt["timer"]);
          if (timer?.id !== timerId || timer.seconds !== options.seconds ||
              (timer.title ?? null) !== (options.title ?? null)) return null;
          if (timer.status !== "pending") {
            this.#known.set(timer.id, timer);
            this.#showPrivate("Timer state was reconciled but not pending. Nothing was retried.", "Timer state was reconciled.");
            return { status: "indeterminate" };
          }
          return this.#announceStarted(timer, options);
        }
        const reported = eventsOutcome.receipt["nextAfter"];
        if (typeof reported !== "number" || !Number.isSafeInteger(reported) || reported !== next) return null;
        after = next;
      }
    } catch { /* leave unknown */ }
    return null;
  }

  async #queryStatus(target: string | undefined, mode: Mode, signal?: AbortSignal, session?: number, expected?: { readonly id: string; readonly title: string | null }): Promise<void> {
    this.#diag.statusQueries++;
    if (isAborted(signal) || !this.#timerAllowed(mode) || !this.#options.terminal.disclosable()) return;
    const origin = this.#options.terminal.pause()?.conversation ?? null;
    if (mode === "hands-free" && origin === null) return;
    const broker = this.#broker ?? this.#brokerInstance();
    await this.#maybeReconcileEvents(broker);
    const rows = await this.#listRows(true, broker);
    if (isAborted(signal) || !this.#timerAllowed(mode) || !this.#options.terminal.disclosable() ||
        (mode === "hands-free" && this.#options.terminal.pause()?.conversation !== origin)) return;
    if (rows === null) {
      this.#setUnknown();
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer status is unconfirmed.", "timer-unknown", true, "Timer status is unconfirmed.");
      return;
    }
    this.#known = new Map(rows.map((row) => [row.id, row]));
    this.#recomputeVoiceStatus();
    if (expected !== undefined) {
      const row = rows.find((candidate) => candidate.id === expected.id);
      if (row === undefined || (row.title ?? null) !== (expected.title ?? null)) {
        this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer changed since the question; nothing was shown.", "timer-unknown", true, "Timer changed since the question.");
        return;
      }
      this.#reportTimer(row, mode, signal);
      return;
    }
    const pending = rows.filter((row) => row.status === "pending");
    if (target !== undefined) {
      const matches = matchTimers(pending, target);
      if (matches.length === 0) {
        const completed = matchTimers(rows.filter((row) => row.status !== "pending"), target);
        if (completed.length === 1) {
          const row = completed[0];
          if (row !== undefined) this.#reportTimer(row, mode, signal);
          return;
        }
        if (completed.length > 1) { this.#askTarget("status", completed, mode, session, origin); return; }
        this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "No matching timer.", "timer-idle", true, "No matching timer.");
        return;
      }
      if (matches.length > 1) { this.#askTarget("status", matches, mode, session, origin); return; }
      const matched = matches[0];
      if (matched !== undefined) this.#reportTimer(matched, mode, signal);
      return;
    }
    if (pending.length === 0) {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, timerStatusText(this.#lastVoiceState), this.#lastHandsFreeElapsed ? "timer-elapsed" : "timer-idle", true, "No active timer.");
      return;
    }
    if (pending.length === 1) {
      const only = pending[0];
      if (only !== undefined) this.#reportTimer(only, mode, signal);
      return;
    }
    this.#askTarget("status", pending, mode, session, origin);
  }

  #reportTimer(row: TimerRow, mode: Mode, signal?: AbortSignal): void {
    const remaining = row.remainingSeconds;
    if (row.status === "pending" && typeof remaining === "number" && remaining > 0) {
      const text = `Timer ${row.title ?? "untitled"} running. About ${String(remaining)} second${remaining === 1 ? "" : "s"} remaining.`;
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, text, remainingCue(remaining), true, "Timer status is available privately.");
    } else if (row.status === "elapsed") {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, `Timer ${row.title ?? "untitled"} finished.`, "timer-elapsed", true, "Timer finished.");
    } else if (row.status === "cancelled") {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, `Timer ${row.title ?? "untitled"} was cancelled.`, "timer-idle", true, "Timer was cancelled.");
    } else {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer status is unconfirmed.", "timer-unknown", true, "Timer status is unconfirmed.");
    }
  }

  #askTarget(operation: "status" | "cancel", candidates: readonly TimerRow[], mode: Mode, session?: number, origin?: symbol | null): void {
    if (!this.#timerAllowed(mode) || !this.#options.terminal.disclosable()) return;
    this.#clearTargetClarification();
    const names = candidates.map((row) => row.title ?? "untitled").slice(0, 6).join(", ");
    const text = `Which timer? ${names}${candidates.length > 6 ? ", and more" : ""}.`;
    this.#showPrivate(text, "Which timer? Private output was unavailable.");
    if (mode !== "hands-free") return;
    const askedAt = performance.now();
    const conversation = origin ?? this.#options.terminal.pause()?.conversation;
    if (conversation === undefined || conversation === null) return;
    const timer = setTimeout(() => {
      if (this.#targetClarification?.timer === timer) this.#targetClarification = undefined;
    }, TARGET_ANSWER_TTL_MS);
    timer.unref();
    this.#targetClarification = {
      operation, candidates: candidates.slice(0, 32).map((row) => this.#duplicateRow(row)), session: session ?? 0,
      askedAt, expiresAt: askedAt + TARGET_ANSWER_TTL_MS, handsFree: true, origin: conversation, timer,
    };
    const now = performance.now();
    this.#reply = { mode, cue: "timer-ask-target", localFallback: true, dueAt: now + LOCAL_CUE_FALLBACK_MS, expiresAt: now + 10_000, shownText: true };
    this.#scheduleNoticeTimer(LOCAL_CUE_FALLBACK_MS);
    this.noticeOpportunity();
  }

  async #cancelTimer(target: string | undefined, mode: Mode, signal?: AbortSignal, session?: number, expected?: { readonly id: string; readonly title: string | null }): Promise<void> {
    this.#diag.cancels++;
    if (isAborted(signal) || !this.#timerAllowed(mode) || !this.#options.terminal.disclosable()) return;
    const terminal = this.#options.terminal;
    const origin = terminal.pause()?.conversation ?? null;
    if (mode === "hands-free" && origin === null) return;
    const guard = (): boolean => this.#timerAllowed(mode) && terminal.disclosable() && !this.#closed &&
      (!signal?.aborted) && (mode !== "hands-free" || terminal.pause()?.conversation === origin);
    const broker = this.#broker ?? this.#brokerInstance();
    await this.#maybeReconcileEvents(broker);
    const rows = await this.#listRows(false, broker);
    if (!guard()) return;
    if (rows === null) {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer cancellation is unavailable; status is unconfirmed.", "timer-unknown", true, "Timer cancellation is unconfirmed.");
      return;
    }
    if (expected !== undefined) {
      const exact = rows.find((row) => row.id === expected.id && row.title === expected.title && row.status === "pending");
      if (exact === undefined) {
        this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer changed since the question; nothing was cancelled.", "timer-refused", true, "Timer changed; nothing was cancelled.");
        return;
      }
      await this.#cancelChosen(exact, broker, mode, signal, guard);
      return;
    }
    if (rows.length === 0) {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "No active timer to cancel.", "timer-idle", true, "No active timer to cancel.");
      return;
    }
    const matches = target === undefined ? (rows.length === 1 ? rows : []) : matchTimers(rows, target);
    if (matches.length === 0) {
      if (target === undefined) this.#askTarget("cancel", rows, mode, session, origin);
      else this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "No matching timer to cancel.", "timer-refused", true, "No matching timer to cancel.");
      return;
    }
    if (matches.length > 1) { this.#askTarget("cancel", matches, mode, session, origin); return; }
    const chosen = matches[0];
    if (chosen === undefined) return;
    await this.#cancelChosen(chosen, broker, mode, signal, guard);
  }

  async #cancelChosen(
    chosen: TimerRow,
    broker: ReviewedModuleBroker,
    mode: Mode,
    signal: AbortSignal | undefined,
    guard: () => boolean,
  ): Promise<void> {
    if (mode === "review") {
      if (!(await this.#confirmCancelReview(chosen))) return;
      if (!guard()) return;
    }
    // Recheck exact identity immediately before the cancel effect.
    let statusOutcome;
    try {
      statusOutcome = await this.#withTimeout((callSignal) => broker.call("timer.status", { contract: "jarvis.local-actions/1", timerId: chosen.id }, callSignal));
    } catch { statusOutcome = { kind: "unknown" as const, reason: "lost" as const }; }
    if (!guard()) return;
    if (statusOutcome.kind !== "receipt" || statusOutcome.receipt.action !== "timer.status" ||
        statusOutcome.receipt["timerId"] !== chosen.id) {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer status is unconfirmed; cancellation was not sent.", "timer-unknown", true, "Timer cancellation is unconfirmed.");
      return;
    }
    if (!statusOutcome.receipt.accepted) {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer changed before cancellation; nothing was cancelled.", "timer-refused", true, "Timer changed; nothing was cancelled.");
      return;
    }
    const current = parseTimer(statusOutcome.receipt["timer"]);
    if (current?.id !== chosen.id || current.title !== chosen.title) {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer changed before cancellation; nothing was cancelled.", "timer-refused", true, "Timer changed; nothing was cancelled.");
      return;
    }
    if (current.status !== "pending") {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer is no longer pending; nothing was cancelled.", "timer-idle", true, "Timer is no longer pending.");
      return;
    }
    this.#known.set(current.id, current);
    const key = `jarvis-cancel-${randomUUID()}`;
    let cancelOutcome;
    try {
      cancelOutcome = await this.#withTimeout((callSignal) => broker.call("timer.cancel", {
        contract: "jarvis.local-actions/1", timerId: chosen.id, idempotencyKey: key,
      }, callSignal, { effect: true, beforeEffect: guard }));
    } catch { cancelOutcome = { kind: "unknown" as const, reason: "lost" as const }; }
    if (!guard()) return;
    if (cancelOutcome.kind === "receipt" && cancelOutcome.receipt.accepted) {
      const receipt = cancelOutcome.receipt;
      const row = parseTimer(receipt["timer"]);
      if (row?.id !== chosen.id || receipt.action !== "timer.cancel" || receipt.idempotencyKey !== key || receipt["timerId"] !== chosen.id ||
          row.title !== chosen.title || row.status !== "cancelled") {
        this.#diag.failures++;
        this.#showPrivate("Timer cancellation receipt was unrecognized; outcome is unconfirmed.", "Timer cancellation outcome is unconfirmed.");
        return;
      }
      this.#known.set(row.id, row);
      this.#tracked.delete(chosen.id);
      this.#recomputeVoiceStatus();
      this.#diag.lastStage = 6;
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, `Timer ${row.title ?? "untitled"} cancelled.`, "timer-cancelled", true, "Timer cancelled.");
      return;
    }
    if (cancelOutcome.kind === "receipt") {
      const receipt = cancelOutcome.receipt;
      if (receipt.action !== "timer.cancel" || receipt["timerId"] !== chosen.id || typeof receipt.code !== "string") {
        this.#showPrivate("Timer cancellation receipt was unrecognized; outcome is unconfirmed.", "Timer cancellation outcome is unconfirmed.");
        return;
      }
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, `Timer not cancelled: ${safeReason(receipt.code)}.`, "timer-refused", true, "Timer was not cancelled.");
      return;
    }
    if (cancelOutcome.kind === "unknown") {
      const reconciled = await this.#reconcileCancel(chosen, broker, guard);
      if (guard() && reconciled === true) {
        this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, `Timer ${chosen.title ?? "untitled"} cancelled.`, "timer-cancelled", true, "Timer cancelled.");
      } else if (guard()) {
        this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer cancellation is unconfirmed. Check timer status.", "timer-unknown", true, "Timer cancellation is unconfirmed.");
      }
      return;
    }
    this.#showPrivate("Timer cancellation was not sent.", "Timer cancellation was not sent.");
  }

  async #reconcileCancel(chosen: TimerRow, broker: ReviewedModuleBroker, guard: () => boolean): Promise<boolean | null> {
    try {
      const outcome = await this.#withTimeout((callSignal) => broker.call("timer.status", { contract: "jarvis.local-actions/1", timerId: chosen.id }, callSignal));
      if (!guard() || outcome.kind !== "receipt" || outcome.receipt.action !== "timer.status" ||
          outcome.receipt["timerId"] !== chosen.id || !outcome.receipt.accepted) return null;
      const row = parseTimer(outcome.receipt["timer"]);
      if (row?.id !== chosen.id || row.title !== chosen.title) return null;
      this.#known.set(row.id, row);
      if (row.status === "cancelled") {
        this.#tracked.delete(chosen.id);
        this.#recomputeVoiceStatus();
        return true;
      }
      return null;
    } catch { return null; }
  }

  async #listTimers(mode: Mode, signal?: AbortSignal): Promise<void> {
    if (isAborted(signal) || !this.#timerAllowed(mode) || !this.#options.terminal.disclosable()) return;
    const broker = this.#broker ?? this.#brokerInstance();
    const rows = await this.#listRows(true, broker);
    if (isAborted(signal) || !this.#timerAllowed(mode) || !this.#options.terminal.disclosable()) return;
    if (rows === null) {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "Timer list is unavailable.", "timer-unknown", true, "Timer list is unavailable.");
      return;
    }
    this.#known = new Map(rows.map((row) => [row.id, row]));
    const pending = rows.filter((row) => row.status === "pending");
    if (pending.length === 0) {
      this.#showFeedback(signal ?? this.#lifecycleAbort.signal, mode, "No timers are running.", "timer-idle", true, "No timers are running.");
      return;
    }
    const lines = pending.map((row) => `  ${row.title ?? "untitled"}: ${row.remainingSeconds === null ? "?" : String(row.remainingSeconds)}s remaining (${row.status})`);
    this.#showPrivate(`Timers:\n${lines.join("\n")}`, "Timer list is available privately.");
    if (mode === "hands-free") {
      const now = performance.now();
      const only = pending.length === 1 ? pending[0] : undefined;
      const cue: TimerCue = only !== undefined ? remainingCue(only.remainingSeconds ?? 1) : "timer-status";
      this.#reply = { mode, cue, localFallback: true, dueAt: now + LOCAL_CUE_FALLBACK_MS, expiresAt: now + 10_000, shownText: true };
      this.#scheduleNoticeTimer(LOCAL_CUE_FALLBACK_MS);
      this.noticeOpportunity();
    }
  }

  #handleEvent(event: LocalEvent): void {
    this.#diag.events++;
    const eventId = event.eventId;
    if (this.#seenEvents.has(eventId)) return;
    this.#seenEvents.add(eventId);
    if (this.#seenEvents.size > 512) {
      const first = this.#seenEvents.values().next().value;
      if (first !== undefined) this.#seenEvents.delete(first);
    }
    const action = event.action;
    const timerId = typeof event["timerId"] === "string" ? event["timerId"] : undefined;
    if (action === "timer.started" || action === "timer.cancelled" || action === "timer.alarm_failed") {
      this.#ackEvent(eventId);
      return;
    }
    if (action !== "timer.elapsed" || timerId === undefined) {
      this.#ackEvent(eventId);
      return;
    }
    const tracked = this.#tracked.get(timerId);
    if (tracked === undefined) {
      // Previous/manual/untracked completion: never replay it as a hands-free event or provider state.
      this.#ackEvent(eventId);
      return;
    }
    const record = parseEventTimer(event);
    if (record?.id !== tracked.id || record.seconds !== tracked.seconds ||
        (record.title ?? null) !== (tracked.title ?? null)) {
      this.#diag.failures++;
      this.#diag.lastRefusal = 6;
      this.#ackEvent(eventId);
      return;
    }
    this.#known.set(record.id, record);
    this.#tracked.delete(timerId);
    if (tracked.mode === "hands-free") this.#lastHandsFreeElapsed = true;
    tracked.outcome?.(`Timer elapsed after ${durationText(tracked.seconds)}.`);
    this.#recomputeVoiceStatus();
    if (record.alarm !== "on" || record.sound === "off") {
      this.#ackEvent(eventId);
      return;
    }
    const now = performance.now();
    this.#notices.push({
      mode: tracked.mode,
      text: `Timer ${record.title ?? "untitled"} finished.`,
      fallback: "Timer finished.",
      cue: "timer-complete", localFallback: true, dueAt: now, expiresAt: now + 60_000, eventId,
    });
    this.noticeOpportunity();
  }

  #ackEvent(eventId: string): void {
    this.#pendingAcks.add(eventId);
    if (this.#pendingAcks.size > 512) {
      const first = this.#pendingAcks.values().next().value;
      if (first !== undefined) this.#pendingAcks.delete(first);
    }
    void this.#flushAcks();
  }

  async #flushAcks(): Promise<void> {
    if (this.#acking || this.#pendingAcks.size === 0) return;
    const broker = this.#broker;
    if (broker === undefined || broker.closed || !this.#brokerAllowed()) return;
    this.#acking = true;
    try {
      const ids = [...this.#pendingAcks].slice(0, 32);
      if (ids.length === 0) return;
      const outcome = await this.#withTimeout((signal) => broker.call("timer.ack", {
        contract: "jarvis.local-actions/1", eventIds: ids,
      }, signal, { effect: true }));
      if (outcome.kind === "receipt" && outcome.receipt.action === "timer.ack" && outcome.receipt.accepted &&
          Number.isSafeInteger(outcome.receipt["acknowledged"])) {
        for (const id of ids) this.#pendingAcks.delete(id);
        this.#diag.acks += ids.length;
      } else {
        this.#diag.ackFailures++;
      }
    } catch { this.#diag.ackFailures++; }
    finally { this.#acking = false; }
  }

  #clearTargetClarification(): void {
    const current = this.#targetClarification;
    if (current === undefined) return;
    this.#targetClarification = undefined;
    clearTimeout(current.timer);
  }

  revoke(reason: "locked" | "revoked" | "shutdown"): void {
    this.#reply = undefined;
    this.#notices = [];
    this.#clearNoticeTimer();
    this.#lastVoiceState = { state: "unknown" };
    void this.#retire(reason);
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#retire("shutdown");
    await this.#work;
  }

  #clearNoticeTimer(): void {
    if (this.#noticeTimer !== undefined) {
      clearTimeout(this.#noticeTimer);
      this.#noticeTimer = undefined;
    }
  }

  #retire(reason: "locked" | "revoked" | "shutdown"): Promise<void> {
    this.invalidate();
    this.#lifecycle++;
    this.#clearTargetClarification();
    this.#clearNoticeTimer();
    this.#lifecycleAbort.abort();
    this.#lifecycleAbort = new AbortController();
    this.#lastVoiceState = { state: "unknown" };
    this.#lastHandsFreeElapsed = false;
    if (this.#poll !== undefined) { clearInterval(this.#poll); this.#poll = undefined; }
    const broker = this.#broker;
    this.#broker = undefined;
    const inbox = this.#inbox;
    this.#inbox = undefined;
    const ownedIds = [...this.#tracked.keys()];
    const ackIds = [...new Set([...this.#pendingAcks, ...this.#notices.flatMap((item) => item.eventId === undefined ? [] : [item.eventId])])];
    this.#tracked.clear();
    this.#known.clear();
    this.#notices = [];
    this.#pendingAcks.clear();
    this.#eventsCursor = 0;
    this.#eventsGeneration = -1;
    const stopping = broker?.stop((session, signal) => cancelJarvisWork(session, ownedIds, ackIds, signal)) ?? Promise.resolve(true);
    this.#retiring = (async () => {
      await Promise.allSettled([this.#retiring, this.#work, inbox?.stop(reason)]);
      const ok = await stopping.catch(() => false);
      if (!ok) {
        this.#diag.failures++;
        this.#options.terminal.line("Jarvis Timer cleanup was incomplete; some timers or acknowledgements may have an unknown state.");
      }
    })();
    return this.#retiring;
  }
}

async function cancelJarvisWork(
  session: LocalActionsSession,
  ownedIds: readonly string[],
  ackIds: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  if (ackIds.length > 0) {
    for (let index = 0; index < ackIds.length; index += 32) {
      const ids = ackIds.slice(index, index + 32);
      const ack = await session.call("timer.ack", { contract: "jarvis.local-actions/1", eventIds: ids }, signal);
      if (ack.kind !== "receipt" || !ack.receipt.accepted || !Number.isSafeInteger(ack.receipt["acknowledged"])) {
        throw new Error("ack_failed");
      }
    }
  }
  for (const id of ownedIds) {
    if (signal.aborted) throw new Error("aborted");
    const status = await session.call("timer.status", { contract: "jarvis.local-actions/1", timerId: id }, signal);
    if (status.kind !== "receipt" || status.receipt.action !== "timer.status" || status.receipt["timerId"] !== id || !status.receipt.accepted) {
      throw new Error("status_failed");
    }
    const row = parseTimer(status.receipt["timer"]);
    if (row?.id !== id) throw new Error("status_invalid");
    if (row.status !== "pending") continue;
    const key = `jarvis-retire-${id}-${randomUUID()}`;
    const cancelled = await session.call("timer.cancel", { contract: "jarvis.local-actions/1", timerId: id, idempotencyKey: key }, signal);
    if (cancelled.kind !== "receipt" || cancelled.receipt.action !== "timer.cancel") throw new Error("cancel_unknown");
    if (cancelled.receipt.accepted) {
      const after = parseTimer(cancelled.receipt["timer"]);
      if (after?.id !== id || cancelled.receipt.idempotencyKey !== key || cancelled.receipt["timerId"] !== id || after.status !== "cancelled") {
        throw new Error("cancel_invalid");
      }
      continue;
    }
    if (cancelled.receipt["timerId"] !== id || cancelled.receipt.code !== "already_completed") throw new Error("cancel_refused");
  }
}

function isAborted(signal?: AbortSignal): boolean { return signal?.aborted === true; }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRows(value: unknown): TimerRow[] | null {
  if (!Array.isArray(value) || value.length > PAGE_LIMIT) return null;
  const rows: TimerRow[] = [];
  for (const item of value) {
    const row = parseTimer(item);
    if (row === null) return null;
    rows.push(row);
  }
  return rows;
}

function parseTimer(value: unknown): TimerRow | null {
  if (!isRecord(value)) return null;
  const id = value["id"];
  const seconds = value["seconds"];
  const alarm = value["alarm"];
  const sound = value["sound"];
  const status = value["status"];
  const remaining = value["remainingSeconds"];
  const title = value["title"];
  if (typeof id !== "string" || !/^timer-[a-f0-9]{32}$/u.test(id)) return null;
  if (typeof seconds !== "string" || parseTimerSeconds(seconds) !== seconds) return null;
  if (alarm !== "on" && alarm !== "off") return null;
  if (sound !== "chime" && sound !== "bell" && sound !== "off") return null;
  if (status !== "pending" && status !== "elapsed" && status !== "cancelled") return null;
  if (title !== null && title !== undefined && (typeof title !== "string" || title.length === 0 || title.length > 80 || /[\p{Cc}\p{Cf}]/u.test(title))) return null;
  if (remaining !== null && remaining !== undefined && (!Number.isSafeInteger(remaining) || (remaining as number) < 0)) return null;
  return {
    id, title: typeof title === "string" ? title : null, seconds, alarm, sound, status,
    remainingSeconds: typeof remaining === "number" ? remaining : null,
    ...(typeof value["elapsedAt"] === "string" ? { elapsedAt: value["elapsedAt"] } : {}),
    ...(typeof value["cancelledAt"] === "string" ? { cancelledAt: value["cancelledAt"] } : {}),
  };
}

function parseEventTimer(event: LocalEvent): TimerRow | null {
  const timerId = event["timerId"];
  const seconds = event["seconds"];
  const title = event["title"];
  const alarm = event["alarm"] === "off" ? "off" : event["alarm"] === "on" ? "on" : null;
  const sound = event["sound"] === "bell" ? "bell" : event["sound"] === "chime" ? "chime" : event["sound"] === "off" ? "off" : null;
  const eventId = event.eventId;
  if (typeof timerId !== "string" || typeof seconds !== "string" || parseTimerSeconds(seconds) !== seconds || alarm === null || sound === null) return null;
  return {
    id: timerId,
    title: typeof title === "string" && title.length > 0 && title.length <= 80 ? title : null,
    seconds, alarm, sound, status: "elapsed", remainingSeconds: null,
    ...(typeof event.at === "string" && eventId.length > 0 ? { elapsedAt: event.at } : {}),
  };
}

function parseEvent(value: Record<string, unknown>): LocalEvent | null {
  if (typeof value["contract"] !== "string" || typeof value["eventId"] !== "string" || value["eventId"].length === 0 ||
      typeof value["action"] !== "string" || typeof value["state"] !== "string" || typeof value["at"] !== "string") return null;
  return value as LocalEvent;
}

function matchTimers(rows: readonly TimerRow[], target: string): TimerRow[] {
  const wanted = target.trim().toLowerCase().replace(/\s+/gu, " ");
  if (wanted.length === 0) return [];
  const exact = rows.filter((row) => (row.title ?? "").toLowerCase() === wanted);
  if (exact.length > 0) return exact;
  const tokens = wanted.split(" ").filter(Boolean);
  return rows.filter((row) => {
    const title = (row.title ?? "").toLowerCase();
    return title.length > 0 && tokens.every((token) => title.split(/[^a-z0-9]+/u).includes(token));
  });
}

function safeReason(code: string): string {
  switch (code) {
    case "busy": return "too many timers are already pending";
    case "idempotency_conflict": return "the request key was already used differently";
    case "invalid_request": return "the request was invalid";
    case "already_completed": return "the timer already finished";
    case "not_found": return "no such timer";
    case "unsupported_contract": return "the module contract version is unsupported";
    default: return "the module refused it";
  }
}

function durationText(seconds: string): string { return `${seconds} second${seconds === "1" ? "" : "s"}`; }
