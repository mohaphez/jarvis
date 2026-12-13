import type { Speaker } from "@jarvis/core";

/** User fragment starts awaiting assistant timing. Oldest are forgotten first. */
const MAX_PENDING_USER_STARTS = 16;

/**
 * Decides, from transcript timing alone, when user speech interrupts the assistant's reply.
 * Positions are `start_ms` on the session's audio timeline; arrival order means nothing, since
 * either speaker's transcript may arrive late.
 *
 * Model, with no reply identity invented:
 * - The open reply starts at the earliest assistant fragment that began after the last
 *   interruption point. Assistant fragments from before that point (late transcripts of an
 *   interrupted reply) never reopen a reply.
 * - User speech that starts at or after the open reply's start interrupts that reply, once.
 *   The interruption point becomes that user start and no reply is open until assistant
 *   speech after it is seen. A flush is never taken as evidence of a new reply.
 * - User speech that starts before the open reply's start (for example a delayed piece of the
 *   question being answered) never interrupts.
 * - A user start with no open reply is kept (bounded) and checked again when assistant timing
 *   arrives, so a late assistant transcript still detects the barge-in it preceded.
 *
 * The caller flushes playback only when assistant audio is actually queued.
 */
export class ReplyInterruption {
  #interruptedAt = Number.NEGATIVE_INFINITY;
  #replyStart: number | undefined;
  readonly #pendingUserStarts: number[] = [];

  /** Record a timed fragment. Returns `true` when it marks an interruption of the open reply. */
  observe(speaker: Speaker, startMs: number): boolean {
    if (speaker === "assistant") {
      if (startMs < this.#interruptedAt) {
        return false; // late timing of speech that was already interrupted
      }
      this.#replyStart = Math.min(this.#replyStart ?? startMs, startMs);
      return this.#reconcilePending();
    }
    if (startMs <= this.#interruptedAt) {
      return false; // part of, or older than, speech that already interrupted
    }
    if (this.#replyStart !== undefined && startMs >= this.#replyStart) {
      this.#interrupt(startMs);
      return true;
    }
    if (this.#replyStart === undefined) {
      this.#pendingUserStarts.push(startMs);
      if (this.#pendingUserStarts.length > MAX_PENDING_USER_STARTS) {
        this.#pendingUserStarts.shift();
      }
    }
    return false;
  }

  #reconcilePending(): boolean {
    const replyStart = this.#replyStart;
    if (replyStart === undefined) {
      return false;
    }
    let earliest: number | undefined;
    for (const start of this.#pendingUserStarts) {
      if (start >= replyStart && (earliest === undefined || start < earliest)) {
        earliest = start;
      }
    }
    if (earliest === undefined) {
      return false;
    }
    this.#interrupt(earliest);
    return true;
  }

  #interrupt(at: number): void {
    this.#interruptedAt = at;
    this.#replyStart = undefined;
    // Pending starts at or before the interruption belong to the speech that caused it.
    const later = this.#pendingUserStarts.filter((start) => start > at);
    this.#pendingUserStarts.length = 0;
    this.#pendingUserStarts.push(...later);
  }
}
