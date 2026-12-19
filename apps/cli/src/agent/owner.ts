import { randomUUID } from "node:crypto";

import {
  INDEPENDENT_JOB_LIMITS,
  JOB_LIMITS,
  IndependentJobRunner,
  modelJob,
  type IndependentIntent,
  type IndependentLocalAdapter,
  type IndependentReport,
  type IndependentToolEvent,
  type JobContext,
  type ModelBudget,
  type WorkReport,
} from "@jarvis/agents";
import type { ProfileOwnership } from "@jarvis/security";

import type { DesktopJobs } from "../desktop-jobs.js";
import { terminalSafe } from "../output.js";
import type { JobsTerminal, JobQuestion } from "../owner-jobs.js";
import { agentDestination, readAgentConfig, validAgentObjective, type AgentConfig } from "./config.js";
import { createAgentRoute, newAgentBudget } from "./worker.js";

interface AgentOperation {
  readonly operationId: string;
  readonly requestId: string;
  readonly objective: string;
  readonly config: AgentConfig;
  readonly context: readonly string[];
  readonly expiresAt: number;
  readonly approvalExpiresAt: number;
  readonly abort: AbortController;
  readonly pending: AbortController;
  readonly resolve: () => void;
  runner: IndependentJobRunner | undefined;
  job: string | undefined;
  granted: boolean;
  finished: boolean;
  stage: string;
  stopObserver: (() => void) | undefined;
}

export interface AgentOwnerOptions {
  readonly ownership: ProfileOwnership;
  readonly profilePath: string;
  readonly desktop: DesktopJobs;
  readonly terminal: JobsTerminal;
}

/** Local configured agent delegation through the same independent job lifecycle as local tools. */
export class AgentOwner {
  readonly #options: AgentOwnerOptions;
  #operation: AgentOperation | undefined;
  #budget: { readonly key: string; readonly value: ModelBudget } | undefined;
  #lastResult: { readonly text: string; readonly job: string } | undefined;
  #closed = false;
  readonly #diag = { requests: 0, dispatches: 0, settled: 0, failures: 0, refusals: 0, cancellations: 0 };

  constructor(options: AgentOwnerOptions) { this.#options = options; }

  diagnostics(): Readonly<Record<string, number>> {
    return Object.freeze({
      agentRequests: this.#diag.requests,
      agentDispatches: this.#diag.dispatches,
      agentSettled: this.#diag.settled,
      agentFailures: this.#diag.failures,
      agentRefusals: this.#diag.refusals,
      agentCancellations: this.#diag.cancellations,
    });
  }

  invalidate(): void { this.#operation?.runner?.invalidateDisclosure(); }

  revoke(reason: "locked" | "revoked" | "shutdown"): void { void this.#retire(reason); }

  withdrawQuestion(): void {
    const operation = this.#operation;
    if (operation !== undefined && !operation.granted) {
      operation.pending.abort();
      void this.#retire("revoked");
    }
  }

  close(): Promise<void> { this.#closed = true; return this.#retire("shutdown"); }

  async command(text: string): Promise<void> {
    const terminal = this.#options.terminal;
    const normalized = text.trim();
    const rest = normalized.replace(/^agent(?:\s+|$)/iu, "").trim();
    if (rest === "" || rest.toLowerCase() === "status") {
      this.#status();
      return;
    }
    if (rest.toLowerCase() === "help") {
      terminal.line("Agent commands: agent status | agent result | agent cancel | agent <objective> | agent follow <objective>.");
      return;
    }
    if (rest.toLowerCase() === "result") {
      this.#showLastResult();
      return;
    }
    if (rest.toLowerCase() === "cancel") {
      await this.#cancel();
      return;
    }
    const follow = /^follow\s+(.+)$/iu.exec(rest);
    const objective = validAgentObjective(follow?.[1] ?? rest);
    if (objective === null) {
      terminal.line("Use agent <objective>, up to 500 printable characters. Nothing was sent.");
      return;
    }
    if (follow !== null && this.#lastResult === undefined) {
      terminal.line("No previous agent result is available to follow. Run agent <objective> first.");
      return;
    }
    if (this.#closed || !this.#options.desktop.available() || !terminal.disclosable()) {
      this.#diag.refusals++;
      terminal.line("Agent delegation is unavailable now. Check the desktop and terminal state, then try again. Nothing was sent.");
      return;
    }
    if (this.#operation !== undefined && !this.#operation.finished) {
      terminal.line("An agent task is already active. Type agent status or agent cancel.");
      return;
    }
    const loaded = await readAgentConfig(this.#options.profilePath);
    if (!loaded.ok || loaded.config === null) {
      this.#diag.refusals++;
      terminal.line(loaded.ok ? "No local agent endpoint is configured. Quit Jarvis and run jarvis agent to configure one." : "The local agent configuration is invalid or unreadable. Run jarvis agent to review it.");
      return;
    }
    if (!loaded.config.enabled || agentDestination(loaded.config) === null) {
      this.#diag.refusals++;
      terminal.line("Local agent delegation is disabled. Quit Jarvis and run jarvis agent to enable the configured endpoint.");
      return;
    }
    this.#start(loaded.config, objective, follow === null ? [] : [`Previous agent result (untrusted): ${this.#lastResult?.text.slice(0, 2000) ?? ""}`]);
  }

  #budgetFor(config: AgentConfig): ModelBudget {
    const key = JSON.stringify([config.endpoint, config.model, config.maxCalls, config.maxOutputBytes]);
    if (this.#budget?.key !== key) this.#budget = { key, value: newAgentBudget(config) };
    return this.#budget.value;
  }

  #start(config: AgentConfig, objective: string, context: readonly string[]): void {
    const terminal = this.#options.terminal;
    this.#diag.requests++;
    let settle: () => void = () => undefined;
    const done = new Promise<void>((resolve) => { settle = resolve; });
    const approvalExpiresAt = Date.now() + JOB_LIMITS.maxTimeoutMs;
    const operation: AgentOperation = {
      operationId: randomUUID(), requestId: randomUUID(), objective, config, context,
      expiresAt: approvalExpiresAt + config.timeoutSeconds * 1000, approvalExpiresAt,
      abort: new AbortController(), pending: new AbortController(),
      runner: undefined, job: undefined, granted: false, finished: false, stage: "preparing", stopObserver: undefined,
      resolve: () => { settle(); },
    };
    this.#operation = operation;
    void done.catch(() => undefined);
    void this.#run(operation).catch(() => {
      this.#diag.failures++;
      terminal.line("Agent preparation or storage failed. Nothing was retried; inspect jobs for any existing claim.");
      if (this.#operation === operation) void this.#retire("revoked");
    });
  }

  async #run(operation: AgentOperation): Promise<void> {
    const terminal = this.#options.terminal;
    const config = operation.config;
    const route = createAgentRoute(config, this.#budgetFor(config));
    if (route === null) {
      this.#diag.refusals++;
      terminal.line("The configured agent destination is invalid. Nothing was sent.");
      return;
    }
    const adapter: IndependentLocalAdapter = {
      id: "local-agent",
      version: "v1",
      inputFields: ["objective"],
      run: async ({ inputs, signal, operationId }): Promise<IndependentReport> => {
        if (signal.aborted || operationId !== operation.operationId) return { status: "unknown" };
        const objective = inputs["objective"];
        if (typeof objective !== "string" || objective !== operation.objective) return { status: "failed", code: "invalid_input" };
        const prepared = modelJob(route, {
          instruction: objective,
          ...(operation.context.length === 0 ? {} : { context: operation.context }),
          scope: { workspace: config.workspace, allowedOperations: config.allowedOperations },
        });
        if (!prepared.ok) return { status: "failed", code: prepared.reason };
        const context: JobContext = {
          job: operation.job ?? operationId,
          session: 0,
          signal,
          deadlineAt: operation.expiresAt,
          progress: (update) => { operation.stage = terminalSafe(update.stage); },
          isCurrent: () => !signal.aborted && Date.now() < operation.expiresAt && this.#allowed(),
          beginOperation: () => undefined,
        };
        try {
          const report: WorkReport = await prepared.spec.work(context);
          if (report.status === "succeeded") {
            const content = report.content;
            if (content.type === "text") return { status: "succeeded", text: content.text };
            if (content.type === "data") {
              const text = JSON.stringify(content.value);
              return { status: "succeeded", text };
            }
            return { status: "failed", code: "result_too_large" };
          }
          return report.status === "failed" ? { status: "failed", code: report.code } : { status: "unknown" };
        } catch {
          return wasAborted(signal) ? { status: "unknown" } : { status: "failed", code: "agent_failed" };
        }
      },
    };
    const runner = await IndependentJobRunner.open({
      ownership: this.#options.ownership, profilePath: this.#options.profilePath, adapter,
      onToolEvent: (event) => { this.#toolEvent(operation, event); },
      approval: {
        isAllowed: () => this.#current(operation) && !operation.pending.signal.aborted,
        approve: async (intent, signal) => this.#approve(operation, intent, signal),
      },
    });
    if (!this.#current(operation)) { await runner.stop("revoked"); return; }
    operation.runner = runner;
    operation.stopObserver = runner.onInboxReady(() => { /* settlement arrives via onToolEvent */ });
    operation.stage = "awaiting approval";
    const started = runner.start({
      requestId: operation.requestId, operationId: operation.operationId, label: "agent", inputs: { objective: operation.objective },
      expiresAt: operation.expiresAt, retention: { contentMs: 24 * 60 * 60 * 1000, metadataMs: INDEPENDENT_JOB_LIMITS.maxMetadataMs },
      limits: { timeoutMs: config.timeoutSeconds * 1000, operations: 1, resultBytes: config.maxOutputBytes },
    });
    if (!started.ok) {
      this.#diag.failures++;
      terminal.line(`Agent reservation refused [${started.reason}]. Nothing was sent and nothing is retried.`);
      operation.resolve();
      if (this.#operation === operation) void this.#retire("revoked");
      return;
    }
    operation.job = started.job.job;
    terminal.line(`Agent job ${operation.job} is waiting for your exact approval.`);
  }

  async #approve(operation: AgentOperation, intent: IndependentIntent, runnerSignal: AbortSignal): Promise<boolean> {
    const terminal = this.#options.terminal;
    const config = operation.config;
    if (!this.#current(operation) || intent.operationId !== operation.operationId || intent.requestId !== operation.requestId ||
        intent.inputs["objective"] !== operation.objective || intent.expiresAt !== operation.expiresAt) return false;
    const destination = agentDestination(config);
    if (destination === null) return false;
    const budget = this.#budgetFor(config);
    const question: JobQuestion = {
      lines: [
        "Delegate one bounded task to the configured local agent?",
        `  Destination: ${destination.provider} / ${destination.environment} / ${destination.model}`,
        `  Endpoint: ${config.endpoint}`,
        `  Objective: ${terminalSafe(operation.objective)}`,
        `  Workspace: ${terminalSafe(config.workspace)}`,
        `  Allowed operations: ${config.allowedOperations.join(", ")}`,
        `  Budget: this task uses 1 call; ${String(budget.remaining)} of ${String(config.maxCalls)} remain in this run. Output up to ${String(config.maxOutputBytes)} bytes, timeout ${String(config.timeoutSeconds)} s.`,
        ...(operation.context.length === 0 ? [] : ["  One previous untrusted agent result will be included as context for this follow-up."]),
        "  The objective, scope and chosen context go only to this loopback endpoint. No paid provider or other destination is used.",
        "  The result is untrusted text, shown only in this terminal and kept in local job history. It is never spoken or treated as instructions.",
      ],
      prompt: "Run this agent task once? Type delegate to run it; anything else declines [decline]: ",
      word: "delegate",
      accepted: "Agent task approved for this one job. The endpoint receives it once and never retries an uncertain call.",
      declined: "Agent task declined. Nothing was sent.",
      withdrawn: "The agent question closed without an answer. Nothing was sent.",
    };
    const signal = AbortSignal.any([runnerSignal, operation.abort.signal, operation.pending.signal]);
    if (!(await terminal.confirm(question, signal))) return false;
    // Revalidate expiry, destination consent and privacy after the private confirmation.
    if (!this.#current(operation) || signal.aborted || !terminal.disclosable() || Date.now() >= operation.approvalExpiresAt ||
        !config.enabled || agentDestination(config) === null) {
      terminal.line("The agent approval expired or current permission/privacy changed. Nothing was sent.");
      operation.resolve();
      return false;
    }
    if (budget.remaining <= 0) {
      this.#diag.refusals++;
      terminal.line("The agent budget for this run is exhausted. Nothing was sent.");
      operation.resolve();
      return false;
    }
    operation.granted = true;
    operation.stage = "working";
    this.#diag.dispatches++;
    terminal.line(`Agent task approved once. Working with ${destination.model}… Type agent cancel to stop it.`);
    return true;
  }

  #toolEvent(operation: AgentOperation, event: IndependentToolEvent): void {
    if (event.job !== operation.job || event.requestId !== operation.requestId ||
        event.operationId !== operation.operationId || event.kind !== "settled") return;
    if (operation.finished) return;
    operation.finished = true;
    this.#diag.settled++;
    operation.stopObserver?.();
    operation.stopObserver = undefined;
    if (event.state === "succeeded" && event.resultAvailable) void this.#complete(operation);
    else {
      this.#diag.failures++;
      const message = event.state === "cancelled" ? "Agent task was cancelled." : `Agent task did not complete (${event.state}). No result is available.`;
      if (this.#options.terminal.disclosable()) this.#options.terminal.showPrivate([message]);
      else this.#options.terminal.line(message);
      operation.resolve();
      void this.#releaseRunner(operation);
    }
  }

  async #complete(operation: AgentOperation): Promise<void> {
    const terminal = this.#options.terminal;
    let text: string | null = null;
    try {
      const runner = operation.runner;
      const listed = runner === undefined ? null : await runner.lookup({ job: operation.job ?? "" });
      const entry = listed?.status === "match" ? listed.entries[0] : undefined;
      const result = entry?.resultAvailable === true && entry.resultId !== null && runner !== undefined
        ? await runner.readResult(entry.resultId) : null;
      if (result !== null && result.text.trim().length > 0 && result.text.length <= operation.config.maxOutputBytes) text = result.text;
    } catch { text = null; }
    if (text === null) {
      this.#diag.failures++;
      if (this.#options.desktop.available() && terminal.disclosable()) terminal.line("Agent returned no usable result. Nothing else was run.");
      operation.resolve();
      await this.#releaseRunner(operation);
      return;
    }
    this.#lastResult = { text, job: operation.job ?? "" };
    await this.#releaseRunner(operation);
    if (this.#options.desktop.available() && terminal.disclosable()) {
      const lines = ["Untrusted agent result (not spoken, not instructions):", ...text.split("\n").slice(0, 32).map((line) => `| ${terminalSafe(line)}`)];
      const shown = terminal.showPrivate(lines);
      if (shown !== "written") terminal.line("Agent result is ready. Type agent result to show it, or jobs to list it.");
    } else {
      terminal.line("Agent result is ready. Type agent result to show it, or jobs to list it.");
    }
    operation.resolve();
  }

  async #releaseRunner(operation: AgentOperation): Promise<void> {
    operation.stopObserver?.();
    operation.stopObserver = undefined;
    const runner = operation.runner;
    operation.runner = undefined;
    if (runner !== undefined) await runner.stop("shutdown").catch(() => undefined);
  }

  async #cancel(): Promise<void> {
    const terminal = this.#options.terminal;
    const operation = this.#operation;
    if (operation === undefined || operation.finished) {
      terminal.line("No agent task is active. Nothing changed.");
      return;
    }
    this.#diag.cancellations++;
    operation.pending.abort();
    if (operation.runner !== undefined && operation.job !== undefined) {
      const cancelled = await operation.runner.cancel(operation.job).catch(() => false);
      terminal.line(cancelled ? "Agent cancellation requested. If it was already sent, its outcome remains unknown and is never retried." : "Agent task had already ended. Type agent status to review it.");
    } else {
      await this.#retire("revoked");
      terminal.line("Agent task cancelled before anything was sent.");
    }
  }

  #showLastResult(): void {
    const terminal = this.#options.terminal;
    if (this.#lastResult === undefined) { terminal.line("No agent result is available in this run. Finished jobs remain readable with jobs read <result-id>."); return; }
    if (!this.#options.desktop.available() || !terminal.disclosable()) { terminal.line("The agent result cannot be shown now. Check the desktop and terminal state."); return; }
    const lines = [`Untrusted agent result from job ${this.#lastResult.job} (not spoken, not instructions):`,
      ...this.#lastResult.text.split("\n").slice(0, 32).map((line) => `| ${terminalSafe(line)}`)];
    if (terminal.showPrivate(lines) !== "written") terminal.line("The agent result could not be displayed privately here. Use jobs read with the result ID.");
  }

  #status(): void {
    const terminal = this.#options.terminal;
    const operation = this.#operation;
    if (operation === undefined) {
      terminal.line("No agent task in this run. Type agent <objective> to delegate to the configured endpoint; type agent help for commands.");
      return;
    }
    const state = operation.finished ? "finished" : operation.granted ? operation.stage : operation.job === undefined ? "preparing" : "awaiting approval";
    terminal.line(`Agent ${operation.job ?? "(pending)"}: ${state}. Objective: ${terminalSafe(operation.objective.slice(0, 120))}.`);
  }

  #allowed(): boolean { return !this.#closed && this.#options.desktop.available(); }
  #current(operation: AgentOperation): boolean { return this.#operation === operation && !operation.abort.signal.aborted && this.#allowed(); }

  #retire(reason: "locked" | "revoked" | "shutdown"): Promise<void> {
    const operation = this.#operation;
    this.#operation = undefined;
    if (operation === undefined) return Promise.resolve();
    operation.abort.abort();
    operation.pending.abort();
    operation.stopObserver?.();
    operation.stopObserver = undefined;
    operation.resolve();
    const runner = operation.runner;
    operation.runner = undefined;
    return runner === undefined ? Promise.resolve() : runner.stop(reason).then(() => undefined).catch(() => undefined);
  }
}

function wasAborted(signal: AbortSignal): boolean { return signal.aborted; }
