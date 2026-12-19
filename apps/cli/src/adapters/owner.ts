import { randomUUID } from "node:crypto";

import type { ConversationActionRequest } from "@jarvis/conversation";
import type { LocalEvent } from "@jarvis/mcp";
import type { ClientActionResult } from "@jarvis/providers";
import type { ProfileOwnership } from "@jarvis/security";

import type { DesktopJobs } from "../desktop-jobs.js";
import { ReviewedModuleBroker, type ReviewedModulePin } from "../modules/broker.js";
import type { JobQuestion, JobsTerminal } from "../owner-jobs.js";
import type { ReviewedInstalledAdapter } from "./registry.js";

interface AdapterOperation {
  readonly abort: AbortController;
  readonly signal: AbortSignal;
  readonly mode: "review" | "hands-free";
  readonly fields: Readonly<Record<string, string>>;
  readonly idempotencyKey: string;
  readonly resolve: (result: ClientActionResult) => void;
}

export interface AdapterOwnerOptions {
  readonly ownership: ProfileOwnership;
  readonly profilePath: string;
  readonly storePath: string;
  readonly desktop: DesktopJobs;
  readonly terminal: JobsTerminal;
  readonly adapter: ReviewedInstalledAdapter;
}

/** One reviewed installed local-actions adapter beyond Timer, using the shared contract broker. */
export class ReviewedAdapterOwner {
  readonly #options: AdapterOwnerOptions;
  readonly #pin: ReviewedModulePin;
  #broker: ReviewedModuleBroker | undefined;
  #brokerGeneration = 0;
  #operation: AdapterOperation | undefined;
  #retiring: Promise<void> = Promise.resolve();
  #work: Promise<void> = Promise.resolve();
  #closed = false;
  #lifecycleAbort = new AbortController();
  #eventsSeen = new Set<string>();
  readonly #diag = {
    requests: 0,
    dispatches: 0,
    settled: 0,
    refusals: 0,
    failures: 0,
    events: 0,
    reconciliation: 0,
    deliveryAttempts: 0,
    deliveryAccepted: 0,
    deliveryRefused: 0,
  };

  constructor(options: AdapterOwnerOptions) {
    this.#options = options;
    const pin = options.adapter.pin;
    this.#pin = Object.freeze({
      module: pin.module, version: pin.version, sha256: pin.sha256, capability: pin.capability,
      server: pin.server, actions: pin.actions, fingerprint: pin.fingerprint,
    });
  }

  diagnostics(): Readonly<Record<string, number>> {
    const prefix = this.#options.adapter.diagnosticsPrefix;
    return Object.freeze({
      [`${prefix}Requests`]: this.#diag.requests,
      [`${prefix}Dispatches`]: this.#diag.dispatches,
      [`${prefix}Settled`]: this.#diag.settled,
      [`${prefix}Refusals`]: this.#diag.refusals,
      [`${prefix}Failures`]: this.#diag.failures,
      [`${prefix}Events`]: this.#diag.events,
      [`${prefix}Reconciliation`]: this.#diag.reconciliation,
      [`${prefix}DeliveryAttempts`]: this.#diag.deliveryAttempts,
      [`${prefix}DeliveryAccepted`]: this.#diag.deliveryAccepted,
      [`${prefix}DeliveryRefused`]: this.#diag.deliveryRefused,
    });
  }

  async supportsVoiceActions(): Promise<boolean> {
    if (this.#closed) return false;
    try {
      const probe = new ReviewedModuleBroker({
        storePath: this.#options.storePath, profilePath: this.#options.profilePath,
        pin: this.#pin, isAllowed: () => false, onEvent: () => undefined, lifetimeMs: 1_000,
      });
      return (await probe.verifyInstallation()).ok;
    } catch { return false; }
  }

  invalidate(): void { /* No queued local-adapter output to invalidate. */ }
  turnChanged(): void { /* Results are shown once from a current module receipt. */ }

  typed(fields: unknown): void {
    const adapter = this.#options.adapter;
    const valid = adapter.validateFields(fields);
    if (valid === null) {
      this.#options.terminal.line(`Use ${adapter.command} <text>, at most 300 printable characters.`);
      return;
    }
    void this.#run(valid, undefined, "review").then((result) => {
      if (result.status === "confirmed") this.#options.terminal.line(`${adapter.label} completed.`);
    });
  }

  localProposal(fields: unknown, signal: AbortSignal, mode: "review" | "hands-free"): void {
    const valid = this.#options.adapter.validateFields(fields);
    if (signal.aborted || valid === null) return;
    void this.#run(valid, signal, mode).then((result) => {
      if (mode !== "hands-free" || signal.aborted || !this.#options.terminal.disclosable()) return;
      if (result.status === "unavailable" || result.status === "denied") this.#options.terminal.line(`${this.#options.adapter.label} was not started.`);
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
    return this.#run(valid, request.signal, "review");
  }

  #brokerInstance(): ReviewedModuleBroker {
    if (this.#broker !== undefined && !this.#broker.closed) return this.#broker;
    const broker = new ReviewedModuleBroker({
      storePath: this.#options.storePath,
      profilePath: this.#options.profilePath,
      pin: this.#pin,
      isAllowed: () => this.#brokerAllowed(),
      onEvent: (event) => { this.#onEvent(event); },
      lifetimeMs: 3_600_000,
    });
    this.#broker = broker;
    this.#brokerGeneration++;
    return broker;
  }

  #brokerAllowed(): boolean {
    if (this.#closed) return false;
    try { return this.#options.desktop.allowsVoice(this.#options.adapter.action) || this.#options.desktop.available(); } catch { return false; }
  }

  #allowed(mode: "review" | "hands-free"): boolean {
    if (this.#closed) return false;
    try {
      return mode === "hands-free" ? this.#options.desktop.allowsVoice(this.#options.adapter.action)
        : this.#options.desktop.available() && this.#options.desktop.allowsVoice(this.#options.adapter.action);
    } catch { return false; }
  }

  #onEvent(event: LocalEvent): void {
    this.#diag.events++;
    if (this.#eventsSeen.has(event.eventId)) return;
    this.#eventsSeen.add(event.eventId);
    if (this.#eventsSeen.size > 512) {
      const first = this.#eventsSeen.values().next().value;
      if (first !== undefined) this.#eventsSeen.delete(first);
    }
  }

  async #run(fields: Readonly<Record<string, string>>, proposalSignal: AbortSignal | undefined, mode: "review" | "hands-free"): Promise<ClientActionResult> {
    const adapter = this.#options.adapter;
    const terminal = this.#options.terminal;
    this.#diag.requests++;
    if (mode === "hands-free" && proposalSignal?.aborted !== false) {
      this.#diag.refusals++;
      return { status: "denied" };
    }
    if (!this.#allowed(mode) || !terminal.disclosable() || (this.#operation !== undefined)) {
      this.#diag.refusals++;
      terminal.line(!this.#allowed(mode)
        ? `${adapter.label} not started. ${this.#options.desktop.guidance()}`
        : `A ${adapter.label} request or question is already active. Nothing new was started.`);
      return { status: "unavailable" };
    }
    await this.#retiring;
    if (this.#closed || !this.#allowed(mode) || !terminal.disclosable()) return { status: "unavailable" };
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, this.#lifecycleAbort.signal, AbortSignal.timeout(10_000)]);
    let resolve: (value: ClientActionResult) => void = () => undefined;
    const result = new Promise<ClientActionResult>((settle) => { resolve = settle; });
    const operation: AdapterOperation = { abort, signal, mode, fields, idempotencyKey: `jarvis-${randomUUID()}`, resolve };
    this.#operation = operation;
    const withdrawn = (): void => {
      if (this.#operation !== operation) return;
      operation.abort.abort();
      this.#operation = undefined;
      operation.resolve({ status: "denied" });
    };
    proposalSignal?.addEventListener("abort", withdrawn, { once: true });
    if (proposalSignal?.aborted === true) withdrawn();
    this.#work = this.#execute(operation, proposalSignal).catch(() => {
      this.#diag.failures++;
      if (this.#operation === operation) this.#operation = undefined;
      operation.resolve({ status: "unavailable" });
      terminal.line(`${adapter.label} preparation or storage failed. Nothing was retried.`);
    }).finally(() => {
      proposalSignal?.removeEventListener("abort", withdrawn);
      if (this.#operation === operation) this.#operation = undefined;
    });
    return result;
  }

  async #execute(operation: AdapterOperation, proposalSignal: AbortSignal | undefined): Promise<void> {
    const adapter = this.#options.adapter;
    const terminal = this.#options.terminal;
    if (isAborted(operation.signal)) { operation.resolve({ status: "denied" }); return; }
    if (!this.#allowed(operation.mode)) { this.#diag.refusals++; terminal.line(`${adapter.label} unavailable. ${this.#options.desktop.guidance()}`); operation.resolve({ status: "unavailable" }); return; }
    if (operation.mode === "review") {
      if (!(await this.#confirm(operation, proposalSignal))) {
        operation.abort.abort();
        if (this.#operation === operation) this.#operation = undefined;
        operation.resolve({ status: "denied" });
        return;
      }
      if (isAborted(operation.signal) || !this.#allowed(operation.mode) || !terminal.disclosable()) { operation.resolve({ status: "denied" }); return; }
    }
    const broker = this.#brokerInstance();
    const generation = broker.generation;
    this.#diag.dispatches++;
    const beforeEffect = (): boolean => !isAborted(operation.signal) && this.#allowed(operation.mode) && terminal.disclosable();
    const outcome = await broker.call("text_stats.analyze", {
      contract: "jarvis.local-actions/1", text: operation.fields["text"] ?? "", idempotencyKey: operation.idempotencyKey,
    }, operation.signal, { effect: true, beforeEffect });
    if (isAborted(operation.signal)) { operation.resolve({ status: "indeterminate" }); return; }
    if (!this.#allowed(operation.mode) || !terminal.disclosable()) {
      this.#diag.refusals++;
      operation.resolve({ status: "unavailable" });
      return;
    }
    if (outcome.kind === "receipt" && outcome.receipt.accepted) {
      if (broker.generation !== generation) this.#diag.reconciliation++;
      const structured = outcome.receipt as unknown;
      if (!adapter.acceptResult({ text: operation.fields["text"] ?? "" }, structured, false)) {
        this.#diag.failures++;
        terminal.line(`${adapter.label} returned an unrecognized result. Nothing else was run.`);
        operation.resolve({ status: "indeterminate" });
        return;
      }
      const text = adapter.resultText(structured);
      if (text === null) {
        this.#diag.failures++;
        operation.resolve({ status: "indeterminate" });
        return;
      }
      this.#diag.settled++;
      this.#diag.deliveryAttempts++;
      const shown = terminal.showPrivate([text]);
      if (shown === "written") this.#diag.deliveryAccepted++;
      else {
        this.#diag.deliveryRefused++;
        terminal.line(`${adapter.label} finished.`);
      }
      operation.resolve({ status: "confirmed" });
      return;
    }
    if (outcome.kind === "receipt") {
      this.#diag.refusals++;
      const code = outcome.receipt.code ?? "refused";
      terminal.line(`${adapter.label} not completed [${code}]. Nothing else was run.`);
      operation.resolve({ status: "denied" });
      return;
    }
    if (outcome.kind === "not_sent" || outcome.kind === "unauthorized") {
      this.#diag.refusals++;
      terminal.line(`${adapter.label} was not started. The installation, approval or authority changed.`);
      operation.resolve({ status: "unavailable" });
      return;
    }
    // Lost/error: never invent success; reconcile by the module's status action.
    this.#diag.failures++;
    const reconciled = await this.#reconcile(operation);
    if (reconciled !== null) { operation.resolve(reconciled); return; }
    terminal.line(`${adapter.label} outcome is unconfirmed. Nothing was retried.`);
    operation.resolve({ status: "indeterminate" });
  }

  async #reconcile(operation: AdapterOperation): Promise<ClientActionResult | null> {
    const adapter = this.#options.adapter;
    const broker = this.#broker;
    if (broker === undefined || broker.closed) return null;
    this.#diag.reconciliation++;
    try {
      const outcome = await broker.call("text_stats.status", { contract: "jarvis.local-actions/1", idempotencyKey: operation.idempotencyKey }, AbortSignal.timeout(5_000));
      if (outcome.kind === "receipt" && outcome.receipt.accepted) {
        const text = adapter.resultText(outcome.receipt);
        if (text === null) return null;
        const terminal = this.#options.terminal;
        if (this.#allowed(operation.mode) && terminal.disclosable()) {
          if (terminal.showPrivate([text]) === "written") this.#diag.deliveryAccepted++;
          else terminal.line(text);
        }
        return { status: "confirmed" };
      }
    } catch { /* leave unknown */ }
    return null;
  }

  async #confirm(operation: AdapterOperation, proposalSignal: AbortSignal | undefined): Promise<boolean> {
    const adapter = this.#options.adapter;
    const text = operation.fields["text"] ?? "";
    const terminal = this.#options.terminal;
    const custom: JobQuestion = {
      lines: [
        `Jarvis proposes one local ${adapter.label} request:`,
        `  Text (${String(text.length)} characters): ${text}`,
        `  Module: ${adapter.pin.module} ${adapter.pin.version}; capability ${adapter.pin.capability} [local].`,
        "  No network, account, device, provider or paid operation is requested. Nothing is saved to jobs history.",
      ],
      prompt: "Type run to approve this request; anything else declines [decline]: ",
      word: "run",
      accepted: "Approved once for this request.",
      declined: "Declined. Nothing was sent.",
      withdrawn: "Question closed. Nothing was sent.",
    };
    const confirmed = await terminal.confirm(custom, AbortSignal.any([operation.signal, ...(proposalSignal === undefined ? [] : [proposalSignal])]));
    return confirmed && !isAborted(operation.signal) && this.#allowed(operation.mode) && terminal.disclosable();
  }

  withdrawQuestion(): void {
    const operation = this.#operation;
    if (operation === undefined) return;
    operation.abort.abort();
    this.#operation = undefined;
    operation.resolve({ status: "denied" });
  }

  revoke(reason: "locked" | "revoked" | "shutdown"): void {
    switch (reason) {
      case "locked":
      case "revoked":
      case "shutdown":
        void this.#retire();
        break;
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#retire();
    await this.#work;
  }

  #retire(): Promise<void> {
    this.#lifecycleAbort.abort();
    this.#lifecycleAbort = new AbortController();
    const operation = this.#operation;
    this.#operation = undefined;
    if (operation !== undefined) {
      operation.abort.abort();
      operation.resolve({ status: "denied" });
    }
    const broker = this.#broker;
    this.#broker = undefined;
    this.#retiring = Promise.allSettled([this.#retiring, this.#work, broker?.stop() ?? Promise.resolve()]).then(() => undefined);
    return this.#retiring;
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted; }
