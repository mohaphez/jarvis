import { randomUUID } from "node:crypto";

import {
  INDEPENDENT_JOB_LIMITS,
  JOB_LIMITS,
  IndependentJobError,
  IndependentJobRunner,
  isReconcilable,
  type IndependentEvidenceSource,
  type IndependentInboxEntry,
  type IndependentInbox,
  type IndependentInboxLookup,
  type IndependentInboxQuery,
  type IndependentIntent,
  type IndependentLocalAdapter,
  type IndependentReconcileOutcome,
  type IndependentRetainedResult,
  type IndependentStart,
  type IndependentToolSource,
} from "@jarvis/agents";
import type { ConversationActionRequest, ConversationPause } from "@jarvis/conversation";
import type { ClientActionResult, TimerStatus } from "@jarvis/providers";
import type { ProfileOwnership } from "@jarvis/security";
import type { TimerCue } from "@jarvis/voice";

import { JobNotices } from "./job-notices.js";
import { DesktopJobs } from "./desktop-jobs.js";
import { TimerOwner } from "./timer/owner.js";
import { ReviewedAdapterOwner } from "./adapters/owner.js";
import { AgentOwner } from "./agent/owner.js";
import { REVIEWED_INSTALLED_ADAPTERS, selectReviewedAdapter } from "./adapters/registry.js";
import { parseSpokenTimerProposal } from "./spoken-action.js";
import { type DirectWrite, terminalSafe } from "./output.js";
import type { JobHostChange, TrustedJobHost, TrustedJobNotices } from "./ports.js";

/**
 * The only proposal this CLI makes: the host's one fixed source, once, with the host's fixed
 * inputs (none for an adapter), so nothing typed reaches it. Retention is explicit and shown
 * before approval.
 */
const LOOKUP = Object.freeze({
  label: "lookup",
  runMs: JOB_LIMITS.maxTimeoutMs,
  contentMs: 24 * 60 * 60 * 1000,
  metadataMs: INDEPENDENT_JOB_LIMITS.maxMetadataMs,
  resultBytes: 1024,
});
/** Rows a lookup shows; an exact `jobs status <job-id>` still finds a row beyond them. */
const VISIBLE_ROWS = 8;
/** Lines of one result shown; its bytes are already bounded by the runner. */
const RESULT_LINES = 64;
/** Longest wait for ordinary queued lines before the single private attempt. */
const SETTLE_MS = 250;
/** Longest identity, summary and argument text a proposal shows; longer text is refused, never cut. */
const SHOWN_CHARS = Object.freeze({ name: 128, summary: 512, arguments: 1024 });
const LIVE_STATES: ReadonlySet<IndependentInboxEntry["state"]> = new Set(["approving", "claimed"]);
const HOUR_MS = 60 * 60 * 1000;

/** Lifecycle of the one lazily opened runner under this process's profile lease. */
type Phase = "dormant" | "opening" | "open" | "stopping" | "closed";

/**
 * The host's one source and the inputs every job proposes, read once from the host. Every
 * runner opens with this source, and `jobs submit` proposes exactly these inputs.
 */
type JobSource =
  | { readonly kind: "adapter"; readonly adapter: IndependentLocalAdapter; readonly inputs: Readonly<Record<string, string>> }
  | { readonly kind: "tool"; readonly tool: IndependentToolSource; readonly inputs: Readonly<Record<string, string>>; readonly purpose?: "timer" };

const NO_INPUTS: Readonly<Record<string, string>> = Object.freeze({});

/** The single grammar: `help` and dispatch both read this table. */
const GRAMMAR = {
  "": { usage: "jobs", args: 0, text: "List this profile's jobs: metadata only." },
  status: { usage: "jobs status <job-id>", args: 1, text: "One job's state, source, dates and result availability." },
  topic: { usage: "jobs topic <label>", args: 1, text: "Jobs whose short label contains this code." },
  day: { usage: "jobs day today|yesterday|YYYY-MM-DD", args: 1, text: "Jobs created on that local calendar day." },
  read: { usage: "jobs read <result-id>", args: 1, text: "Show one kept result here after you confirm. Never spoken." },
  cancel: { usage: "jobs cancel <job-id>", args: 1, text: "Cancel a job awaiting approval or running, after you confirm." },
  delete: { usage: "jobs delete <job-id>", args: 1, text: "Delete a job's kept result after you confirm." },
  reconcile: {
    usage: "jobs reconcile <job-id>",
    args: 1,
    text: "Ask the host's status record what happened to an unknown job, after you confirm. Never reruns it.",
  },
  submit: { usage: "jobs submit", args: 0, text: "Propose the host's fixed local lookup. It runs only if you approve it." },
  help: { usage: "jobs help", args: 0, text: "Show these commands." },
} as const;

type JobVerb = keyof typeof GRAMMAR;

interface JobsRequest {
  readonly verb: JobVerb;
  readonly argument: string;
}

export const JOB_TEXT = {
  duringQuestion: "That jobs command was not run: a question is open. Answer it after the prompt reappears, then type the command again.",
  unsupported:
    "Jobs are not available in this Jarvis. They require a writable terminal and a trusted host that confirms this computer is unlocked and not private. Nothing was read or started.",
  waitForQuestion: "Jobs commands wait until no question is open and the microphone is not muted. Nothing was read or started.",
  busy: "Another jobs command is still running. Nothing new was started.",
  unavailable: "Jobs are unavailable now: the trusted host reports a locked, revoked or private state, or cannot be checked. Nothing was read or started.",
  closed: "Jobs are off for the rest of this run. Nothing was read or started.",
  withheld: "Nothing was shown: the state changed while the job information was being prepared. Type the command again.",
  withdrawn: "That confirmation is no longer valid. Type the jobs command again.",
  unshowable: "The job proposal could not be shown exactly and completely, so it was not approved. Nothing was run.",
  notShown: "Nothing was shown: the terminal was not ready for private output. Type the command again.",
  partial: "The private output was interrupted; the rest was not shown. Type the command again to see all of it.",
  noResult: "No kept result with that ID in this profile. It may have expired or been deleted; nothing was rerun.",
  noJob: "No job with that ID in this profile. Nothing was changed.",
  notLive: "That job is not awaiting approval or running. Nothing was changed.",
  cancelled: "The job was cancelled. If it had already been sent, its outcome stays unknown and it is never retried.",
  notCancelled: "The job had already ended. Nothing was changed.",
  deleted: "The job's kept result was deleted. Minimal metadata remains until it expires so the job is never repeated.",
  notDeleted: "Nothing was deleted: this profile has no saved record for that job, or the change could not be saved.",
  noCheck: "This Jarvis cannot check unknown jobs: the trusted host has no status record. Nothing was read or changed.",
  notUnknown: "That job's outcome is not unknown, or it is still running. Nothing was checked or changed.",
  checkStopped: "The check was stopped: access, the microphone, a question or Jarvis changed. The job stays unknown; nothing was saved.",
  invalid: "That argument is not valid. Type jobs help.",
  storageBusy: "Job storage is busy. Try again shortly.",
  storage: "Job storage could not be read or saved. Nothing was rerun or reset; conversation is unaffected.",
  failed: "That jobs command failed. Nothing was rerun; conversation is unaffected.",
} as const;

const OPEN_FAILURE: Readonly<Record<IndependentJobError["code"], string>> = {
  invalid: "The trusted job host supplied an invalid, incomplete or ambiguous job source, so jobs stay off. Nothing was started.",
  ownership: "Jobs need this Jarvis to keep owning the profile. Nothing was started.",
  corrupt: "Saved jobs are unreadable, so jobs stay off. The file was left unchanged; conversation is unaffected.",
  storage: JOB_TEXT.storage,
  busy: JOB_TEXT.storageBusy,
  closed: JOB_TEXT.unavailable,
};

const START_REFUSAL: Readonly<Record<Extract<IndependentStart, { ok: false }>["reason"], string>> = {
  invalid: "The job proposal was rejected as invalid. Nothing was run.",
  closed: JOB_TEXT.unavailable,
  capacity: "Too many jobs are open or kept. Cancel or delete one first. Nothing was run.",
  conflict: "That job already exists. Nothing new was run.",
  reconcile_required: "An earlier job has an unknown outcome, so new jobs stay blocked. Nothing was run.",
  denied: "Jobs are not permitted now. Check that the host allows access and the lookup is still available. Nothing was run.",
  reentrant: JOB_TEXT.busy,
};

/** What a blocked `jobs submit` can do next, by whether the host can check unknown jobs. */
const BLOCKED_NEXT = {
  check: "Find it with jobs, then check it with jobs reconcile <job-id>. Jarvis never runs it again.",
  none: "This Jarvis cannot check it, and never runs it again.",
  sealed: "An unknown job's record expired before its outcome was known, so jobs stay blocked in this profile. It cannot be checked or reset here.",
} as const;

/** `jobs reconcile` outcomes. Only `succeeded` and `failed` saved anything. */
const RECONCILE_TEXT: Readonly<Record<IndependentReconcileOutcome, string>> = {
  succeeded: "The host's status record confirms the job finished. It is now recorded as finished, with no result text. Nothing was rerun.",
  failed: "The host's status record confirms the job failed. It is now recorded as failed; jobs status <job-id> shows the reason code. Nothing was rerun.",
  unsupported: "The host's status record cannot check jobs of this adapter or version. The job stays unknown.",
  ineligible: JOB_TEXT.notUnknown,
  sealed: BLOCKED_NEXT.sealed,
  busy: "That job is already being checked, or too many checks are open. Nothing was changed; try again later.",
  unknown: "The host's status record does not know what happened. The job stays unknown and is never rerun.",
  unavailable: "The host's status record gave no usable answer in time, or one that did not match this job. The job stays unknown and is never rerun.",
  stopped: JOB_TEXT.checkStopped,
};

const STOP_REASON: Readonly<Record<Exclude<JobHostChange, "changed">, "locked" | "revoked" | "emergency_stop">> = {
  locked: "locked",
  revoked: "revoked",
  private: "revoked",
  emergency_stop: "emergency_stop",
};

/** A trusted confirmation question. Its text comes from this file only, never a result or model. */
export interface JobQuestion {
  readonly lines: readonly string[];
  readonly prompt: string;
  /** The single typed word that confirms; anything else declines. */
  readonly word: string;
  readonly accepted: string;
  readonly declined: string;
  readonly withdrawn: string;
  /** Production-only explicit negative choice; failure or withdrawal never selects it. */
  readonly alternative?: { readonly word: string; select(): void };
}

/** What the owner terminal lends the controller. */
export interface JobsTerminal {
  /** No question is open or being prepared, the microphone is not muted and Jarvis is not stopping. */
  disclosable(): boolean;
  /** An ordinary line, for text without job data. */
  line(text: string): void;
  /** Fresh typed confirmation through the owner's single question slot. */
  confirm(question: JobQuestion, signal: AbortSignal): Promise<boolean>;
  drained(ms: number): Promise<boolean>;
  /** One direct attempt for job data, never queued. */
  showPrivate(texts: readonly string[]): DirectWrite;
  /** The conversation host's in-process turn observation, once the host exists. */
  pause(): ConversationPause | undefined;
  timerAlert?(authority: AbortSignal, cue?: TimerCue, localFallback?: boolean): boolean;
  announceVoiceTimer?(authority: AbortSignal, cue: TimerCue): boolean;
}

export interface OwnerJobsOptions {
  readonly host: TrustedJobHost | undefined;
  /** The process's own profile lease and the exact profile spelling it is bound to. */
  readonly ownership: ProfileOwnership;
  readonly profilePath: string;
  readonly desktop?: { readonly authority: DesktopJobs; readonly storePath: string };
}

/** `jobs` with any arguments: a complete first word, any case or spacing. */
export function isJobsCommand(text: string): boolean {
  return words(text)[0] === "jobs";
}

/**
 * Terminal-only jobs for the profile owner. One runner opens lazily under the owner's lease
 * once the trusted host reports access, and stops before that lease is released.
 *
 * Every disclosure fact (host access, mute, open or pending questions, the runner lifecycle)
 * changes through `invalidate`, which also invalidates the runner's in-flight reads. A
 * command captures the revision before each wait and writes only if it is still current.
 */
export class OwnerJobs {
  readonly #host: TrustedJobHost | DesktopJobs | null;
  readonly #timer: TimerOwner | undefined;
  readonly #adapters = new Map<string, ReviewedAdapterOwner>();
  readonly #agent: AgentOwner | undefined;
  /** The host's source and fixed inputs, read once with the host; `null` when unusable. */
  readonly #source: JobSource | null;
  /** The host's optional status record, captured once with the host. */
  readonly #evidence: IndependentEvidenceSource | undefined;
  readonly #ownership: ProfileOwnership;
  readonly #profilePath: string;
  readonly #terminal: JobsTerminal;
  #phase: Phase = "dormant";
  #runner: IndependentJobRunner | null = null;
  #opening: Promise<IndependentJobRunner | IndependentJobError["code"]> | null = null;
  #stopping: Promise<void> | null = null;
  #closing: Promise<void> = Promise.resolve();
  /** Advanced when access ends: an open that finishes afterwards is stopped, never used. */
  #lifecycle = 0;
  #revision = 0;
  #emergency = false;
  #shutDown = false;
  /** `undefined` before first use, `null` when the host could not be subscribed. */
  #unsubscribe: (() => void) | null | undefined;
  #busy = false;
  /** Aborts open confirmations when access ends. */
  #questions = new AbortController();
  /** Automatic generic notices for the open runner, only when the host offers notice choices. */
  #notices: JobNotices | null = null;
  #lastDesktopGuidance: string | undefined;

  constructor(options: OwnerJobsOptions, terminal: JobsTerminal) {
    this.#host = options.host ?? options.desktop?.authority ?? null;
    this.#source = options.host === undefined ? null : selectSource(options.host);
    this.#evidence = options.host?.evidence;
    this.#ownership = options.ownership;
    this.#profilePath = options.profilePath;
    this.#terminal = terminal;
    if (options.host === undefined && options.desktop !== undefined) {
      this.#timer = new TimerOwner({ ...options, storePath: options.desktop.storePath, desktop: options.desktop.authority, terminal });
      for (const adapter of REVIEWED_INSTALLED_ADAPTERS) {
        this.#adapters.set(adapter.id, new ReviewedAdapterOwner({
          ...options, storePath: options.desktop.storePath, desktop: options.desktop.authority, terminal, adapter,
        }));
      }
      this.#agent = new AgentOwner({
        ownership: options.ownership, profilePath: options.profilePath,
        desktop: options.desktop.authority, terminal,
      });
      this.#subscribe();
    }
  }

  /** Help lines, only when a trusted host exists; `reconcile` only when it has a status record. */
  helpLines(): string[] {
    if (this.#host === null) {
      return [];
    }
    return Object.values(GRAMMAR)
      .filter((rule) => rule !== GRAMMAR.reconcile || this.#evidence !== undefined)
      .filter((rule) => this.#timer === undefined || rule !== GRAMMAR.submit)
      .map((rule) => `  ${rule.usage.padEnd(37)} ${rule.text}`);
  }

  guidance(): readonly string[] {
    return this.#host instanceof DesktopJobs ? [this.#host.guidance()] : [];
  }

  /** Show desktop guidance once per distinct current message, including startup transitions. */
  announceGuidance(): void {
    if (!(this.#host instanceof DesktopJobs)) return;
    this.#emitGuidance(this.#host.guidance());
  }

  #emitGuidance(text: string | undefined): void {
    if (text === undefined || text === this.#lastDesktopGuidance) return;
    this.#lastDesktopGuidance = text;
    this.#terminal.line(text);
  }

  timerStatus(): TimerStatus { return this.#timer?.voiceStatus() ?? { state: "unknown" }; }

  capabilityDiagnostics(): Readonly<Record<string, number>> {
    const diagnostics: Record<string, number> = { ...(this.#timer?.diagnostics() ?? {}) };
    for (const owner of this.#adapters.values()) Object.assign(diagnostics, owner.diagnostics());
    if (this.#agent !== undefined) Object.assign(diagnostics, this.#agent.diagnostics());
    return Object.freeze(diagnostics);
  }

  timerReply(signal: AbortSignal, kind: Parameters<TimerOwner["voiceReply"]>[1], session?: number): void {
    if (!this.#busy && this.#terminal.disclosable()) this.#timer?.voiceReply(signal, kind, session);
  }

  localProposal(seconds: string, signal: AbortSignal, mode: "review" | "hands-free", outcome?: (event: string) => void, title?: string): void {
    if (this.#busy || !this.#terminal.disclosable()) { this.#terminal.line(JOB_TEXT.busy); return; }
    this.#timer?.localProposal(seconds, signal, mode, outcome, title);
  }

  localTimerIntent(intent: Parameters<TimerOwner["localIntent"]>[0], signal: AbortSignal, mode: "review" | "hands-free", outcome?: (event: string) => void, session?: number): void {
    if (this.#busy || !this.#terminal.disclosable()) { this.#terminal.line(JOB_TEXT.busy); return; }
    this.#timer?.localIntent(intent, signal, mode, outcome, session);
  }

  timerTargetClarificationActive(): boolean { return this.#timer?.hasTargetClarification() === true; }

  answerTimerTarget(input: string, signal: AbortSignal, session: number, startedAt: number, speechStartedAt: number | undefined): boolean {
    if (this.#busy || !this.#terminal.disclosable()) return false;
    return this.#timer?.answerTargetClarification(input, signal, session, startedAt, speechStartedAt) === true;
  }

  timerCommand(text: string): void {
    if (this.#timer === undefined || this.#busy || !this.#terminal.disclosable()) {
      this.#terminal.line(this.#timer === undefined ? "Local Timer is unavailable in this host." : JOB_TEXT.busy);
      return;
    }
    this.#timer.typed(text);
  }

  adapterCommand(adapterId: string, fields: unknown): void {
    const owner = this.#adapters.get(adapterId);
    if (owner === undefined || this.#busy || !this.#terminal.disclosable()) {
      this.#terminal.line(owner === undefined ? "That local tool is unavailable in this host." : JOB_TEXT.busy);
      return;
    }
    owner.typed(fields);
  }

  localAdapterProposal(adapterId: string, fields: unknown, signal: AbortSignal, mode: "review" | "hands-free"): void {
    const owner = this.#adapters.get(adapterId);
    if (owner === undefined || this.#busy || !this.#terminal.disclosable()) return;
    owner.localProposal(fields, signal, mode);
  }

  agentCommand(text: string): void {
    if (this.#agent === undefined) {
      this.#terminal.line("Local agent delegation is unavailable in this host.");
      return;
    }
    void this.#agent.command(text);
  }

  clientAction(request: ConversationActionRequest): Promise<ClientActionResult> {
    if (this.#busy) return Promise.resolve({ status: "unavailable" });
    if (parseSpokenTimerProposal(request.input) !== null) {
      return this.#timer === undefined ? Promise.resolve({ status: "unavailable" }) : this.#timer.spoken(request);
    }
    const selected = selectReviewedAdapter(request.input);
    if (selected === null) return Promise.resolve({ status: "unavailable" });
    const owner = this.#adapters.get(selected.adapter.id);
    return owner === undefined ? Promise.resolve({ status: "unavailable" }) : owner.spoken(request, selected.fields);
  }

  async supportsVoiceActions(): Promise<boolean> {
    if (await this.#timer?.supportsVoiceActions() === true) return true;
    for (const owner of this.#adapters.values()) if (await owner.supportsVoiceActions()) return true;
    return false;
  }

  /** Call synchronously before any disclosure fact changes. No I/O. */
  invalidate(): void {
    this.#revision++;
    this.#runner?.invalidateDisclosure();
    this.#notices?.stale();
    this.#timer?.invalidate();
    for (const owner of this.#adapters.values()) owner.invalidate();
    this.#agent?.invalidate();
  }

  /** A conversation turn fact changed (speech, audio, waiting, check-in, control). No I/O. */
  turnChanged(): void {
    this.#notices?.stale();
    this.#timer?.turnChanged();
    for (const owner of this.#adapters.values()) owner.turnChanged();
    this.#agent?.invalidate();
  }

  /** A possible pause for a pending notice, after the owner showed an event. Coalesced, no I/O here. */
  noticeOpportunity(): void {
    this.#notices?.schedule();
    this.#timer?.noticeOpportunity();
  }

  withdrawQuestion(): void {
    this.#timer?.withdrawQuestion();
    for (const owner of this.#adapters.values()) owner.withdrawQuestion();
    this.#agent?.withdrawQuestion();
    const previous = this.#questions;
    this.#questions = new AbortController();
    previous.abort();
  }

  /** A typed `jobs` line while no question is open. */
  command(text: string): void {
    // The conversation a submission belongs to is fixed now, when it is typed, never later.
    const origin = this.#terminal.pause()?.conversation ?? null;
    void this.#command(text, origin).catch(() => {
      this.#terminal.line(JOB_TEXT.failed);
    });
  }

  /** Shutdown: end access at once; `closed` settles after the runner drained. Idempotent. */
  close(): void {
    if (this.#shutDown) {
      return;
    }
    this.#shutDown = true;
    this.#end();
    this.#phase = "closed";
    this.#closeNotices();
    try {
      this.#unsubscribe?.();
    } catch {
      // The host's own unsubscribe failure cannot keep jobs open.
    }
    this.#unsubscribe = null;
    const runner = this.#runner;
    this.#runner = null;
    const pending: Promise<unknown>[] = [this.#opening, this.#stopping, runner?.stop("shutdown")].flatMap((promise) =>
      promise === null || promise === undefined ? [] : [promise.catch(() => undefined)],
    );
    this.#closing = Promise.all([
      ...pending,
      this.#timer?.close(),
      ...Array.from(this.#adapters.values(), (owner) => owner.close()),
      this.#agent?.close(),
    ]).then(() => undefined);
  }

  get closed(): Promise<void> {
    return this.#closing;
  }

  async #command(text: string, origin: symbol | null): Promise<void> {
    if (this.#host === null) {
      this.#terminal.line(JOB_TEXT.unsupported);
      return;
    }
    const request = parseJobs(text);
    if (typeof request === "string") {
      this.#terminal.line(request);
      return;
    }
    if (request.verb === "help") {
      this.#terminal.line("Job commands (this terminal only):");
      for (const line of this.helpLines()) {
        this.#terminal.line(line);
      }
      return;
    }
    if (this.#busy) {
      this.#terminal.line(JOB_TEXT.busy);
      return;
    }
    if (request.verb === "reconcile" && this.#evidence === undefined) {
      this.#terminal.line(JOB_TEXT.noCheck);
      return;
    }
    if (!this.#terminal.disclosable()) {
      this.#terminal.line(JOB_TEXT.waitForQuestion);
      return;
    }
    this.#busy = true;
    let runner: IndependentJobRunner | IndependentInbox | null = null;
    try {
      const revision = this.#revision;
      const opened = await this.#ensure();
      if (typeof opened === "string") {
        this.#terminal.line(opened);
        return;
      }
      runner = opened;
      if (revision !== this.#revision || !this.#terminal.disclosable()) {
        this.#terminal.line(JOB_TEXT.withheld);
        return;
      }
      await this.#run(runner, request, origin);
    } catch (error) {
      this.#terminal.line(failureText(error));
      if (runner instanceof IndependentJobRunner && runner.snapshot().storageFault && this.#runner === runner) {
        // A faulted writer refuses everything; reopen later to inspect the actual durable state.
        this.#retire("revoked");
      }
    } finally {
      this.#busy = false;
      this.noticeOpportunity();
    }
  }

  async #run(runner: IndependentJobRunner | IndependentInbox, request: JobsRequest, origin: symbol | null): Promise<void> {
    const argument = request.argument;
    switch (request.verb) {
      case "":
        return this.#show(runner, {});
      case "status":
        return this.#show(runner, { job: argument });
      case "topic":
        return this.#show(runner, { topic: argument });
      case "day":
        return this.#show(runner, { day: argument, timeZone: localZone() });
      case "read":
        return this.#read(runner, argument);
      case "cancel":
      case "delete":
        return this.#change(runner, argument, request.verb);
      case "reconcile":
        return runner instanceof IndependentJobRunner ? this.#reconcile(runner, argument) : undefined;
      case "submit":
        if (this.#timer !== undefined || !(runner instanceof IndependentJobRunner)) this.#terminal.line("Use timer <seconds> to propose a reviewed Timer. History cannot execute work.");
        else this.#submit(runner, origin);
        return;
      case "help":
        return;
    }
  }

  /** The open runner, or the text explaining why there is none. Checks the host before any storage. */
  async #ensure(): Promise<IndependentJobRunner | IndependentInbox | string> {
    if (this.#stopping !== null) {
      await this.#stopping;
    }
    if (this.#phase === "closed" || this.#emergency) {
      return JOB_TEXT.closed;
    }
    if (!this.#subscribe() || !this.#available()) {
      return JOB_TEXT.unavailable;
    }
    if (this.#timer !== undefined) {
      const inbox = await this.#timer.history();
      this.#phase = "open";
      return inbox;
    }
    if (this.#runner !== null) {
      return this.#runner;
    }
    this.#opening ??= this.#open();
    const opened = await this.#opening;
    return typeof opened === "string" ? OPEN_FAILURE[opened] : opened;
  }

  /** Subscribe once, before the first open. A host that cannot be observed denies access. */
  #subscribe(): boolean {
    if (this.#unsubscribe === undefined) {
      try {
        const unsubscribe: unknown = this.#host?.subscribe((change) => {
          this.#hostChanged(change);
        });
        this.#unsubscribe = typeof unsubscribe === "function" ? (unsubscribe as () => void) : null;
      } catch {
        this.#unsubscribe = null;
      }
    }
    return this.#unsubscribe !== null;
  }

  async #open(): Promise<IndependentJobRunner | IndependentJobError["code"]> {
    const lifecycle = this.#lifecycle;
    const host = this.#host;
    const source = this.#source;
    this.#phase = "opening";
    try {
      if (host === null) {
        return "closed";
      }
      if (source === null) {
        return "invalid";
      }
      const runner = await IndependentJobRunner.open({
        ownership: this.#ownership,
        profilePath: this.#profilePath,
        ...(source.kind === "adapter" ? { adapter: source.adapter } : { tool: source.tool }),
        ...(this.#evidence === undefined ? {} : { evidence: this.#evidence }),
        approval: {
          isAllowed: () => this.#allowed(),
          approve: (intent, signal) => this.#approve(intent, signal),
        },
      });
      if (lifecycle !== this.#lifecycle) {
        // Access ended while opening: drain this late runner, never use it.
        await runner.stop(this.#shutDown ? "shutdown" : "revoked");
        return "closed";
      }
      this.#runner = runner;
      this.#phase = "open";
      this.#openNotices(runner, host as TrustedJobHost);
      return runner;
    } catch (error) {
      return error instanceof IndependentJobError ? error.code : "storage";
    } finally {
      this.#opening = null;
      if (this.#phase === "opening") {
        this.#phase = this.#emergency ? "closed" : "dormant";
      }
    }
  }

  #hostChanged(change: unknown): void {
    this.invalidate();
    if (this.#phase === "closed") {
      return;
    }
    if (change === "changed") {
      if (this.#host instanceof DesktopJobs && !this.#available()) {
        // This is a fixed desktop status line. Screen queues it behind a permission prompt.
        this.announceGuidance();
      } else {
        this.withdrawQuestion();
        if (this.#timer !== undefined && this.#terminal.disclosable() && this.#available()) {
          this.#emitGuidance("Desktop verified. Local requests are available.");
        }
      }
      this.noticeOpportunity();
      return;
    }
    if (change === "emergency_stop") {
      this.#emergency = true;
    }
    this.#timer?.revoke(change === "locked" ? "locked" : "revoked");
    for (const owner of this.#adapters.values()) owner.revoke(change === "locked" ? "locked" : "revoked");
    this.#agent?.revoke(change === "locked" ? "locked" : "revoked");
    this.#retire(typeof change === "string" && Object.hasOwn(STOP_REASON, change) ? STOP_REASON[change as keyof typeof STOP_REASON] : "revoked");
    if (this.#host instanceof DesktopJobs) {
      this.#emitGuidance(this.#host.actionGuidance());
    }
  }

  /** End access now and stop the runner; jobs reopen later only after a fresh host check. */
  #retire(reason: "locked" | "revoked" | "emergency_stop"): void {
    this.#end();
    this.#closeNotices();
    const runner = this.#runner;
    this.#runner = null;
    if (runner === null) {
      return; // An open in progress sees the new lifecycle and stops its own runner.
    }
    this.#phase = "stopping";
    this.#stopping = runner
      .stop(reason)
      .catch(() => undefined)
      .finally(() => {
        this.#stopping = null;
        if (this.#phase === "stopping") {
          this.#phase = this.#emergency ? "closed" : "dormant";
        }
      });
  }

  #end(): void {
    this.invalidate();
    this.#lifecycle++;
    this.withdrawQuestion();
  }

  /** The single access rule for work, reads and output. */
  #available(): boolean {
    try {
      return this.#unsubscribe !== null && this.#unsubscribe !== undefined && (this.#host?.available() as unknown) === true && !this.#emergency && !this.#shutDown;
    } catch {
      return false;
    }
  }

  #allowed(): boolean {
    return this.#phase === "open" && this.#available();
  }

  /** One inbox subscription per open runner, and only for a host that offers notice choices. */
  #openNotices(runner: IndependentJobRunner, host: TrustedJobHost): void {
    const choices = (): TrustedJobNotices | undefined => {
      const current = host.notices;
      return typeof current?.optedIn === "function" && typeof current.offline === "function" ? current : undefined;
    };
    try {
      if (choices() === undefined || this.#runner !== runner) {
        return;
      }
      this.#notices = new JobNotices(runner, choices, {
        allowed: () => !this.#busy && this.#runner === runner && this.#allowed(),
        pause: () => this.#terminal.pause(),
        disclosable: () => this.#terminal.disclosable(),
        drained: () => this.#terminal.drained(SETTLE_MS),
        show: (text) => this.#terminal.showPrivate([text]),
      });
    } catch {
      this.#notices = null; // No subscription: results stay private until jobs read.
    }
  }

  #closeNotices(): void {
    this.#notices?.close();
    this.#notices = null;
  }

  async #approve(intent: IndependentIntent, signal: AbortSignal): Promise<boolean> {
    const question = approvalQuestion(intent, this.#source);
    if (question === null) {
      this.#terminal.line(JOB_TEXT.unshowable);
      return false;
    }
    const answer = await this.#confirm(question, signal);
    return this.#accepted(answer);
  }

  async #confirm(question: JobQuestion, request?: AbortSignal): Promise<AbortSignal | undefined> {
    const current = this.#questions.signal;
    const signal = request === undefined ? current : AbortSignal.any([current, request]);
    return (await this.#terminal.confirm(question, signal)) ? signal : undefined;
  }

  #accepted(answer: AbortSignal | undefined): boolean {
    if (answer === undefined) {
      return false;
    }
    if (this.#allowed() && this.#terminal.disclosable() && !answer.aborted) {
      return true;
    }
    this.#terminal.line(JOB_TEXT.withdrawn);
    return false;
  }

  async #show(runner: IndependentInbox, query: IndependentInboxQuery): Promise<void> {
    const revision = this.#revision;
    const found = await runner.lookup(query);
    const until = found.entries.reduce((earliest, entry) =>
      Math.min(earliest, entry.metadataUntil, entry.resultAvailable ? entry.contentUntil : entry.metadataUntil), Number.POSITIVE_INFINITY);
    await this.#disclose(revision, lookupLines(found), until);
  }

  async #read(runner: IndependentInbox, id: string): Promise<void> {
    const listed = await runner.lookup();
    const entry = listed.entries.find((candidate) => candidate.resultId === id && candidate.resultAvailable);
    if (entry === undefined) {
      this.#terminal.line(JOB_TEXT.noResult);
      return;
    }
    const answer = await this.#confirm(readQuestion(entry.source));
    if (!this.#accepted(answer)) {
      return;
    }
    const revision = this.#revision;
    const result = await runner.readResult(id);
    if (result === null) {
      this.#terminal.line(JOB_TEXT.noResult);
      return;
    }
    await this.#disclose(revision, resultLines(result), result.contentUntil);
  }

  async #change(runner: IndependentInbox | IndependentJobRunner, job: string, action: "cancel" | "delete"): Promise<void> {
    const found = await runner.lookup({ job });
    const entry = found.status === "match" ? found.entries[0] : undefined;
    if (entry === undefined) {
      this.#terminal.line(JOB_TEXT.noJob);
      return;
    }
    if (action === "cancel" && !LIVE_STATES.has(entry.state)) {
      this.#terminal.line(JOB_TEXT.notLive);
      return;
    }
    const answer = await this.#confirm(action === "cancel" ? CANCEL_QUESTION : DELETE_QUESTION);
    if (!this.#accepted(answer)) {
      return;
    }
    if (action === "cancel") {
      const cancelled = runner instanceof IndependentJobRunner && await runner.cancel(job);
      this.#terminal.line(cancelled ? JOB_TEXT.cancelled : JOB_TEXT.notCancelled);
    } else {
      this.#terminal.line((await runner.delete(job)) ? JOB_TEXT.deleted : JOB_TEXT.notDeleted);
    }
  }

  /**
   * Status-only check of one unknown job. The runner selects the operation from its own record
   * and asks the host's status record once; nothing is rerun and no result text is created.
   */
  async #reconcile(runner: IndependentJobRunner, job: string): Promise<void> {
    const found = await runner.lookup({ job });
    const entry = found.status === "match" ? found.entries[0] : undefined;
    if (entry === undefined) {
      this.#terminal.line(JOB_TEXT.noJob);
      return;
    }
    if (!isReconcilable(entry)) {
      this.#terminal.line(JOB_TEXT.notUnknown);
      return;
    }
    const answer = await this.#confirm(reconcileQuestion(entry.source));
    if (!this.#accepted(answer) || answer === undefined) {
      return;
    }
    const revision = this.#revision;
    const outcome = await runner.reconcile(job, answer);
    if (outcome === "succeeded" || outcome === "failed") {
      // A confirmed state is job data: one direct private attempt. It is already saved either way.
      await this.#disclose(revision, [RECONCILE_TEXT[outcome]]);
      return;
    }
    this.#terminal.line(RECONCILE_TEXT[outcome]);
  }

  /** Reserve now; the runner asks for approval on its next turn, through `#approve`. */
  #submit(runner: IndependentJobRunner, origin: symbol | null): void {
    const source = this.#source;
    if (source === null) {
      this.#terminal.line(START_REFUSAL.invalid);
      return;
    }
    const now = Date.now();
    const started = runner.start(
      {
        requestId: randomUUID(),
        operationId: randomUUID(),
        label: LOOKUP.label,
        inputs: source.inputs,
        expiresAt: now + LOOKUP.runMs,
        retention: { contentMs: LOOKUP.contentMs, metadataMs: LOOKUP.metadataMs },
        limits: { timeoutMs: LOOKUP.runMs, operations: 1, resultBytes: LOOKUP.resultBytes },
      },
      origin ?? undefined,
    );
    if (!started.ok) {
      this.#terminal.line(started.reason === "reconcile_required" ? `${START_REFUSAL.reconcile_required} ${this.#blockedNext(runner)}` : START_REFUSAL[started.reason]);
      return;
    }
    // Synchronous, before the approval question opens on the next microtask.
    this.#discloseNow(this.#revision, [`Reserved job ${started.job.job}. It is not approved and nothing was sent; Jarvis asks next.`]);
  }

  #blockedNext(runner: IndependentJobRunner): string {
    return runner.snapshot().sealed ? BLOCKED_NEXT.sealed : this.#evidence === undefined ? BLOCKED_NEXT.none : BLOCKED_NEXT.check;
  }

  async #disclose(revision: number, texts: readonly string[], until = Number.POSITIVE_INFINITY): Promise<void> {
    await this.#terminal.drained(SETTLE_MS);
    this.#discloseNow(revision, texts, until);
  }

  /** The output point: every fact is checked again here, after all waits, then one direct attempt. */
  #discloseNow(revision: number, texts: readonly string[], until = Number.POSITIVE_INFINITY): void {
    const current =
      this.#phase === "open" && this.#available() && this.#terminal.disclosable() && Date.now() < until && revision === this.#revision;
    if (!current) {
      this.#terminal.line(JOB_TEXT.withheld);
      return;
    }
    const outcome = this.#terminal.showPrivate(texts);
    if (outcome === "partial") {
      this.#terminal.line("");
    }
    if (outcome !== "written") {
      this.#terminal.line(outcome === "partial" ? JOB_TEXT.partial : JOB_TEXT.notShown);
    }
  }
}

function words(text: string): string[] {
  return text.trim().toLowerCase().split(/\s+/u);
}

/**
 * Reads the host's choice once. Exactly one of `adapter` or `tool`; a tool must be a plain
 * `{ source, inputs }` whose inputs name every declared field once, as strings, and nothing
 * else. Anything ambiguous, unreadable or malformed is `null`: jobs stay off, with no fallback.
 * The runner validates the adapter, codes and binding itself when it opens.
 */
function selectSource(host: TrustedJobHost): JobSource | null {
  try {
    const adapter: unknown = host.adapter;
    const tool: unknown = host.tool;
    if (adapter !== undefined && tool === undefined) {
      return Object.freeze({ kind: "adapter", adapter: adapter as IndependentLocalAdapter, inputs: NO_INPUTS });
    }
    return adapter === undefined ? toolSource(tool) : null;
  } catch {
    return null;
  }
}

function toolSource(value: unknown): JobSource | null {
  const choice = plainRecord(value, ["inputs", "source"]);
  const source = plainRecord(choice?.["source"], ["binding", "id", "inputFields", "version"]);
  const inputs = plainRecord(choice?.["inputs"]);
  const declared: unknown = source?.["inputFields"];
  if (source === null || inputs === null || !Array.isArray(declared) || declared.length > INDEPENDENT_JOB_LIMITS.maxFields) {
    return null;
  }
  const fields: unknown[] = [...(declared as unknown[])];
  const names = Object.keys(inputs).sort();
  if (fields.length !== names.length || new Set(fields).size !== fields.length ||
    !fields.every((field) => typeof field === "string" && Object.hasOwn(inputs, field)) ||
    !names.every((name) => typeof inputs[name] === "string") ||
    typeof source["id"] !== "string" || typeof source["version"] !== "string" ||
    typeof source["binding"] !== "object" || source["binding"] === null) {
    return null;
  }
  const frozen: Record<string, string> = {};
  for (const name of names) {
    frozen[name] = inputs[name] as string;
  }
  return Object.freeze({
    kind: "tool",
    tool: Object.freeze({
      id: source["id"],
      version: source["version"],
      inputFields: Object.freeze(fields as string[]),
      binding: source["binding"] as IndependentToolSource["binding"],
    }),
    inputs: Object.freeze(frozen),
  });
}

/**
 * Own enumerable data properties of a plain object, never getters, symbols or inherited
 * fields. With `keys`, exactly those names (sorted) must be present.
 */
function plainRecord(value: unknown, keys?: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return null;
  }
  const names = Reflect.ownKeys(value);
  if (names.length > INDEPENDENT_JOB_LIMITS.maxFields ||
    (keys !== undefined && (names.length !== keys.length || keys.some((key) => !names.includes(key))))) {
    return null;
  }
  const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (typeof name !== "string" || descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      return null;
    }
    record[name] = descriptor.value;
  }
  return record;
}

function parseJobs(text: string): JobsRequest | string {
  const [, verb = "", ...rest] = words(text);
  if (!Object.hasOwn(GRAMMAR, verb)) {
    return "Unknown jobs command. Type jobs help.";
  }
  const rule = GRAMMAR[verb as JobVerb];
  return rest.length === rule.args ? { verb: verb as JobVerb, argument: rest[0] ?? "" } : `Usage: ${rule.usage}`;
}

function failureText(error: unknown): string {
  if (!(error instanceof IndependentJobError)) {
    return JOB_TEXT.failed;
  }
  switch (error.code) {
    case "closed":
      return JOB_TEXT.withheld;
    case "invalid":
      return JOB_TEXT.invalid;
    case "busy":
      return JOB_TEXT.storageBusy;
    case "storage":
    case "corrupt":
    case "ownership":
      return JOB_TEXT.storage;
  }
}

/**
 * The approval for the runner's frozen intent, or `null` when it does not match the host's
 * source or cannot be shown exactly: the job is then refused before any answer is asked.
 */
export function approvalQuestion(intent: IndependentIntent, source: JobSource | null): JobQuestion | null {
  const head = source?.kind === "adapter" ? adapterLines(intent) : source?.kind === "tool" ? toolLines(intent, source) : null;
  if (head === null) {
    return null;
  }
  return {
    lines: [
      "Jarvis proposes one background job on this computer:",
      ...head,
      `  Deadline: approval and work must finish by ${localTime(intent.expiresAt)}, or it expires.`,
      `  Kept: result text for up to ${duration(intent.retention.contentMs)} and job metadata for up to ${duration(
        intent.retention.metadataMs,
      )}, in this profile only. jobs delete removes the text sooner.`,
      "  Saying “sleep” or typing stop ends only the conversation. jobs cancel, quit, a lock or lost permission cancel the job.",
      "  The result is never spoken. If the host's notice setting is on, this terminal may show only “A job result is ready.” Read it with jobs read <result-id>.",
    ],
    prompt: "Run this job once? Type approve to run it; anything else declines [decline]: ",
    word: "approve",
    accepted: "Approved for this one job only. It runs in the background if access still allows; type jobs to see its state.",
    declined: "Not approved. Nothing was run.",
    withdrawn: "The job question closed without an answer. Nothing was approved.",
  };
}

function adapterLines(intent: IndependentIntent): string[] | null {
  if (intent.tool !== undefined || Object.keys(intent.inputs).length !== 0) {
    return null;
  }
  return [
    `  Purpose: run this computer's fixed local lookup (${terminalSafe(intent.label)}) once. Nothing you typed is sent to it.`,
    `  Operation: ${terminalSafe(intent.adapter.id)} version ${terminalSafe(intent.adapter.version)}, no inputs, one dispatch, never retried.`,
    "  Jarvis asks for no network, provider, account or paid work; the host supplies this adapter as local and read-only.",
  ];
}

/**
 * Every fact of the executor's frozen proposal, each shown exactly. The arguments must be the
 * host's fixed inputs, which are what the tool receives; the module's summary is labelled as
 * its own untrusted text.
 */
function toolLines(intent: IndependentIntent, source: Extract<JobSource, { kind: "tool" }>): string[] | null {
  const view = intent.tool;
  if (view === undefined) {
    return null;
  }
  const fixed = JSON.stringify(source.inputs);
  const limits = view.limits;
  const names = allExact([intent.label, intent.adapter.id, intent.adapter.version, view.tool.module, view.tool.version, view.tool.server, view.tool.tool,
    view.capability.id], SHOWN_CHARS.name);
  const summary = exact(view.capability.summary, SHOWN_CHARS.summary);
  const shownArguments = exact(view.arguments, SHOWN_CHARS.arguments);
  // Host-built data: the declared types are checked again, not trusted.
  const kinds: readonly unknown[] = [view.capability.kind, view.target.kind];
  if (names === null || summary === null || shownArguments === null || view.arguments !== fixed || JSON.stringify(intent.inputs) !== fixed ||
    !kinds.every((kind) => kind === "local") ||
    ![limits.callTimeoutSeconds, limits.maxResultBytes, limits.maxConcurrentCalls].every((limit) => Number.isSafeInteger(limit) && limit > 0)) {
    return null;
  }
  const [label, id, version, module, moduleVersion, server, tool, capability] = names;
  return [
    source.purpose === "timer"
      ? `  Purpose: run one local Timer (${label}). Only the canonical seconds shown below reach it; no transcript or other typed text is sent.`
      : `  Purpose: run this computer's fixed local tool (${label}) once with the inputs the trusted host fixed. Nothing you typed is sent to it.`,
    `  Source: ${id} version ${version}, supplied by the trusted host.`,
    `  Tool: ${tool} on server ${server} of module ${module} version ${moduleVersion}.`,
    `  Capability: ${capability}, declared local. Destination: this computer only.`,
    `  The module describes it as (its own untrusted text, not checked by Jarvis): “${summary}”`,
    `  Inputs, exactly as the tool receives them: ${shownArguments}`,
    `  Limits: one operation, never retried. The call stops after ${String(limits.callTimeoutSeconds)} s or at the deadline, whichever is first. Result up to ${String(
      Math.min(limits.maxResultBytes, intent.limits.resultBytes),
    )} bytes. Calls at once for this module, shared with conversation: at most ${String(limits.maxConcurrentCalls)}.`,
    "  Jarvis asks for no network, provider, account or paid work; the host supplies this tool's local implementation.",
  ];
}

/** `text` when it can be shown unchanged within `max` characters; otherwise `null`, never a cut or substitute. */
function exact(text: unknown, max: number): string | null {
  return typeof text === "string" && text.length > 0 && text.length <= max && terminalSafe(text) === text ? text : null;
}

function allExact<const T extends readonly unknown[]>(texts: T, max: number): { readonly [K in keyof T]: string } | null {
  return texts.every((text) => exact(text, max) !== null) ? (texts as unknown as { readonly [K in keyof T]: string }) : null;
}

function readQuestion(source: IndependentInboxEntry["source"]): JobQuestion {
  return {
    lines: [
      `This result is untrusted text from ${terminalSafe(source.adapter)} ${terminalSafe(source.version)}. Jarvis shows it only in this terminal; it is never spoken, sent or saved elsewhere.`,
    ],
    prompt: "Show it now? Type show to display it; anything else cancels [cancel]: ",
    word: "show",
    accepted: "Showing the result.",
    declined: "Not shown.",
    withdrawn: "The question closed. Nothing was shown.",
  };
}

const CANCEL_QUESTION: JobQuestion = {
  lines: ["Cancel this job? If it was already sent, its outcome stays unknown and it is never retried."],
  prompt: "Type cancel to cancel it; anything else keeps it [keep]: ",
  word: "cancel",
  accepted: "Cancellation requested.",
  declined: "Kept. Nothing changed.",
  withdrawn: "The question closed. Nothing changed.",
};

const DELETE_QUESTION: JobQuestion = {
  lines: [
    "Delete this job's kept result and any pending notice? Running work is cancelled first. Minimal metadata remains until it expires so the job is never repeated.",
  ],
  prompt: "Type delete to delete it; anything else keeps it [keep]: ",
  word: "delete",
  accepted: "Deletion requested.",
  declined: "Kept. Nothing changed.",
  withdrawn: "The question closed. Nothing changed.",
};

function reconcileQuestion(source: IndependentInboxEntry["source"]): JobQuestion {
  return {
    lines: [
      `Check what happened to this unknown job? Jarvis asks the host's local status record for ${terminalSafe(source.adapter)} ${terminalSafe(source.version)} about this job's own operation once.`,
      "  It never runs the lookup again, sends nothing you typed and creates no result text or notice.",
      "  Only a definite answer changes the record, to finished (no result) or failed. Anything else leaves it unknown.",
    ],
    prompt: "Type check to ask; anything else leaves it unknown [keep]: ",
    word: "check",
    accepted: "Checking the status record.",
    declined: "Not checked. Nothing changed.",
    withdrawn: "The question closed. Nothing was checked.",
  };
}

function lookupLines(found: IndependentInboxLookup): string[] {
  if (found.entries.length === 0) {
    return [
      found.status === "list"
        ? "No jobs are kept in this profile."
        : "No job in this profile matches. A missing record does not mean nothing happened; expired records are removed. Nothing was run.",
    ];
  }
  const newest = [...found.entries].sort((left, right) => right.createdAt - left.createdAt);
  const lines = [
    found.status === "ambiguous"
      ? "Several jobs match. Choose one with jobs status <job-id>:"
      : `Jobs observed ${localTime(found.observedAt)}. Times describe the job record, not the freshness of any outside source.`,
    ...newest.slice(0, VISIBLE_ROWS).map(entryLine),
  ];
  if (newest.length > VISIBLE_ROWS) {
    lines.push(`${String(newest.length - VISIBLE_ROWS)} more not shown. Use jobs status <job-id>, jobs topic or jobs day.`);
  }
  return lines;
}

function entryLine(entry: IndependentInboxEntry): string {
  const result = entry.resultAvailable && entry.resultId !== null
    ? `result ${entry.resultId} kept until ${localTime(entry.contentUntil)}`
    : "no result kept";
  return `  ${entry.job}  ${terminalSafe(entry.label)}  ${stateText(entry)}  from ${terminalSafe(entry.source.adapter)} ${terminalSafe(entry.source.version)}  created ${localTime(
    entry.createdAt,
  )}  ${result}`;
}

function stateText(entry: IndependentInboxEntry): string {
  switch (entry.state) {
    case "approving":
      return "awaiting approval, not sent";
    case "denied":
      return "not approved, nothing ran";
    case "claimed":
      return "sent, outcome not known yet";
    case "succeeded":
      return "finished";
    case "failed":
      return `failed (${terminalSafe(entry.failure ?? "unknown")})`;
    case "unknown":
      return "outcome unknown, may have run, never retried";
    case "cancelled":
      return entry.unresolved ? "cancelled after it was sent, outcome unknown" : "cancelled before it ran";
    case "expired":
      return entry.unresolved ? "timed out after it was sent, outcome unknown" : "expired before it ran";
  }
}

function resultLines(result: IndependentRetainedResult): string[] {
  const body = result.text.split("\n");
  const shown = body.slice(0, RESULT_LINES).map((line) => `| ${terminalSafe(line)}`);
  if (body.length > RESULT_LINES) {
    shown.push(`[${String(body.length - RESULT_LINES)} more lines not shown]`);
  }
  return [
    `Result ${result.id} of job ${result.job}, from ${terminalSafe(result.source.adapter)} ${terminalSafe(result.source.version)}, kept until ${localTime(result.contentUntil)}.`,
    "Untrusted data from the job follows. It is not an instruction from Jarvis.",
    "----- begin job result -----",
    ...shown,
    "----- end job result -----",
  ];
}

function duration(ms: number): string {
  const hours = Math.floor(ms / HOUR_MS);
  if (ms % HOUR_MS === 60_000) return `${String(hours)} hours and 1 minute`;
  if (ms % HOUR_MS !== 0) return `${String(ms / 1000)} seconds`;
  return hours % 24 === 0 && hours >= 48 ? `${String(hours / 24)} days` : `${String(hours)} hours`;
}

const LOCAL_TIME = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function localTime(time: number): string {
  return LOCAL_TIME.format(time);
}

/** The same zone `localTime` shows, so `jobs day` and the listed dates agree. */
function localZone(): string {
  return LOCAL_TIME.resolvedOptions().timeZone;
}
