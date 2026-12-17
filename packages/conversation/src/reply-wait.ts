import type { MonotonicClock, Timer } from "@jarvis/core";

/** How long after the latest user activity without a reply before the waiting notice shows. */
export const REPLY_NOTICE_MS = 5_000;

/**
 * Why a waiting notice ended:
 * - `answered`: assistant audio or text arrived.
 * - `cancelled`: the user spoke again or asked Jarvis to stop talking.
 * - `muted`: the session ended because capture was muted.
 * - `ended`: the session ended for any other reason.
 */
export type WaitOutcome = "answered" | "cancelled" | "muted" | "ended";

export type WaitListener = (waiting: boolean, outcome: WaitOutcome | null) => void;

/** Notices shown, shared by every session's {@link ReplyWait}. */
export interface WaitCounters {
  notices: number;
}

/**
 * Where the latest user turn stands, independent of the delayed notice display:
 * - `none`: no user turn yet in this session (initial silence).
 * - `unanswered`: a turn is open without assistant output, before or after the notice delay.
 * - `waiting`: unanswered and the delayed notice is showing.
 * - `cancelled`: the wait was cancelled ("stop talking") since the turn started.
 * - `answered`: assistant output was seen since the turn started.
 */
export type TurnPhase = "none" | "unanswered" | "waiting" | "cancelled" | "answered";

/**
 * Delayed-reply status for one session, per user turn.
 *
 * - `userTurnStarted` opens a turn: not answered yet, and any delay or notice is cancelled.
 * - `assistantOutput` marks the open turn answered, even when it arrives before the end of the
 *   user's turn is known (a quick reply inside the speech detector's quiet hangover, or a
 *   transcript that lags behind its audio).
 * - `userTurnEnded` restarts the notice delay only for a turn that is still unanswered. Text-only
 *   fragments therefore get one quiet interval after the latest fragment, not after the first.
 *
 * At most one timer is pending. A generation invalidates every cancelled or replaced callback,
 * including one a clock already queued. `close` is final: later calls do nothing. The notice is
 * status only; it never speaks, retries or sends anything.
 */
export class ReplyWait {
  readonly #clock: MonotonicClock;
  readonly #counters: WaitCounters;
  readonly #listener: WaitListener;
  #timer: Timer | undefined;
  #generation = 0;
  #waiting = false;
  #answered = false;
  #opened = false;
  #cancelled = false;
  #closed = false;

  constructor(clock: MonotonicClock, counters: WaitCounters, listener: WaitListener) {
    this.#clock = clock;
    this.#counters = counters;
    this.#listener = listener;
  }

  get waiting(): boolean {
    return this.#waiting;
  }

  /** Assistant output was seen since the open turn started. */
  get answered(): boolean {
    return this.#answered;
  }

  get phase(): TurnPhase {
    if (!this.#opened) {
      return "none";
    }
    if (this.#cancelled) {
      return "cancelled";
    }
    if (this.#waiting) {
      return "waiting";
    }
    return this.#answered ? "answered" : "unanswered";
  }

  userTurnStarted(): void {
    if (this.#closed) {
      return;
    }
    this.#answered = false;
    this.#opened = true;
    this.#cancelled = false;
    this.#settle("cancelled");
  }

  assistantOutput(): void {
    if (this.#closed) {
      return;
    }
    this.#answered = true;
    this.#settle("answered");
  }

  userTurnEnded(): void {
    if (this.#closed || this.#answered || this.#waiting) {
      return;
    }
    this.#timer?.cancel();
    const generation = ++this.#generation;
    this.#timer = this.#clock.setTimer(REPLY_NOTICE_MS, () => {
      if (this.#generation !== generation) {
        return;
      }
      this.#timer = undefined;
      if (this.#closed || this.#answered) {
        return;
      }
      this.#waiting = true;
      this.#counters.notices++;
      this.#listener(true, null);
    });
  }

  /** End any delay or notice without closing the turn (for example "stop talking"). */
  cancel(): void {
    if (!this.#closed) {
      this.#cancelled = this.#opened;
      this.#settle("cancelled");
    }
  }

  /** The session ended. Final; reports the outcome only when a notice was showing. */
  close(outcome: WaitOutcome): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#settle(outcome);
  }

  #settle(outcome: WaitOutcome): void {
    this.#generation++;
    this.#timer?.cancel();
    this.#timer = undefined;
    if (this.#waiting) {
      this.#waiting = false;
      this.#listener(false, outcome);
    }
  }
}
