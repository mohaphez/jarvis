import { type MonotonicClock, SESSION_BOUNDS, type Timer } from "@jarvis/core";
import {
  CLIENT_ACTION_LIMITS,
  type ClientActionRequest,
  type ClientActionResult,
} from "@jarvis/providers";

import { PHRASE_LIMIT, type PhraseTurn } from "./controls.js";

/** Maximum wait for either half of a completed-turn/delegation match. */
export const ACTION_TURN_MATCH_MS = 2_000;

/** A completed local turn proposed to trusted owner UI, never to a module. */
export interface ConversationActionRequest extends ClientActionRequest {
  /** Local engine identity. The provider's string sessionId is a separate identity. */
  readonly session: number;
}

export type ConversationActionHandler = (
  request: ConversationActionRequest,
) => ClientActionResult | Promise<ClientActionResult>;

export type LocalProposalHandler = (request: {
  readonly session: number;
  readonly input: string;
  readonly signal: AbortSignal;
  /** Monotonic time the completed turn first opened, for freshness checks of a clarification. */
  readonly startedAt: number;
  /** When this turn's local speech began, or undefined when it was text-only. */
  readonly speechStartedAt: number | undefined;
}) => boolean;

interface LocalProposal {
  readonly abort: AbortController;
  readonly timer: Timer;
}

interface PendingMatch {
  request: ClientActionRequest | undefined;
  readonly signal: AbortSignal;
  readonly abort: AbortController;
  readonly resolve: (result: ClientActionResult) => void;
  readonly onAbort: () => void;
  readonly matchUntil: number;
  readonly deadlineAt: number;
  timer: Timer | undefined;
  invoked: boolean;
}

/** Per-local-session matching only. PhraseControls and the provider own assembly and replay IDs. */
export class ActionTurn {
  readonly #clock: MonotonicClock;
  readonly #session: number;
  readonly #handler: ConversationActionHandler | undefined;
  readonly #localProposal: LocalProposalHandler | undefined;
  readonly #onRejected: ((turn: PhraseTurn, reason: "closed" | "overlap" | "blocked" | "noSpeech" | "control" | "invalid" | "stale") => void) | undefined;
  #localPending: LocalProposal | undefined;
  #localAttempted = false;
  #speaking = false;
  #revision = 0;
  #closed = false;
  #open = false;
  #blocked = false;
  #overlap = false;
  #claimed = false;
  #candidate: PhraseTurn | undefined;
  #candidateExpiresAt = 0;
  #candidateTimer: Timer | undefined;
  #pending: PendingMatch | undefined;

  constructor(
    clock: MonotonicClock,
    session: number,
    handler: ConversationActionHandler | undefined,
    localProposal?: LocalProposalHandler,
    onRejected?: (turn: PhraseTurn, reason: "closed" | "overlap" | "blocked" | "noSpeech" | "control" | "invalid" | "stale") => void,
  ) {
    this.#clock = clock;
    this.#session = session;
    this.#handler = handler;
    this.#localProposal = localProposal;
    this.#onRejected = onRejected;
  }

  userActivity(): void {
    if (this.#closed) return;
    if (!this.#open) {
      this.#open = true;
      this.#blocked = false;
      this.#overlap = false;
      this.#claimed = false;
      this.#localAttempted = false;
    }
    this.#withdraw();
  }

  invalidate(): void {
    this.#blocked = true;
    this.#overlap = false;
    this.#withdraw();
  }

  /** Mark a genuine local-speech/assistant-playback overlap; new speech must not clear this. */
  overlap(): void {
    this.#blocked = true;
    this.#overlap = true;
    this.#withdraw();
  }

  speechStarted(): void {
    this.#speaking = true;
    this.userActivity();
  }

  speechEnded(): void {
    this.#speaking = false;
  }

  assistantOutput(): void {
    if (this.#localProposal !== undefined &&
        (this.#localPending !== undefined || (this.#open && !this.#speaking))) return;
    this.invalidate();
  }

  complete(turn: PhraseTurn): void {
    if (this.#closed) {
      this.#notifyReject(turn, "closed");
      return;
    }
    this.#open = false;
    const pending = this.#pending;
    if (this.#blocked || !turn.localSpeech || turn.control !== undefined ||
        turn.phrase.trim().length === 0 || turn.phrase.length > PHRASE_LIMIT ||
        this.#clock.now() - turn.startedAt >= CLIENT_ACTION_LIMITS.inputAgeMs) {
      const blockedOverlap = this.#blocked && this.#overlap;
      const reason = this.#blocked ? (blockedOverlap ? "overlap" : "blocked")
        : !turn.localSpeech ? "noSpeech"
          : turn.control !== undefined ? "control"
            : turn.phrase.trim().length === 0 || turn.phrase.length > PHRASE_LIMIT ? "invalid" : "stale";
      this.#overlap = false;
      this.#withdraw();
      this.#notifyReject(turn, reason);
      return;
    }
    if (this.#proposeLocal(turn)) return;
    if (pending !== undefined) {
      if (pending.request?.input === turn.phrase) this.#invoke(pending);
      else this.#withdraw();
    } else if (!this.#claimed && this.#handler !== undefined) {
      this.#candidate = turn;
      this.#candidateExpiresAt = this.#clock.now() + ACTION_TURN_MATCH_MS;
      this.#candidateTimer = this.#clock.setTimer(ACTION_TURN_MATCH_MS, () => {
        if (this.#candidate === turn) this.#forgetCandidate();
      });
    }
  }

  propose(request: ClientActionRequest): Promise<ClientActionResult> {
    if (this.#handler === undefined || this.#closed || request.signal.aborted || this.#blocked || this.#claimed ||
        this.#pending !== undefined || (!this.#open && this.#candidate === undefined) ||
        request.input.length > PHRASE_LIMIT || request.input.trim().length === 0 ||
        (this.#candidate !== undefined && this.#clock.now() >= this.#candidateExpiresAt)) {
      if (this.#candidate !== undefined && this.#clock.now() >= this.#candidateExpiresAt) this.#forgetCandidate();
      return Promise.resolve({ status: "unavailable" });
    }
    this.#claimed = true;
    const candidate = this.#candidate;
    this.#forgetCandidate();
    return new Promise((resolve) => {
      const pending: PendingMatch = {
        request, signal: request.signal, resolve, abort: new AbortController(), invoked: false, timer: undefined,
        matchUntil: this.#clock.now() + ACTION_TURN_MATCH_MS,
        deadlineAt: this.#clock.now() + SESSION_BOUNDS.workMs,
        onAbort: () => { this.#finish(pending, { status: pending.invoked ? "indeterminate" : "unavailable" }); },
      };
      this.#pending = pending;
      request.signal.addEventListener("abort", pending.onAbort, { once: true });
      pending.timer = this.#clock.setTimer(ACTION_TURN_MATCH_MS, pending.onAbort);
      if (request.signal.aborted) pending.onAbort();
      else if (candidate !== undefined) {
        if (candidate.phrase === request.input &&
            this.#clock.now() - candidate.startedAt < CLIENT_ACTION_LIMITS.inputAgeMs) this.#invoke(pending);
        else this.#withdraw();
      }
    });
  }

  #notifyReject(
    turn: PhraseTurn,
    reason: "closed" | "overlap" | "blocked" | "noSpeech" | "control" | "invalid" | "stale",
  ): void {
    try {
      this.#onRejected?.(turn, reason);
    } catch {
      // Observation callback failure cannot change rejection or retain the turn.
    }
  }

  /** Withdraw pending approval only. Independently granted jobs belong to their own owner. */
  #withdraw(): void {
    this.#revision++;
    this.#forgetCandidate();
    this.#forgetLocal();
    const pending = this.#pending;
    if (pending !== undefined) pending.onAbort();
  }

  close(): void {
    this.#closed = true;
    this.invalidate();
  }

  #invoke(pending: PendingMatch): void {
    const request = pending.request;
    const handler = this.#handler;
    if (handler === undefined || this.#pending !== pending || request === undefined || request.signal.aborted || pending.invoked) return;
    if (this.#clock.now() >= pending.matchUntil) {
      pending.onAbort();
      return;
    }
    pending.invoked = true;
    pending.timer?.cancel();
    pending.timer = this.#clock.setTimer(pending.deadlineAt - this.#clock.now(), pending.onAbort);
    const proposal = Object.freeze({ ...request, session: this.#session, signal: pending.abort.signal });
    pending.request = undefined;
    try {
      const result = handler(proposal);
      void Promise.resolve(result).then(
        (value) => { this.#finish(pending, value); },
        () => { this.#finish(pending, { status: "indeterminate" }); },
      );
    } catch {
      this.#finish(pending, { status: "indeterminate" });
    }
  }

  #proposeLocal(turn: PhraseTurn): boolean {
    const handler = this.#localProposal;
    if (handler === undefined || this.#localAttempted) return false;
    this.#localAttempted = true;
    const previouslyClaimed = this.#claimed;
    this.#claimed = true;
    const proposal: LocalProposal = {
      abort: new AbortController(),
      timer: this.#clock.setTimer(SESSION_BOUNDS.workMs, () => {
        if (this.#localPending === proposal) this.#forgetLocal();
      }),
    };
    this.#localPending = proposal;
    const revision = this.#revision;
    let consumed: unknown;
    try {
      consumed = handler(Object.freeze({
        session: this.#session,
        input: turn.phrase,
        signal: proposal.abort.signal,
        startedAt: turn.startedAt,
        speechStartedAt: turn.speechStartedAt,
      }));
    } catch {
      this.invalidate();
      return true;
    }
    if (this.#revision !== revision || this.#localPending !== proposal || this.#closed || this.#blocked) return true;
    if (consumed === true) {
      this.#forgetCandidate();
      this.#pending?.onAbort();
      return true;
    }
    if (consumed !== false) {
      this.invalidate();
      return true;
    }
    this.#claimed = previouslyClaimed;
    this.#forgetLocal();
    return this.#revision !== revision;
  }

  #forgetLocal(): void {
    const proposal = this.#localPending;
    this.#localPending = undefined;
    proposal?.timer.cancel();
    proposal?.abort.abort();
  }

  #finish(pending: PendingMatch, result: ClientActionResult): void {
    if (this.#pending !== pending) return;
    this.#pending = undefined;
    pending.timer?.cancel();
    pending.signal.removeEventListener("abort", pending.onAbort);
    pending.request = undefined;
    pending.resolve(this.#clock.now() < pending.deadlineAt ? result : { status: "indeterminate" });
    pending.abort.abort();
  }

  #forgetCandidate(): void {
    this.#candidate = undefined;
    this.#candidateTimer?.cancel();
    this.#candidateTimer = undefined;
  }
}
