/**
 * Clocked outbound audio for the peer child: one frame per slot of `frameMs` on the child's
 * own monotonic clock, never at the rate frames arrive from capture or IPC.
 *
 * - Slots are counted, not inferred from the queue. When a tick runs one or more whole slots
 *   late (the process stalled), those slots are skipped: as many of the oldest queued frames
 *   are dropped, and the RTP gap reports the skipped slots honestly. The clock then restarts
 *   from the actual tick time.
 * - Consecutive sends are never closer than `minSpacingMs`, measured from the actual send.
 *   A late tick therefore cannot catch up by sending frames back to back.
 * - The queue holds at most `capacity` frames; when full the oldest is dropped. A frame older
 *   than `maxAgeMs` since capture (shared monotonic stamp) is dropped instead of sent.
 * - Every send first asks `send`, which may refuse (for example after a revocation it has
 *   just observed); `revoke` drops everything and refuses all later frames.
 */
export interface PacerCounters {
  sent: number;
  droppedFull: number;
  droppedStale: number;
  droppedLate: number;
  droppedRevoked: number;
  skippedSlots: number;
}

interface QueuedFrame {
  readonly pcm: Buffer;
  readonly stampMs: number;
}

/**
 * Sends one frame; `gapSlots` is the number of slots since the previous sent frame minus one.
 * Returns `false` when the frame must not be sent (revoked); the pacer then stops.
 */
export type PacerSend = (pcm: Buffer, gapSlots: number) => boolean;

export interface PacerOptions {
  readonly frameMs: number;
  readonly minSpacingMs: number;
  readonly capacity: number;
  readonly maxAgeMs: number;
}

export class OutboundPacer {
  readonly counters: PacerCounters = {
    sent: 0,
    droppedFull: 0,
    droppedStale: 0,
    droppedLate: 0,
    droppedRevoked: 0,
    skippedSlots: 0,
  };
  readonly #options: PacerOptions;
  readonly #now: () => number;
  readonly #send: PacerSend;
  readonly #queue: QueuedFrame[] = [];
  #timer: NodeJS.Timeout | undefined;
  /** Index of the slot the next tick serves. */
  #slot = 0;
  #slotAt = 0;
  #lastSentSlot: number | undefined;
  #lastSentAt: number | undefined;
  #revoked = false;
  /**
   * True while a tick runs. `send` may enqueue frames re-entrantly (the child drains its
   * control input before sending); those must not start a second clock.
   */
  #ticking = false;

  constructor(options: PacerOptions, now: () => number, send: PacerSend) {
    this.#options = options;
    this.#now = now;
    this.#send = send;
  }

  enqueue(pcm: Buffer, stampMs: number): void {
    if (this.#revoked) {
      this.counters.droppedRevoked++;
      return;
    }
    if (this.#queue.length >= this.#options.capacity) {
      this.#queue.shift();
      this.counters.droppedFull++;
    }
    this.#queue.push({ pcm, stampMs });
    if (this.#timer === undefined && !this.#ticking) {
      this.#restart();
    }
  }

  /** Drop every queued frame and refuse new ones. Idempotent. */
  revoke(): void {
    this.#revoked = true;
    this.counters.droppedRevoked += this.#queue.length;
    this.#queue.length = 0;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  /** Start ticking after idle: the silent time counts as slots, and spacing still holds. */
  #restart(): void {
    const { frameMs, minSpacingMs } = this.#options;
    const now = this.#now();
    const at = this.#lastSentAt === undefined ? now : Math.max(now, this.#lastSentAt + minSpacingMs);
    if (this.#lastSentSlot !== undefined && this.#lastSentAt !== undefined) {
      this.#slot = this.#lastSentSlot + Math.max(1, Math.round((at - this.#lastSentAt) / frameMs));
    }
    this.#slotAt = at;
    this.#schedule(at, now);
  }

  #schedule(at: number, now: number): void {
    this.#timer = setTimeout(this.#tick, Math.max(0, at - now));
  }

  #tick = (): void => {
    this.#timer = undefined;
    this.#ticking = true;
    try {
      this.#serveSlot();
    } finally {
      this.#ticking = false;
    }
  };

  #serveSlot(): void {
    const { frameMs, minSpacingMs, maxAgeMs } = this.#options;
    let now = this.#now();
    const missed = Math.floor((now - this.#slotAt) / frameMs);
    if (missed >= 1) {
      // Stalled: the missed slots' audio is gone, not sent late. Restart from now.
      this.#slot += missed;
      this.counters.skippedSlots += missed;
      const dropped = Math.min(missed, this.#queue.length);
      this.#queue.splice(0, dropped);
      this.counters.droppedLate += dropped;
      this.#slotAt = now;
    }
    let frame = this.#queue.shift();
    while (frame !== undefined && now - frame.stampMs > maxAgeMs) {
      this.counters.droppedStale++;
      frame = this.#queue.shift();
    }
    if (frame !== undefined) {
      const gap = this.#lastSentSlot === undefined ? 0 : Math.max(0, this.#slot - this.#lastSentSlot - 1);
      if (!this.#send(frame.pcm, gap)) {
        this.revoke();
        return;
      }
      now = this.#now();
      this.#lastSentSlot = this.#slot;
      this.#lastSentAt = now;
      this.counters.sent++;
    }
    this.#slot++;
    if (this.#queue.length === 0 || this.#revoked) {
      return; // idle: the next frame restarts the clock
    }
    this.#slotAt += frameMs;
    const at = this.#lastSentAt === undefined ? this.#slotAt : Math.max(this.#slotAt, this.#lastSentAt + minSpacingMs);
    this.#schedule(at, now);
  }
}
