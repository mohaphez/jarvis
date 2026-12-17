/**
 * Bounded RTP reorder buffer for inbound audio, used by the peer child before decoding.
 *
 * Packets are released strictly in sequence order. A packet that arrives ahead of a missing
 * one is held until the missing packet arrives or the oldest held packet has waited
 * `holdMs`; the missing sequence numbers are then declared lost and skipped. Packets older
 * than the release point (late or duplicate) are dropped. Sequence numbers are extended past
 * the 16-bit rollover. Memory is bounded by `capacity` held packets. At the start of a stream
 * the first release waits the hold time too, so a reordered opening packet is not lost.
 */
export interface HeldPacket {
  readonly timestamp: number;
  readonly payload: Buffer;
}

export interface ReorderCounters {
  released: number;
  late: number;
  duplicate: number;
  lost: number;
  discontinuities: number;
}

/** Sequence distance beyond which a packet is treated as a new stream position, not reordering. */
const MAX_JUMP = 1_000;

export class ReorderBuffer {
  readonly counters: ReorderCounters = { released: 0, late: 0, duplicate: 0, lost: 0, discontinuities: 0 };
  readonly #holdMs: number;
  readonly #capacity: number;
  readonly #held = new Map<number, HeldPacket & { readonly arrivedAt: number }>();
  /** Extended sequence number of the next packet to release. */
  #next: number | undefined;

  constructor(holdMs: number, capacity: number) {
    this.#holdMs = holdMs;
    this.#capacity = capacity;
  }

  /** Accept one packet. Returns the packets now releasable, in order. */
  push(sequence: number, packet: HeldPacket, now: number): HeldPacket[] {
    const reference = this.#next ?? this.#firstHeld() ?? sequence;
    const extended = this.#extend(sequence, reference);
    if (this.#next === undefined) {
      if (this.#held.has(extended)) {
        this.counters.duplicate++;
      } else {
        this.#held.set(extended, { ...packet, arrivedAt: now });
      }
      return this.release(now);
    }
    if (extended < this.#next) {
      this.counters.late++;
      return this.release(now);
    }
    if (this.#held.has(extended)) {
      this.counters.duplicate++;
      return this.release(now);
    }
    if (extended - this.#next > MAX_JUMP) {
      // The sender jumped: everything held belongs to the old position.
      this.counters.discontinuities++;
      this.counters.lost += this.#held.size;
      this.#held.clear();
      this.#next = extended;
    }
    this.#held.set(extended, { ...packet, arrivedAt: now });
    return this.release(now);
  }

  /** Release packets that are in order, and skip gaps whose hold time expired or overflow. */
  release(now: number): HeldPacket[] {
    const out: HeldPacket[] = [];
    if (this.#next === undefined) {
      // Stream start: wait for reordered opening packets, then begin at the lowest.
      if (this.#held.size === 0 || (this.#held.size <= this.#capacity && now - this.#oldestArrival() < this.#holdMs)) {
        return out;
      }
      this.#next = this.#firstHeld();
    }
    while (this.#next !== undefined && this.#held.size > 0) {
      const packet = this.#held.get(this.#next);
      if (packet !== undefined) {
        this.#held.delete(this.#next);
        this.#next++;
        this.counters.released++;
        out.push({ timestamp: packet.timestamp, payload: packet.payload });
        continue;
      }
      const oldest = this.#oldestArrival();
      if (this.#held.size <= this.#capacity && now - oldest < this.#holdMs) {
        break;
      }
      const first = this.#firstHeld() ?? this.#next;
      this.counters.lost += first - this.#next;
      this.#next = first;
    }
    return out;
  }

  /** When `release` should next be called to expire a gap, or `undefined` if nothing waits. */
  deadline(): number | undefined {
    return this.#held.size === 0 ? undefined : this.#oldestArrival() + this.#holdMs;
  }

  #firstHeld(): number | undefined {
    return this.#held.size === 0 ? undefined : Math.min(...this.#held.keys());
  }

  #oldestArrival(): number {
    let oldest = Infinity;
    for (const packet of this.#held.values()) {
      oldest = Math.min(oldest, packet.arrivedAt);
    }
    return oldest;
  }

  /** Map a 16-bit sequence number to the extended number nearest `reference`. */
  #extend(sequence: number, reference: number): number {
    const delta = ((sequence - (reference & 0xffff) + 0x8000) & 0xffff) - 0x8000;
    return reference + delta;
  }
}
