import type { MonotonicClock, Timer } from "@jarvis/core";

/** How long after the user's turn ended without a reply before the waiting notice shows. */
export const REPLY_NOTICE_MS = 2_000;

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
 * Delayed-reply status for one session, per user turn.
 *
 * - `userTurnStarted` opens a turn: not answered yet, and any delay or notice is cancelled.
 * - `assistantOutput` marks the open turn answered, even when it arrives before the end of the
 *   user's turn is known (a quick reply inside the speech detector's quiet hangover, or a
 *   transcript that lags behind its audio).
 * - `userTurnEnded` starts the notice delay only for a turn that is still unanswered.
 *
 * At most one timer and two flags. `close` is final: the timer is cancelled and later calls do
 * nothing, so a callback that runs after the session ended cannot rearm it. The notice is
 * status only; it never speaks, retries or sends anything.
 */
export class ReplyWait {
  readonly #clock: MonotonicClock;
  readonly #counters: WaitCounters;
  readonly #listener: WaitListener;
  #timer: Timer | undefined;
  #waiting = false;
  #answered = false;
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

  userTurnStarted(): void {
    if (this.#closed) {
      return;
    }
    this.#answered = false;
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
    if (this.#closed || this.#answered || this.#timer !== undefined || this.#waiting) {
      return;
    }
    this.#timer = this.#clock.setTimer(REPLY_NOTICE_MS, () => {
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
    this.#timer?.cancel();
    this.#timer = undefined;
    if (this.#waiting) {
      this.#waiting = false;
      this.#listener(false, outcome);
    }
  }
}
