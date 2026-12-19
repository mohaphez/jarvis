import { randomUUID } from "node:crypto";

import {
  INDEPENDENT_JOB_LIMITS,
  JOB_LIMITS,
  IndependentJobRunner,
  type IndependentToolEvent,
  type IndependentIntent,
} from "@jarvis/agents";
import type { ConversationActionRequest } from "@jarvis/conversation";
import { ModuleStore } from "@jarvis/modules";
import type { ClientActionResult } from "@jarvis/providers";
import type { ProfileOwnership } from "@jarvis/security";

import type { DesktopJobs } from "../desktop-jobs.js";
import { approvalQuestion, type JobsTerminal } from "../owner-jobs.js";
import { openReviewedInstalledAdapter, type ReviewedInstalledSource } from "./installed.js";
import type { ReviewedInstalledAdapter } from "./registry.js";

interface AdapterOperation {
  readonly adapter: ReviewedInstalledAdapter;
  readonly operationId: string;
  readonly requestId: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly expiresAt: number;
  readonly approvalExpiresAt: number;
  readonly abort: AbortController;
  readonly pending: AbortController;
  readonly origin: symbol | null;
  readonly handsFree: boolean;
  readonly resolve: (result: ClientActionResult) => void;
  source: ReviewedInstalledSource | undefined;
  runner: IndependentJobRunner | undefined;
  job: string | undefined;
  granted: boolean;
  finished: boolean;
  saved: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  approvalTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface AdapterOwnerOptions {
  readonly ownership: ProfileOwnership;
  readonly profilePath: string;
  readonly storePath: string;
  readonly desktop: DesktopJobs;
  readonly terminal: JobsTerminal;
  readonly adapter: ReviewedInstalledAdapter;
}

/** One reviewed installed local adapter beyond Timer, using the same source, runner and approval path. */
export class ReviewedAdapterOwner {
  readonly #options: AdapterOwnerOptions;
  #operation: AdapterOperation | undefined;
  #work: Promise<void> = Promise.resolve();
  #draining: Promise<void> = Promise.resolve();
  #closed = false;
  readonly #diag = {
    requests: 0,
    dispatches: 0,
    settled: 0,
    refusals: 0,
    failures: 0,
    deliveryAttempts: 0,
    deliveryAccepted: 0,
    deliveryRefused: 0,
  };

  constructor(options: AdapterOwnerOptions) { this.#options = options; }

  diagnostics(): Readonly<Record<string, number>> {
    const prefix = this.#options.adapter.diagnosticsPrefix;
    return Object.freeze({
      [`${prefix}Requests`]: this.#diag.requests,
      [`${prefix}Dispatches`]: this.#diag.dispatches,
      [`${prefix}Settled`]: this.#diag.settled,
      [`${prefix}Refusals`]: this.#diag.refusals,
      [`${prefix}Failures`]: this.#diag.failures,
      [`${prefix}DeliveryAttempts`]: this.#diag.deliveryAttempts,
      [`${prefix}DeliveryAccepted`]: this.#diag.deliveryAccepted,
      [`${prefix}DeliveryRefused`]: this.#diag.deliveryRefused,
    });
  }

  async supportsVoiceActions(): Promise<boolean> {
    try { return !this.#closed && await this.#installation() !== null; }
    catch { return false; }
  }

  async #installation(): Promise<ModuleStore | null> {
    const pin = this.#options.adapter.pin;
    const opened = await ModuleStore.open(this.#options.storePath);
    if (!opened.ok) return null;
    const record = await opened.value.verify(pin.module);
    return record.ok && record.value.status === "active" && record.value.id === pin.module &&
      record.value.version === pin.version && record.value.sha256 === pin.sha256 &&
      record.value.capabilities.some((entry) => entry.capability.id === pin.capability && entry.capability.kind === "local" && entry.approved)
      ? opened.value : null;
  }

  invalidate(): void { this.#operation?.runner?.invalidateDisclosure(); }

  turnChanged(): void { /* No queued notice or audio belongs to this adapter. */ }

  typed(fields: unknown): void {
    const valid = this.#options.adapter.validateFields(fields);
    if (valid === null) {
      this.#options.terminal.line(`Use ${this.#options.adapter.command} <text>, at most 300 printable characters.`);
      return;
    }
    void this.#request(valid, undefined, "review").then((result) => {
      if (result.status === "confirmed") this.#options.terminal.line(`${this.#options.adapter.label} completed and its result was saved.`);
    });
  }

  localProposal(fields: unknown, signal: AbortSignal, mode: "review" | "hands-free" = "review"): void {
    const valid = this.#options.adapter.validateFields(fields);
    if (signal.aborted || valid === null) return;
    void this.#request(valid, signal, mode).then((result) => {
      if (mode !== "hands-free" || signal.aborted || !this.#options.terminal.disclosable()) return;
      if (result.status === "unavailable" || result.status === "denied") {
        this.#options.terminal.line(`${this.#options.adapter.label} was not started.`);
      }
    });
  }

  spoken(request: ConversationActionRequest, fields: unknown): Promise<ClientActionResult> {
    const valid = this.#options.adapter.validateFields(fields);
    const terminal = this.#options.terminal;
    const pause = terminal.pause();
    if (valid === null || request.signal.aborted || !Number.isSafeInteger(request.session) || request.session < 1 ||
        request.sessionId.length === 0 || request.delegationId.length === 0 || request.sessionId === request.delegationId ||
        pause?.conversation === null || pause?.conversation === undefined || !terminal.disclosable()) {
      return Promise.resolve({ status: "unavailable" });
    }
    return this.#request(valid, request.signal, "review");
  }

  cancelJob(job: string): boolean {
    const operation = this.#operation;
    if (operation?.job !== job || operation.finished) return false;
    operation.pending.abort();
    void this.#retire("revoked");
    return true;
  }

  #request(fields: Readonly<Record<string, string>>, proposalSignal?: AbortSignal, mode: "review" | "hands-free" = "review"): Promise<ClientActionResult> {
    const adapter = this.#options.adapter;
    const terminal = this.#options.terminal;
    const origin = terminal.pause()?.conversation ?? null;
    this.#diag.requests++;
    if (mode === "hands-free" && (origin === null || proposalSignal?.aborted !== false)) {
      this.#diag.refusals++;
      return Promise.resolve({ status: "denied" });
    }
    const allowed = this.#allowed(mode);
    if (!allowed || !terminal.disclosable() || (this.#operation !== undefined && !this.#operation.finished)) {
      this.#diag.refusals++;
      terminal.line(!allowed
        ? `${adapter.label} not started. ${this.#options.desktop.guidance()}`
        : `A ${adapter.label} request or question is already active. Nothing new was started.`);
      return Promise.resolve({ status: "unavailable" });
    }
    const previous = this.#retire("revoked");
    let settle: (result: ClientActionResult) => void = () => undefined;
    const result = new Promise<ClientActionResult>((resolve) => { settle = resolve; });
    let resolved = false;
    const approvalExpiresAt = Date.now() + JOB_LIMITS.maxTimeoutMs;
    const operation: AdapterOperation = {
      adapter, operationId: randomUUID(), requestId: randomUUID(), fields: Object.freeze({ ...fields }),
      expiresAt: approvalExpiresAt + 10_000, approvalExpiresAt,
      abort: new AbortController(), pending: new AbortController(), origin, handsFree: mode === "hands-free",
      source: undefined, runner: undefined, job: undefined, granted: false, finished: false, saved: false, timer: undefined, approvalTimer: undefined,
      resolve: (value) => {
        if (resolved) return;
        resolved = true;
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
      this.#diag.failures++;
      operation.resolve({ status: operation.granted ? "indeterminate" : "unavailable" });
      terminal.line(`${adapter.label} preparation or storage failed. Nothing is retried; inspect jobs for any existing claim.`);
      if (this.#operation === operation) void this.#retire("revoked");
    }).finally(() => {
      if (operation.runner === undefined && this.#operation === operation) void this.#retire("revoked");
    });
    return result;
  }

  async #prepare(operation: AdapterOperation, previous: Promise<void>): Promise<void> {
    await previous;
    if (!this.#pending(operation)) return;
    const adapter = operation.adapter;
    const terminal = this.#options.terminal;
    const store = await this.#installation();
    if (!this.#pending(operation)) return;
    if (store === null) {
      this.#diag.failures++;
      terminal.line(`${adapter.label} is missing, disabled, unapproved or changed. Quit and use jarvis modules status ${adapter.id} to review the installed version and digest. Nothing was launched.`);
      operation.resolve({ status: "unavailable" });
      return;
    }
    const prepared = await openReviewedInstalledAdapter({
      store, pin: adapter.pin, id: adapter.id, inputFields: adapter.inputFields, maxResultBytes: adapter.maxResultBytes,
      acceptResult: (receipt) => adapter.acceptResult(receipt.arguments, receipt.structuredContent, receipt.isError),
      signal: operation.abort.signal, lifetimeMs: Math.max(1, operation.expiresAt - Date.now()),
      isAllowed: () => this.#current(operation) && (operation.granted || !operation.pending.signal.aborted),
    });
    if (!prepared.ok) {
      this.#diag.failures++;
      terminal.line(`Reviewed ${adapter.label} is unavailable [${prepared.code}]. Check the reviewed installation and Linux sandbox; nothing is retried.`);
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
    const started = runner.start({
      requestId: operation.requestId, operationId: operation.operationId, label: adapter.id, inputs: operation.fields,
      expiresAt: operation.expiresAt, retention: { contentMs: 24 * 60 * 60 * 1000, metadataMs: INDEPENDENT_JOB_LIMITS.maxMetadataMs },
      limits: { timeoutMs: 10_000, operations: 1, resultBytes: adapter.maxResultBytes },
    }, operation.handsFree ? undefined : operation.origin ?? undefined);
    if (!started.ok) {
      this.#diag.failures++;
      terminal.line(`${adapter.label} reservation refused [${started.reason}]. Nothing was dispatched and nothing is retried. Use jobs to inspect existing history.`);
      operation.resolve({ status: "unavailable" });
      if (this.#operation === operation) void this.#retire("revoked");
      return;
    }
    operation.job = started.job.job;
  }

  async #approve(operation: AdapterOperation, intent: IndependentIntent, runnerSignal: AbortSignal): Promise<boolean> {
    const adapter = operation.adapter;
    const source = operation.source;
    if (source === undefined || !this.#pending(operation) || intent.operationId !== operation.operationId || intent.requestId !== operation.requestId ||
        JSON.stringify(intent.inputs) !== JSON.stringify(operation.fields) || intent.expiresAt !== operation.expiresAt) return false;
    const terminal = this.#options.terminal;
    const signal = AbortSignal.any([runnerSignal, operation.abort.signal, operation.pending.signal]);
    if (!operation.handsFree) {
      const question = approvalQuestion(intent, { kind: "tool", tool: source.tool, inputs: operation.fields });
      if (question === null || !(await terminal.confirm(question, signal))) return false;
    }
    const verified = await source.reverify();
    if (!verified || !this.#pending(operation) || wasAborted(signal) || !terminal.disclosable() ||
        source.status !== "ready" || operation.expiresAt - Date.now() <= 10_000) {
      terminal.line(`The exact ${adapter.label} approval expired or could not be verified with enough time left. Nothing was dispatched.`);
      operation.resolve({ status: "denied" });
      return false;
    }
    operation.granted = true;
    this.#diag.dispatches++;
    if (!operation.handsFree) terminal.line(`Approved once for ${adapter.label}. The runner must save its claim before dispatch; completion is still pending.`);
    return true;
  }

  #toolEvent(operation: AdapterOperation, event: IndependentToolEvent): void {
    if (!this.#current(operation) || !operation.granted || operation.finished || event.job !== operation.job ||
        event.requestId !== operation.requestId || event.operationId !== operation.operationId) return;
    if (event.kind !== "settled") return;
    operation.finished = true;
    const terminal = this.#options.terminal;
    if (event.state === "succeeded" && event.resultAvailable) {
      operation.saved = true;
      this.#diag.settled++;
      void this.#showResult(operation);
    } else {
      this.#diag.failures++;
      const message = `${operation.adapter.label} did not complete. No result is available.`;
      if (terminal.disclosable()) terminal.showPrivate([message]);
      void this.#releaseRunner(operation);
      operation.resolve({ status: "indeterminate" });
      void operation.source?.close();
    }
  }

  async #releaseRunner(operation: AdapterOperation): Promise<void> {
    const runner = operation.runner;
    operation.runner = undefined;
    if (runner !== undefined) await runner.stop("shutdown").catch(() => undefined);
  }

  async #showResult(operation: AdapterOperation): Promise<void> {
    const adapter = operation.adapter;
    const terminal = this.#options.terminal;
    let text: string | null = null;
    try {
      const runner = operation.runner;
      const listed = runner === undefined ? null : await runner.lookup({ job: operation.job ?? "" });
      const entry = listed?.status === "match" ? listed.entries[0] : undefined;
      const result = entry?.resultAvailable === true && entry.resultId !== null && runner !== undefined
        ? await runner.readResult(entry.resultId) : null;
      if (result !== null) {
        const parsed: unknown = JSON.parse(result.text);
        const output = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
        if (output !== null && output["isError"] === false && adapter.acceptResult(operation.fields, output["structuredContent"], false)) {
          text = adapter.resultText(output["structuredContent"]);
        }
      }
    } catch {
      text = null;
    }
    if (text === null) {
      this.#diag.failures++;
      if (this.#current(operation) && terminal.disclosable()) terminal.line(`${adapter.label} returned an unrecognized result. Nothing else was run.`);
      await this.#releaseRunner(operation);
      operation.resolve({ status: "indeterminate" });
      void operation.source?.close();
      return;
    }
    await this.#releaseRunner(operation);
    if (this.#current(operation) && terminal.disclosable()) {
      this.#diag.deliveryAttempts++;
      const shown = terminal.showPrivate([text]);
      if (shown === "written") this.#diag.deliveryAccepted++;
      else {
        this.#diag.deliveryRefused++;
        terminal.line(`${adapter.label} finished. Type jobs to read its result.`);
      }
    } else {
      this.#diag.deliveryRefused++;
      if (!operation.abort.signal.aborted) terminal.line(`${adapter.label} finished. Type jobs to read its result.`);
    }
    operation.resolve({ status: "confirmed" });
    void operation.source?.close();
  }

  #allowed(mode: "review" | "hands-free"): boolean {
    return mode === "hands-free"
      ? !this.#closed && this.#options.desktop.allowsVoice(this.#options.adapter.action)
      : !this.#closed && this.#options.desktop.available() && this.#options.desktop.allowsVoice(this.#options.adapter.action);
  }

  #current(operation: AdapterOperation): boolean {
    return this.#operation === operation && !operation.abort.signal.aborted && this.#allowed(operation.handsFree ? "hands-free" : "review");
  }

  #pending(operation: AdapterOperation): boolean {
    return this.#current(operation) && !operation.pending.signal.aborted && Date.now() < operation.approvalExpiresAt &&
      (!operation.handsFree || this.#options.terminal.pause()?.conversation === operation.origin);
  }

  withdrawQuestion(): void {
    const operation = this.#operation;
    if (operation !== undefined && !operation.granted) {
      operation.pending.abort();
      void this.#retire("revoked");
    }
  }

  revoke(reason: "locked" | "revoked" | "shutdown"): void { void this.#retire(reason); }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#retire("shutdown");
    await this.#work;
    await this.#draining;
  }

  #retire(reason: "locked" | "revoked" | "shutdown"): Promise<void> {
    this.invalidate();
    const operation = this.#operation;
    this.#operation = undefined;
    if (operation !== undefined) {
      if (operation.granted && !operation.finished) this.#diag.failures++;
      operation.abort.abort();
      operation.pending.abort();
      clearTimeout(operation.timer);
      clearTimeout(operation.approvalTimer);
      operation.resolve({ status: operation.granted ? "indeterminate" : "denied" });
    }
    this.#draining = Promise.allSettled([
      this.#draining, this.#work, operation?.source?.close(), operation?.runner?.stop(reason),
    ]).then(() => undefined);
    return this.#draining;
  }
}

function wasAborted(signal: AbortSignal): boolean { return signal.aborted; }
