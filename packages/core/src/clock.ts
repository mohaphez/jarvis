/** A cancellable one-shot timer. `cancel` is idempotent. */
export interface Timer {
  cancel(): void;
}

/**
 * Monotonic time in milliseconds plus one-shot timers. Wall-clock changes never move
 * session deadlines. Journeys supply a synthetic clock; the default uses the platform's.
 */
export interface MonotonicClock {
  now(): number;
  setTimer(delayMs: number, callback: () => void): Timer;
}

export const systemClock: MonotonicClock = {
  now: () => performance.now(),
  setTimer(delayMs, callback) {
    const handle = setTimeout(callback, Math.max(0, delayMs));
    return {
      cancel: () => {
        clearTimeout(handle);
      },
    };
  },
};
