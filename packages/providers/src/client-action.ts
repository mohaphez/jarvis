import { isProxy } from "node:util/types";

import { appendSpeechFragment, type MonotonicClock, SESSION_BOUNDS, type Speaker, type Timer, type WorkTicket } from "@jarvis/core";

export const CLIENT_ACTION_LIMITS = Object.freeze({ inputChars: 4_096, inputFragments: 16, inputAgeMs: 15_000 });

/** Untrusted transcript context for one local proposal, never an authorization or module input. */
export interface ClientActionRequest {
  readonly sessionId: string;
  readonly delegationId: string;
  readonly input: string;
  /** Revoked on settlement, deadline or session end. The host must withdraw outstanding consent. */
  readonly signal: AbortSignal;
}

export type ClientActionStatus = "confirmed" | "denied" | "unavailable" | "indeterminate";

export interface ClientActionResult {
  /** `confirmed` acknowledges successful execution of the exact owner-approved action, not approval alone. */
  readonly status: ClientActionStatus;
}

/** Trusted host only. Owns exact local consent, independent grants, execution and lock revocation. */
export type ClientActionHandler = (request: ClientActionRequest) => ClientActionResult | Promise<ClientActionResult>;

interface ActionSessionOptions {
  readonly handler: ClientActionHandler;
  readonly clock: MonotonicClock;
  readonly signal: AbortSignal;
  readonly beginWork: () => WorkTicket | undefined;
  readonly report: (delegationId: string, status: ClientActionStatus) => void;
}

interface PendingAction {
  readonly delegationId: string;
  readonly abort: AbortController;
  readonly ticket: WorkTicket;
  readonly deadlineAt: number;
  readonly expired: () => void;
  timer: Timer | undefined;
}

/** One bounded input candidate and one outstanding trusted-host proposal per voice session. */
export class ClientActionSession {
  readonly #options: ActionSessionOptions;
  readonly #onAbort = (): void => { this.stop(); };
  #closed = false;
  #input = "";
  #fragments = 0;
  #receivedAt: number | undefined;
  #blocked = false;
  #assistantSeen = false;
  #untimedAssistant = false;
  #assistantStart = -1;
  #lastUserStart = -1;
  #consumedStart = -1;
  #candidateTimed: boolean | undefined;
  #pending: PendingAction | undefined;

  constructor(options: ActionSessionOptions) {
    this.#options = options;
    options.signal.addEventListener("abort", this.#onAbort, { once: true });
    if (options.signal.aborted) this.stop();
  }

  observe(speaker: Speaker, text: string, startMs: number | undefined): void {
    if (this.#closed || text.length === 0) return;
    if (speaker === "assistant") {
      this.#clearInput();
      this.#assistantSeen = true;
      this.#untimedAssistant ||= startMs === undefined;
      this.#assistantStart = Math.max(this.#assistantStart, startMs ?? -1);
      return;
    }
    const now = this.#options.clock.now();
    if (this.#blocked || this.#untimedAssistant ||
        (this.#assistantSeen && (startMs === undefined || startMs <= this.#assistantStart)) ||
        (startMs !== undefined && startMs <= this.#consumedStart) ||
        (startMs !== undefined && startMs < this.#lastUserStart) ||
        (this.#candidateTimed !== undefined && this.#candidateTimed !== (startMs !== undefined)) ||
        (this.#receivedAt !== undefined && now - this.#receivedAt >= CLIENT_ACTION_LIMITS.inputAgeMs) ||
        this.#fragments >= CLIENT_ACTION_LIMITS.inputFragments ||
        this.#input.length + text.length > CLIENT_ACTION_LIMITS.inputChars) {
      this.#blockInput();
      return;
    }
    this.#receivedAt ??= now;
    this.#candidateTimed = startMs !== undefined;
    this.#lastUserStart = Math.max(this.#lastUserStart, startMs ?? -1);
    this.#fragments++;
    this.#input = appendSpeechFragment(this.#input, text);
  }

  propose(sessionId: string, delegationId: string): void {
    if (this.#closed) return;
    const { clock, report, beginWork, handler } = this.#options;
    const input = this.#input;
    const receivedAt = this.#receivedAt;
    const usable = !this.#blocked && input.trim().length > 0 && receivedAt !== undefined &&
      clock.now() - receivedAt < CLIENT_ACTION_LIMITS.inputAgeMs;
    this.#consumedStart = this.#lastUserStart;
    this.#blockInput();
    if (!usable || this.#pending !== undefined) {
      report(delegationId, "unavailable");
      return;
    }
    const ticket = beginWork();
    if (ticket === undefined) {
      report(delegationId, "unavailable");
      return;
    }
    const pending: PendingAction = {
      delegationId, ticket, abort: new AbortController(),
      deadlineAt: Math.min(ticket.deadlineAt, clock.now() + SESSION_BOUNDS.workMs),
      expired: () => { this.#settle(pending, "indeterminate"); },
      timer: undefined,
    };
    this.#pending = pending;
    ticket.signal.addEventListener("abort", pending.expired, { once: true });
    if (this.#isClosed() || ticket.signal.aborted || clock.now() >= pending.deadlineAt) {
      this.#settle(pending, "indeterminate");
      return;
    }
    pending.timer = clock.setTimer(pending.deadlineAt - clock.now(), pending.expired);
    try {
      const result = handler(Object.freeze({ sessionId, delegationId, input, signal: pending.abort.signal }));
      void Promise.resolve(result).then(
        (value) => { this.#settle(pending, resultStatus(value)); },
        () => { this.#settle(pending, "indeterminate"); },
      );
    } catch {
      this.#settle(pending, "indeterminate");
    }
  }

  stop(): void {
    this.#closed = true;
    this.#blockInput();
    this.#options.signal.removeEventListener("abort", this.#onAbort);
    const pending = this.#pending;
    if (pending !== undefined) this.#release(pending);
  }

  #isClosed(): boolean {
    return this.#closed;
  }

  #settle(pending: PendingAction, status: ClientActionStatus): void {
    if (this.#pending !== pending) return;
    const timely = !pending.ticket.signal.aborted && this.#options.clock.now() < pending.deadlineAt;
    const finished = this.#release(pending);
    if (!this.#closed && !this.#options.signal.aborted) {
      this.#options.report(pending.delegationId, timely && finished ? status : "indeterminate");
    }
  }

  #release(pending: PendingAction): boolean {
    this.#pending = undefined;
    pending.timer?.cancel();
    pending.ticket.signal.removeEventListener("abort", pending.expired);
    const finished = pending.ticket.finish();
    pending.abort.abort();
    return finished;
  }

  #clearInput(): void {
    this.#input = "";
    this.#fragments = 0;
    this.#receivedAt = undefined;
    this.#candidateTimed = undefined;
    this.#blocked = false;
  }

  #blockInput(): void {
    this.#clearInput();
    this.#blocked = true;
  }
}

function resultStatus(value: unknown): ClientActionStatus {
  if (typeof value !== "object" || value === null || isProxy(value) || Array.isArray(value)) return "indeterminate";
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 1 || keys[0] !== "status") return "indeterminate";
  const descriptor = Object.getOwnPropertyDescriptor(value, "status");
  const status: unknown = descriptor?.value;
  switch (status) {
    case "confirmed":
    case "denied":
    case "unavailable":
    case "indeterminate":
      return status;
    default:
      return "indeterminate";
  }
}
