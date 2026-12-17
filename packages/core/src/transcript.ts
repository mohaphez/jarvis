import { utf8ByteLength } from "@jarvis/sdk";

import { SESSION_BOUNDS } from "./bounds.js";

export type Speaker = "user" | "assistant";

export interface TranscriptEntry {
  readonly speaker: Speaker;
  readonly text: string;
}

interface StoredEntry {
  readonly speaker: Speaker;
  text: string;
  bytes: number;
}

/**
 * Session-only transcript memory with UTF-8 byte bounds. Keeps each speaker's fragments in
 * arrival order and never drops or reorders text: when a bound would be exceeded, `append`
 * refuses and the session must end. At the entry limit a fragment joins the same speaker's
 * last entry if the result stays within the entry bound.
 */
export class TranscriptLog {
  readonly #entries: StoredEntry[] = [];
  #bytes = 0;

  get bytes(): number {
    return this.#bytes;
  }

  get size(): number {
    return this.#entries.length;
  }

  /** Returns `false` when retaining `text` would exceed a bound. Nothing changes then. */
  append(speaker: Speaker, text: string): boolean {
    const bytes = utf8ByteLength(text);
    if (bytes > SESSION_BOUNDS.transcriptEntryBytes || this.#bytes + bytes > SESSION_BOUNDS.transcriptBytes) {
      return false;
    }
    if (this.#entries.length < SESSION_BOUNDS.transcriptEntries) {
      this.#entries.push({ speaker, text, bytes });
    } else {
      const last = this.#entries.findLast((entry) => entry.speaker === speaker);
      if (last === undefined || last.bytes + bytes > SESSION_BOUNDS.transcriptEntryBytes) {
        return false;
      }
      last.text += text;
      last.bytes += bytes;
    }
    this.#bytes += bytes;
    return true;
  }

  entries(): readonly TranscriptEntry[] {
    return Object.freeze(this.#entries.map(({ speaker, text }) => Object.freeze({ speaker, text })));
  }

  clear(): void {
    this.#entries.length = 0;
    this.#bytes = 0;
  }
}
