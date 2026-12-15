import type { MonotonicClock, Timer } from "./clock.js";

/** How long before an idle deadline its optional local check-in is emitted. */
export const CHECK_IN_LEAD_MS = 5_000;

export interface SessionIdleOptions {
  readonly clock: MonotonicClock;
  readonly idleMs: number;
  readonly checkIn: boolean;
  readonly onCheckIn: () => void;
  readonly onIdle: () => void;
}

/**
 * One session's connected-time and inactivity deadlines. Activity only moves the timestamp;
 * the existing timers observe it, so per-frame adapter signals never create or replace timers.
 * The optional check-in is emitted at most once per session and never moves the idle deadline.
 */
export class SessionIdle {
  readonly #clock: MonotonicClock;
  readonly #idleMs: number;
  readonly #checkIn: boolean;
  readonly #onCheckIn: () => void;
  readonly #onIdle: () => void;
  #connectedAt: number | undefined;
  #lastActivityAt = 0;
  #idleTimer: Timer | undefined;
  #checkInTimer: Timer | undefined;

  constructor(options: SessionIdleOptions) {
    this.#clock = options.clock;
    this.#idleMs = options.idleMs;
    this.#checkIn = options.checkIn;
    this.#onCheckIn = options.onCheckIn;
    this.#onIdle = options.onIdle;
  }

  /** Start both idle timing and connected elapsed time when the provider confirms the session. */
  start(): void {
    if (this.#connectedAt !== undefined) {
      return;
    }
    const now = this.#clock.now();
    this.#connectedAt = now;
    this.#lastActivityAt = now;
    this.#idleTimer = this.#clock.setTimer(this.#idleMs, () => {
      this.#idleTimer = undefined;
      this.#checkIdle();
    });
    if (this.#checkIn) {
      this.#scheduleCheckIn(Math.max(0, this.#idleMs - CHECK_IN_LEAD_MS));
    }
  }

  /** Record genuine user activity or audible playback. Signals before connection are ignored. */
  activity(): void {
    if (this.#connectedAt !== undefined) {
      this.#lastActivityAt = this.#clock.now();
    }
  }

  /** Milliseconds between provider start and local invalidation; setup and teardown are excluded. */
  connectedMs(): number {
    return this.#connectedAt === undefined ? 0 : Math.max(0, Math.round(this.#clock.now() - this.#connectedAt));
  }

  /** Final for this session. Late timer callbacks have no live session to act on. */
  cancel(): void {
    this.#idleTimer?.cancel();
    this.#checkInTimer?.cancel();
    this.#idleTimer = undefined;
    this.#checkInTimer = undefined;
  }

  #scheduleCheckIn(delayMs: number): void {
    this.#checkInTimer = this.#clock.setTimer(delayMs, () => {
      this.#checkInTimer = undefined;
      const remaining = this.#remaining();
      if (remaining > CHECK_IN_LEAD_MS) {
        this.#scheduleCheckIn(remaining - CHECK_IN_LEAD_MS);
      } else if (remaining > 0) {
        this.#onCheckIn();
      }
    });
  }

  #checkIdle(): void {
    const remaining = this.#remaining();
    if (remaining > 0) {
      this.#idleTimer = this.#clock.setTimer(remaining, () => {
        this.#idleTimer = undefined;
        this.#checkIdle();
      });
    } else {
      this.#onIdle();
    }
  }

  #remaining(): number {
    return this.#connectedAt === undefined ? 0 : this.#lastActivityAt + this.#idleMs - this.#clock.now();
  }
}
