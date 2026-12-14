/** Events one feed holds for a consumer that is not reading. Oldest are dropped first. */
export const FEED_CAPACITY = 64;

/**
 * A bounded, single-consumer queue of host events for a nonblocking client such as a terminal.
 * Producing never waits: a full queue drops its oldest event and counts it, so a blocked or
 * slow consumer cannot hold back the session. `purge` removes queued events that must not
 * outlive their session (transcript text). After `close`, reads finish and pushes are ignored.
 */
export class EventFeed<T> implements AsyncIterable<T> {
  readonly #queue: T[] = [];
  #reader: ((result: IteratorResult<T, undefined>) => void) | undefined;
  #closed = false;
  dropped = 0;

  get size(): number {
    return this.#queue.length;
  }

  push(event: T): void {
    if (this.#closed) {
      return;
    }
    const reader = this.#reader;
    if (reader !== undefined) {
      this.#reader = undefined;
      reader({ done: false, value: event });
      return;
    }
    if (this.#queue.length >= FEED_CAPACITY) {
      this.#queue.shift();
      this.dropped++;
    }
    this.#queue.push(event);
  }

  purge(remove: (event: T) => boolean): void {
    let kept = 0;
    for (const event of this.#queue) {
      if (!remove(event)) {
        this.#queue[kept++] = event;
      }
    }
    this.#queue.length = kept;
  }

  /** The next event, waiting when none is queued. Resolves done once closed. One reader at a time. */
  next(): Promise<IteratorResult<T, undefined>> {
    const event = this.#queue.shift();
    if (event !== undefined) {
      return Promise.resolve({ done: false, value: event });
    }
    if (this.#closed) {
      return Promise.resolve({ done: true, value: undefined });
    }
    if (this.#reader !== undefined) {
      return Promise.reject(new Error("event feed already has a reader"));
    }
    return new Promise((resolve) => {
      this.#reader = resolve;
    });
  }

  close(): void {
    this.#closed = true;
    this.#queue.length = 0;
    const reader = this.#reader;
    this.#reader = undefined;
    reader?.({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<T, undefined> {
    return {
      next: () => this.next(),
      return: () => {
        this.close();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}
