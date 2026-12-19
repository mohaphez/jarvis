import { randomUUID } from "node:crypto";

import { IndependentJobRunner, INDEPENDENT_JOB_LIMITS, JOB_LIMITS, RUN_NOTICE, type IndependentInbox, type IndependentToolEvent, type IndependentIntent } from "@jarvis/agents";
import type { ConversationActionRequest } from "@jarvis/conversation";
import { ModuleStore } from "@jarvis/modules";
import { timerStatusText, type ClientActionResult, type TimerStatus } from "@jarvis/providers";
import { remainingCue, type TimerCue } from "@jarvis/voice";
import type { ProfileOwnership } from "@jarvis/security";

import type { DesktopJobs } from "../desktop-jobs.js";
import { JobNotices } from "../job-notices.js";
import { approvalQuestion, type JobsTerminal, type JobQuestion } from "../owner-jobs.js";
import { parseSpokenTimerProposal } from "../spoken-action.js";
import { parseTimerProposal, parseTimerSeconds } from "./proposal.js";
import { openReviewedTimer, REVIEWED_TIMER, type ReviewedTimerSource } from "./source.js";

interface Operation {
  readonly operationId: string;
  readonly requestId: string;
  readonly seconds: string;
  readonly expiresAt: number;
  readonly approvalExpiresAt: number;
  readonly abort: AbortController;
  readonly pending: AbortController;
  readonly origin: symbol | null;
  readonly handsFree: boolean;
  readonly outcome: ((event: string) => void) | undefined;
  readonly resolve: (result: ClientActionResult) => void;
  source: ReviewedTimerSource | undefined;
  runner: IndependentJobRunner | undefined;
  job: string | undefined;
  granted: boolean;
  startedAt?: number;
  alerts: boolean;
  startCuePending: boolean;
  startCueDueAt: number;
  saved: boolean;
  finished: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  approvalTimer: ReturnType<typeof setTimeout> | undefined;
}

interface TimerOwnerOptions {
  readonly ownership: ProfileOwnership;
  readonly profilePath: string;
  readonly storePath: string;
  readonly desktop: DesktopJobs;
  readonly terminal: JobsTerminal;
}

/** How long a verified local Timer cue waits for a hosted reply before its bounded fallback. */
const LOCAL_CUE_FALLBACK_MS = 600;

/** One operation source at a time; the same lease alternates between execution and source-free history. */
export class TimerOwner {
  readonly #options: TimerOwnerOptions;
  #operation: Operation | undefined;
  #inbox: IndependentInbox | undefined;
  #opening: Promise<IndependentInbox> | undefined;
  #draining: Promise<void> = Promise.resolve();
  #work: Promise<void> = Promise.resolve();
  #notices: JobNotices | undefined;
  #closed = false;
  #generation = 0;
  #seenSession: number | undefined;
  #seenDelegations = new Set<string>();
  #lastVoiceState: "idle" | "elapsed" | "unknown" = "idle";
  #reply: { signal: AbortSignal; expires: number; kind: "status" | "refused" | "ambiguous" | "clarify-duration" | "clarify-unit"; dueAt: number } | undefined;
  #noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Numeric lifecycle counters only: no transcript, arguments, ids or result text. */
  readonly #diag = {
    requests: 0,
    clarifications: 0,
    dispatches: 0,
    starts: 0,
    settled: 0,
    cancelled: 0,
    failures: 0,
    refusals: 0,
    deliveryAttempts: 0,
    deliveryAccepted: 0,
    deliveryRefused: 0,
    lastStage: 0,
    lastRefusal: 0,
  };

  constructor(options: TimerOwnerOptions) { this.#options = options; }

  diagnostics(): Readonly<Record<string, number>> { return Object.freeze({ ...this.#diag }); }

  async supportsVoiceActions(): Promise<boolean> {
    try { return !this.#closed && await this.#installation() !== null; }
    catch { return false; }
  }

  async #installation(): Promise<ModuleStore | null> {
    const opened = await ModuleStore.open(this.#options.storePath);
    if (!opened.ok) return null;
    const record = await opened.value.verify(REVIEWED_TIMER.id);
    return record.ok && record.value.status === "active" && record.value.id === REVIEWED_TIMER.id &&
      record.value.version === REVIEWED_TIMER.version && record.value.sha256 === REVIEWED_TIMER.sha256 &&
      record.value.capabilities.some((entry) => entry.capability.id === REVIEWED_TIMER.id && entry.capability.kind === "local" && entry.approved) ? opened.value : null;
  }

  invalidate(): void {
    this.#inbox?.invalidateDisclosure();
    this.#operation?.runner?.invalidateDisclosure();
    this.#notices?.stale();
  }

  turnChanged(): void { this.#notices?.stale(); }

  voiceStatus(): TimerStatus {
    const operation = this.#operation;
    if (!this.#timerAllowed("hands-free") || !this.#options.terminal.disclosable()) return { state: "unknown" };
    if (!operation?.handsFree) return { state: this.#lastVoiceState };
    if (!this.#current(operation)) return { state: "unknown" };
    if (operation.saved) return { state: "elapsed" };
    if (operation.finished) return { state: "unknown" };
    if (operation.startedAt === undefined) return { state: "pending" };
    const remainingSeconds = Math.ceil(Number(operation.seconds) - (performance.now() - operation.startedAt) / 1000);
    return remainingSeconds > 0 ? { state: "running", remainingSeconds } : { state: "pending" };
  }

  voiceReply(signal: AbortSignal, kind: "status" | "refused" | "ambiguous" | "clarify-duration" | "clarify-unit"): void {
    if (signal.aborted || !this.#timerAllowed("hands-free")) return;
    if (kind === "clarify-duration" || kind === "clarify-unit") this.#diag.clarifications++;
    const text = kind === "refused"
      ? "No new Timer started. Say a duration from 1 second through 24 hours, for example one minute."
      : kind === "ambiguous"
        ? "Timer not started because speech overlapped another reply. Please say the request again."
        : kind === "clarify-duration" ? "How long should the timer be? For example, one minute."
          : kind === "clarify-unit" ? "Seconds, minutes, or hours?" : timerStatusText(this.voiceStatus());
    const shown = this.#options.terminal.showPrivate([text]);
    if (shown !== "written") this.#options.terminal.line(text);
    const now = performance.now();
    const reply = { signal, kind, expires: now + 12_000, dueAt: now + LOCAL_CUE_FALLBACK_MS };
    // Revalidate after the private output attempt: withdrawal, output failure, mute or expiry
    // must not schedule audio later.
    if (!this.#replyDeliveryAllowed(reply)) return;
    this.#reply = reply;
    this.#scheduleNoticeTimer(LOCAL_CUE_FALLBACK_MS);
    this.noticeOpportunity();
  }

  /** Current authority, expiry and private-terminal policy for one already-shown reply. */
  #replyDeliveryAllowed(reply: { readonly signal: AbortSignal; readonly expires: number }): boolean {
    return !reply.signal.aborted && performance.now() < reply.expires &&
      this.#timerAllowed("hands-free") && this.#options.terminal.disclosable();
  }

  /** Current authority, expiry and private-terminal policy for one active operation. */
  #operationDeliveryAllowed(operation: Operation): boolean {
    return this.#current(operation) && !operation.abort.signal.aborted && Date.now() < operation.expiresAt &&
      this.#timerAllowed(operation.handsFree ? "hands-free" : "review") && this.#options.terminal.disclosable();
  }

  /** A safe pause, or a bounded local fallback when the hosted reply never starts. */
  #localPause(pause: { readonly conversation: symbol | null; readonly safe: boolean; readonly kind: string } | undefined, dueAt: number): boolean {
    if (pause?.conversation == null) return false;
    if (pause.safe) return true;
    if (performance.now() < dueAt) return false;
    return pause.kind === "unanswered" || pause.kind === "waiting" || pause.kind === "silent" || pause.kind === "cancelled";
  }

  #scheduleNoticeTimer(delayMs: number): void {
    if (this.#noticeTimer !== undefined) return;
    this.#noticeTimer = setTimeout(() => {
      this.#noticeTimer = undefined;
      this.noticeOpportunity();
    }, Math.max(0, delayMs));
    this.#noticeTimer.unref();
  }

  noticeOpportunity(): void {
    const operation = this.#operation;
    const terminal = this.#options.terminal;
    const pause = terminal.pause();
    const reply = this.#reply;
    if (reply !== undefined) {
      if (!this.#replyDeliveryAllowed(reply) || pause?.conversation == null) this.#reply = undefined;
      else if (this.#localPause(pause, reply.dueAt) && terminal.disclosable()) {
        this.#reply = undefined;
        const status = this.voiceStatus();
        const cue: TimerCue = reply.kind === "refused" || reply.kind === "ambiguous" ? "timer-refused"
          : reply.kind === "clarify-duration" ? "timer-ask-duration"
            : reply.kind === "clarify-unit" ? "timer-ask-unit"
              : status.state === "running" ? remainingCue(status.remainingSeconds) : `timer-${status.state}`;
        // Revalidate after status sampling and private output, immediately before audio submission.
        if (this.#replyDeliveryAllowed(reply) && terminal.disclosable()) {
          this.#diag.deliveryAttempts++;
          this.#diag.lastStage = 7;
          if (terminal.timerAlert?.(reply.signal, cue, true) !== true) {
            this.#diag.deliveryRefused++;
            this.#diag.lastRefusal = 7;
            terminal.line("Local Timer audio was unavailable; the question or status is shown here.");
          } else {
            this.#diag.deliveryAccepted++;
          }
        }
      } else if (performance.now() < reply.expires) {
        this.#scheduleNoticeTimer(Math.max(0, reply.dueAt - performance.now()));
      }
    }
    if (operation?.startCuePending) {
      if (operation.finished || pause?.conversation !== operation.origin || !this.#operationDeliveryAllowed(operation)) {
        operation.startCuePending = false;
      } else if (this.#localPause(pause, operation.startCueDueAt) && terminal.disclosable()) {
        operation.startCuePending = false;
        if (this.#operationDeliveryAllowed(operation) && terminal.disclosable()) {
          this.#diag.deliveryAttempts++;
          this.#diag.lastStage = 7;
          if (terminal.timerAlert?.(operation.abort.signal, "timer-started", true) !== true) {
            this.#diag.deliveryRefused++;
            this.#diag.lastRefusal = 7;
            terminal.line("Timer started, but local start audio was unavailable.");
          } else {
            this.#diag.deliveryAccepted++;
          }
        }
      } else if (performance.now() < operation.expiresAt) {
        this.#scheduleNoticeTimer(Math.max(0, operation.startCueDueAt - performance.now()));
      }
    }
    this.#notices?.schedule();
  }
  withdrawQuestion(): void {
    const operation = this.#operation;
    if (operation !== undefined && !operation.granted) {
      operation.pending.abort();
      void this.#retire("revoked");
    }
  }

  async history(): Promise<IndependentInbox | IndependentJobRunner> {
    await this.#draining;
    if (!this.#allowed()) throw new Error("history_unavailable");
    if (this.#operation?.runner !== undefined) return this.#operation.runner;
    if (this.#operation !== undefined && !this.#operation.finished) throw new Error("timer_preparing");
    if (this.#inbox !== undefined) return this.#inbox;
    if (this.#opening !== undefined) return this.#opening;
    const generation = this.#generation;
    this.#opening = (async () => {
      const inbox = await IndependentJobRunner.openInbox({
        ownership: this.#options.ownership, profilePath: this.#options.profilePath,
        isAllowed: () => this.#allowed(),
      });
      if (generation !== this.#generation || !this.#allowed() || this.#operation !== undefined) {
        await inbox.stop("revoked");
        throw new Error("history_withdrawn");
      }
      this.#inbox = inbox;
      return inbox;
    })();
    try { return await this.#opening; }
    finally { this.#opening = undefined; }
  }

  typed(text: string): void {
    const seconds = parseTimerProposal(text)?.seconds ?? null;
    if (seconds === null) {
      this.#options.terminal.line("Use timer <duration>, from 1 second through 24 hours, for example timer 2 minutes. This proposes a local action; it grants no permission.");
      return;
    }
    void this.#request(seconds).then((result) => {
      if (result.status === "confirmed") this.#options.terminal.line("The exact Timer completed and its result was saved. Playback is not confirmed.");
    });
  }

  cancelJob(job: string): boolean {
    const operation = this.#operation;
    if (operation?.job !== job || operation.finished) return false;
    operation.pending.abort();
    void this.#retire("revoked");
    return true;
  }

  localProposal(seconds: string, signal: AbortSignal, mode: "review" | "hands-free" = "review", outcome?: (event: string) => void): void {
    if (signal.aborted || parseTimerSeconds(seconds) !== seconds) return;
    void this.#request(seconds, signal, mode, outcome).then((result) => {
      if (mode !== "hands-free" || signal.aborted || !this.#options.terminal.disclosable()) return;
      if (result.status === "unavailable" || result.status === "denied") this.voiceReply(signal, "refused");
      else if (result.status === "indeterminate" && this.voiceStatus().state === "unknown") this.voiceReply(signal, "status");
    });
  }

  spoken(request: ConversationActionRequest): Promise<ClientActionResult> {
    const proposal = parseSpokenTimerProposal(request.input);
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
    return this.#request(proposal.seconds, request.signal);
  }

  #request(seconds: string, proposalSignal?: AbortSignal, mode: "review" | "hands-free" = "review", outcome?: (event: string) => void): Promise<ClientActionResult> {
    const terminal = this.#options.terminal;
    const origin = terminal.pause()?.conversation ?? null;
    this.#diag.requests++;
    this.#diag.lastStage = 1;
    if (mode === "hands-free" && (origin === null || proposalSignal?.aborted !== false)) {
      this.#diag.refusals++;
      this.#diag.lastRefusal = 2;
      return Promise.resolve({ status: "denied" });
    }
    const allowed = this.#timerAllowed(mode);
    if (!allowed || !terminal.disclosable() || (this.#operation !== undefined && !this.#operation.finished)) {
      this.#diag.refusals++;
      this.#diag.lastRefusal = !allowed ? 2 : 3;
      outcome?.("Timer not started.");
      terminal.line(!allowed ? `Timer not started. ${this.#options.desktop.guidance()}` : "A Timer or question is already active. Nothing new was started.");
      return Promise.resolve({ status: "unavailable" });
    }
    this.#reply = undefined;
    this.#lastVoiceState = "idle";
    const previous = this.#retire("revoked");
    let settle: (result: ClientActionResult) => void = () => undefined;
    const result = new Promise<ClientActionResult>((resolve) => { settle = resolve; });
    let resolved = false;
    const approvalExpiresAt = Date.now() + JOB_LIMITS.maxTimeoutMs;
    const operation: Operation = {
      operationId: randomUUID(), requestId: randomUUID(), seconds,
      expiresAt: approvalExpiresAt + Number(seconds) * 1000, approvalExpiresAt,
      abort: new AbortController(), pending: new AbortController(), origin, handsFree: mode === "hands-free", outcome,
      source: undefined, runner: undefined, job: undefined, granted: false, alerts: false, startCuePending: false, startCueDueAt: 0, saved: false, finished: false, timer: undefined, approvalTimer: undefined,
      resolve: (value) => {
        if (resolved) return;
        resolved = true;
        if (!operation.granted && value.status !== "confirmed") outcome?.("Timer not started.");
        proposalSignal?.removeEventListener("abort", withdrawn);
        settle(value);
      },
    };
    const withdrawn = (): void => {
      if (!operation.granted) {
        operation.pending.abort();
        if (this.#operation === operation) void this.#retire("revoked");
      }
      operation.resolve({ status: operation.granted ? "indeterminate" : "denied" });
    };
    this.#operation = operation;
    operation.approvalTimer = setTimeout(() => {
      if (!operation.granted && this.#operation === operation) void this.#retire("revoked");
    }, JOB_LIMITS.maxTimeoutMs);
    operation.timer = setTimeout(() => {
      operation.resolve({ status: operation.granted ? "indeterminate" : "denied" });
      if (this.#operation === operation) void this.#retire("revoked");
    }, Math.max(0, operation.expiresAt - Date.now()));
    proposalSignal?.addEventListener("abort", withdrawn, { once: true });
    if (proposalSignal?.aborted === true) withdrawn();
    this.#work = this.#prepare(operation, previous).catch(() => {
      operation.resolve({ status: operation.granted ? "indeterminate" : "unavailable" });
      terminal.line("Timer preparation or storage failed. Nothing is retried; inspect jobs for any existing claim.");
      if (this.#operation === operation) void this.#retire("revoked");
    }).finally(() => {
      if (operation.runner === undefined && this.#operation === operation) void this.#retire("revoked");
    });
    return result;
  }

  async #prepare(operation: Operation, previous: Promise<void>): Promise<void> {
    await previous;
    if (!this.#pending(operation)) return;
    const terminal = this.#options.terminal;
    this.#diag.lastStage = 2;
    const store = await this.#installation();
    if (!this.#pending(operation)) return;
    if (store === null) {
      this.#diag.failures++;
      this.#diag.lastRefusal = 1;
      terminal.line("Timer is missing, disabled, unapproved or changed. Quit and use jarvis modules status timer to review the installed version and digest. Nothing was launched.");
      operation.resolve({ status: "unavailable" });
      return;
    }
    if (!operation.handsFree && (!(await terminal.confirm(DISCOVERY, AbortSignal.any([operation.abort.signal, operation.pending.signal]))) || !this.#pending(operation))) {
      operation.resolve({ status: "denied" });
      return;
    }
    const prepared = await openReviewedTimer({
      store, signal: operation.abort.signal, lifetimeMs: Math.max(1, operation.expiresAt - Date.now()),
      isAllowed: () => this.#current(operation) && (operation.granted || !operation.pending.signal.aborted),
      onStarted: (event) => {
        if (event.total === Number(operation.seconds)) operation.runner?.toolStarted(operation.requestId, event);
      },
    });
    if (!prepared.ok) {
      this.#diag.failures++;
      this.#diag.lastRefusal = 4;
      terminal.line(`Reviewed Timer is unavailable [${prepared.code}]. Check the reviewed installation and Linux sandbox; nothing is retried.`);
      operation.resolve({ status: "unavailable" });
      return;
    }
    operation.source = prepared.source;
    if (!this.#pending(operation)) { await prepared.source.close(); return; }
    const runner = await IndependentJobRunner.open({
      ownership: this.#options.ownership, profilePath: this.#options.profilePath, tool: prepared.source.tool,
      onToolEvent: (event) => { this.#toolEvent(operation, event); },
      approval: {
        isAllowed: () => this.#current(operation) && (operation.granted || !operation.pending.signal.aborted),
        approve: async (intent, signal) => {
          let approved = false;
          try { approved = await this.#approve(operation, intent, signal); return approved; }
          finally {
            if (!approved) {
              operation.resolve({ status: "denied" });
              if (this.#operation === operation) void this.#retire("revoked");
            }
          }
        },
      },
    });
    if (!this.#pending(operation)) { await runner.stop("revoked"); return; }
    operation.runner = runner;
    this.#notices = new JobNotices(runner, () => ({
      optedIn: () => this.#current(operation) && operation.saved && operation.alerts && Date.now() < operation.expiresAt,
      offline: () => operation.alerts,
    }), {
      allowed: () => this.#current(operation), pause: () => terminal.pause(),
      disclosable: () => terminal.disclosable(), drained: () => terminal.drained(250),
      accepts: (entry) => entry.job === operation.job && entry.state === "succeeded",
      show: (text) => {
        if (!this.#current(operation) || !operation.alerts || !operation.saved || Date.now() >= operation.expiresAt || !terminal.disclosable() || terminal.pause()?.safe !== true) return "refused";
        const shown = terminal.showPrivate([operation.handsFree ? "Timer finished." : text]);
        // Revalidate expiry, current authority and privacy after showPrivate, including after a
        // partial/refused write or a withdrawal during the output attempt.
        if (!this.#operationDeliveryAllowed(operation) || !operation.finished || terminal.pause()?.safe !== true) {
          this.#diag.deliveryRefused++;
          this.#diag.lastRefusal = 7;
          return shown;
        }
        this.#diag.deliveryAttempts++;
        this.#diag.lastStage = 7;
        const accepted = terminal.timerAlert?.(operation.abort.signal, operation.handsFree ? "timer-complete" : "timer-expired");
        if (accepted !== true) {
          this.#diag.deliveryRefused++;
          this.#diag.lastRefusal = 7;
          terminal.line("Timer finished, but local audio was unavailable.");
        } else {
          this.#diag.deliveryAccepted++;
        }
        void this.#releaseRunner(operation);
        return shown;
      },
    });
    const started = runner.start({
      requestId: operation.requestId, operationId: operation.operationId, label: "timer", inputs: { seconds: operation.seconds },
      expiresAt: operation.expiresAt, retention: { contentMs: INDEPENDENT_JOB_LIMITS.maxContentMs, metadataMs: INDEPENDENT_JOB_LIMITS.maxMetadataMs },
      limits: { timeoutMs: Number(operation.seconds) * 1000 + JOB_LIMITS.maxTimeoutMs, operations: 1, resultBytes: 1024 },
    }, operation.handsFree ? RUN_NOTICE : operation.origin ?? undefined);
    if (!started.ok) {
      this.#diag.failures++;
      this.#diag.lastRefusal = 4;
      terminal.line(`Timer reservation refused [${started.reason}]. Nothing was dispatched and nothing is retried. Use jobs to inspect existing history.`);
      operation.resolve({ status: "unavailable" });
      if (this.#operation === operation) void this.#retire("revoked");
      return;
    }
    operation.job = started.job.job;
  }

  async #approve(operation: Operation, intent: IndependentIntent, runnerSignal: AbortSignal): Promise<boolean> {
    const source = operation.source;
    if (source === undefined || !this.#pending(operation) || intent.operationId !== operation.operationId || intent.requestId !== operation.requestId ||
        intent.inputs["seconds"] !== operation.seconds || intent.expiresAt !== operation.expiresAt) return false;
    const terminal = this.#options.terminal;
    const signal = AbortSignal.any([runnerSignal, operation.abort.signal, operation.pending.signal]);
    const question = approvalQuestion(intent, { kind: "tool", tool: source.tool, inputs: { seconds: operation.seconds }, purpose: "timer" });
    if (question === null) return false;
    if (operation.handsFree) operation.alerts = true;
    else if (!(await this.#review(operation, question, signal))) return false;
    const verified = await source.reverify();
    if (!verified || !this.#pending(operation) || wasAborted(signal) ||
        !terminal.disclosable() || source.status !== "ready" || operation.expiresAt - Date.now() <= Number(operation.seconds) * 1000 + 1000) {
      terminal.line("The exact Timer approval expired or could not be verified with enough time left. Nothing was dispatched.");
      operation.resolve({ status: "denied" });
      return false;
    }
    operation.granted = true;
    this.#diag.dispatches++;
    this.#diag.lastStage = 4;
    if (operation.handsFree) this.#lastVoiceState = "unknown";
    clearTimeout(operation.approvalTimer);
    if (!operation.handsFree) terminal.line("Approved once for this Timer. The runner must save its claim before dispatch; completion is still pending.");
    return true;
  }

  async #review(operation: Operation, question: JobQuestion, signal: AbortSignal): Promise<boolean> {
    const terminal = this.#options.terminal;
    const exact: JobQuestion = {
      ...question,
      lines: [...question.lines.slice(0, -1), `  Countdown: exactly ${operation.seconds} seconds. This approval never sends speech to the module.`,
        `  Operation identity: ${operation.operationId}. This approval cannot transfer to another operation.`,
        "  Alerts are off unless separately chosen next. A generic notice and one nonverbal cue may be attempted at a safe pause, including after voice closes."],
      accepted: "Choice recorded. Timer verification and a separate alert choice are still pending; nothing is confirmed complete.",
    };
    if (!(await terminal.confirm(exact, signal)) || !this.#pending(operation)) { operation.resolve({ status: "denied" }); return false; }
    const choice = { silent: false };
    operation.alerts = await terminal.confirm({ ...ALERTS, alternative: { word: "silent", select: () => { choice.silent = true; } } }, signal);
    return (operation.alerts || choice.silent) && this.#pending(operation) && !signal.aborted;
  }

  #toolEvent(operation: Operation, event: IndependentToolEvent): void {
    if (!this.#current(operation) || !operation.granted || operation.finished || event.job !== operation.job ||
        event.requestId !== operation.requestId || event.operationId !== operation.operationId) return;
    const terminal = this.#options.terminal;
    if (event.kind === "started") {
      operation.startedAt = performance.now();
      this.#diag.starts++;
      this.#diag.lastStage = 5;
      const message = `Timer started for ${durationText(operation.seconds)}.`;
      operation.outcome?.(message);
      if (terminal.disclosable()) terminal.showPrivate([message]);
      operation.startCuePending = operation.handsFree;
      operation.startCueDueAt = performance.now() + LOCAL_CUE_FALLBACK_MS;
      if (operation.startCuePending) this.#scheduleNoticeTimer(LOCAL_CUE_FALLBACK_MS);
      this.noticeOpportunity();
      return;
    }
    operation.finished = true;
    operation.saved = event.state === "succeeded" && event.resultAvailable;
    this.#diag.lastStage = 6;
    if (operation.saved) {
      this.#diag.settled++;
      if (operation.handsFree) this.#lastVoiceState = "elapsed";
      operation.outcome?.(`Timer elapsed after ${durationText(operation.seconds)}.`);
      operation.resolve({ status: "confirmed" });
    } else {
      this.#diag.failures++;
      this.#diag.lastRefusal = 6;
      const message = "Timer interrupted or not confirmed. No alarm scheduled.";
      operation.outcome?.(message);
      if (terminal.disclosable()) terminal.showPrivate([message]);
      operation.resolve({ status: "indeterminate" });
      void this.#releaseRunner(operation);
    }
    void operation.source?.close();
    if (operation.saved && !operation.alerts) void this.#releaseRunner(operation);
  }

  async #releaseRunner(operation: Operation): Promise<void> {
    const runner = operation.runner;
    operation.runner = undefined;
    if (runner !== undefined) await runner.stop("shutdown").catch(() => undefined);
  }

  #allowed(): boolean { return !this.#closed && this.#options.desktop.available(); }
  #timerAllowed(mode: "review" | "hands-free"): boolean {
    return mode === "hands-free" ? !this.#closed && this.#options.desktop.allowsVoice("timer") : this.#allowed();
  }
  #current(operation: Operation): boolean {
    return this.#operation === operation && !operation.abort.signal.aborted && this.#timerAllowed(operation.handsFree ? "hands-free" : "review");
  }
  #pending(operation: Operation): boolean {
    return this.#current(operation) && !operation.pending.signal.aborted && Date.now() < operation.approvalExpiresAt &&
      (!operation.handsFree || this.#options.terminal.pause()?.conversation === operation.origin);
  }

  revoke(reason: "locked" | "revoked" | "shutdown"): void {
    this.#reply = undefined;
    this.#clearNoticeTimer();
    this.#lastVoiceState = "idle";
    void this.#retire(reason);
  }
  async close(): Promise<void> {
    this.#closed = true;
    await this.#retire("shutdown");
    await this.#work;
    await this.#draining;
  }

  #clearNoticeTimer(): void {
    if (this.#noticeTimer !== undefined) {
      clearTimeout(this.#noticeTimer);
      this.#noticeTimer = undefined;
    }
  }

  #retire(reason: "locked" | "revoked" | "shutdown"): Promise<void> {
    this.invalidate();
    this.#generation++;
    this.#clearNoticeTimer();
    this.#notices?.close();
    this.#notices = undefined;
    const operation = this.#operation;
    this.#operation = undefined;
    const inbox = this.#inbox;
    this.#inbox = undefined;
    if (operation !== undefined) {
      if (operation.granted && !operation.finished) {
        this.#diag.cancelled++;
        operation.outcome?.("Timer stopped or interrupted. Completion unconfirmed.");
      }
      operation.abort.abort();
      operation.pending.abort();
      clearTimeout(operation.timer);
      clearTimeout(operation.approvalTimer);
      operation.resolve({ status: operation.granted ? "indeterminate" : "denied" });
    }
    const opening = this.#opening;
    this.#draining = Promise.allSettled([this.#draining, this.#work, opening, inbox?.stop(reason), operation?.runner?.stop(reason), operation?.source?.close()]).then(() => undefined);
    return this.#draining;
  }
}

function wasAborted(signal: AbortSignal): boolean { return signal.aborted; }

function durationText(seconds: string): string { return `${seconds} second${seconds === "1" ? "" : "s"}`; }

const DISCOVERY: JobQuestion = {
  lines: ["Discover the installed reviewed Timer in the Linux sandbox once?", "This starts a bounded local MCP process to check its tool schema. It does not start a countdown.",
    `Only the reviewed Timer ${REVIEWED_TIMER.version}, local timer capability and fixed fingerprint are accepted. No network, provider, account or paid operation is requested.`,
    "A separate question shows the exact countdown, operation, limits and retention. Quit, lock or withdrawal closes discovery."],
  prompt: "Type discover to check this Timer; anything else declines [decline]: ", word: "discover",
  accepted: "Discovery selected. Countdown permission is still absent.", declined: "Discovery declined. No countdown was started.", withdrawn: "Timer discovery was withdrawn. No countdown was approved.",
};

const ALERTS: JobQuestion = {
  lines: ["Allow a generic local notice and one nonverbal Timer cue for this operation only?", "They may be attempted at a fresh safe pause, including after the conversation ends, while Jarvis remains open and unlocked.",
    "No module text is spoken or sent to the model. Playback cannot be confirmed and is never retried. This choice is not saved across runs.",
    "Choose silent with the fresh code to keep alerts off and continue. An unknown answer, timeout, failed display or withdrawal cancels the countdown approval. Stop or mute withdraws pending approval; quit cancels all jobs."],
  prompt: "Type alerts to allow both; anything else keeps alerts off [off]: ", word: "alerts",
  accepted: "Alerts selected for this operation only, subject to fresh safety checks.", declined: "Alerts remain off for this Timer.", withdrawn: "The alert question was withdrawn. Nothing was approved.",
};
