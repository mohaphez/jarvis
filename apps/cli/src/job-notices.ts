import type {
  INDEPENDENT_RESULT_NOTICE,
  IndependentJobRunner,
  IndependentNoticeContext,
  IndependentNoticeSink,
  IndependentInboxEntry,
  IndependentInboxLookup,
} from "@jarvis/agents";
import type { ConversationPause } from "@jarvis/conversation";

import type { DirectWrite } from "./output.js";
import type { TrustedJobNotices } from "./ports.js";

/** Fixed terminal guidance after the library's generic notice. Never a label, ID or result. */
const NOTICE_HINT = "Type jobs to see it.";

/** What the owner terminal lends the notice pass. Every method is a read-only sample except `show`. */
export interface NoticeFacts {
  /** The runner is open, the trusted host reports access and no jobs command is running. */
  allowed(): boolean;
  pause(): ConversationPause | undefined;
  /** A private terminal with no question open, not muted and not stopping. */
  disclosable(): boolean;
  /** The bounded wait for ordinary queued lines that job commands already use. */
  drained(): Promise<boolean>;
  /** One direct attempt, never queued or retried. */
  show(text: string): DirectWrite;
  /** Optional operation filter and metadata observation for a dedicated production runner. */
  accepts?(entry: IndependentInboxEntry): boolean;
  observed?(found: IndependentInboxLookup): void;
}

/**
 * Offers the generic notice for results that finished in this runner, at a pause the host
 * reports as safe, and only while the owner currently opts in. The runner owns eligibility,
 * the one-time claim and the outcome; this pass only decides when to ask.
 *
 * Woken by the runner's single inbox listener and by the owner after each displayed event, never
 * by a timer. Results restored from storage are never offered: only `currentProcess` entries
 * that this runner reported ready become candidates. Nothing here reads result text.
 */
export class JobNotices {
  readonly #runner: IndependentJobRunner;
  readonly #choices: () => TrustedJobNotices | undefined;
  readonly #facts: NoticeFacts;
  readonly #sink: IndependentNoticeSink;
  readonly #unsubscribe: () => void;
  /** Result IDs with a pending notice, from the latest metadata lookup. Bounded by the runner's records. */
  readonly #candidates = new Set<string>();
  #refresh = false;
  /** Advanced synchronously by every turn, lifecycle, question or host change. */
  #generation = 0;
  #offerGeneration = -1;
  #offering = false;
  #again = false;
  #running = false;
  #closed = false;

  constructor(runner: IndependentJobRunner, choices: () => TrustedJobNotices | undefined, facts: NoticeFacts) {
    this.#runner = runner;
    this.#choices = choices;
    this.#facts = facts;
    this.#sink = {
      context: () => this.#context(),
      emit: (message) => this.#emit(message),
    };
    this.#unsubscribe = runner.onInboxReady(() => {
      this.#refresh = true;
      this.schedule();
    });
  }

  /** Synchronous, before or as a fact changes. No I/O. */
  stale(): void {
    this.#generation++;
    if (this.#offering) {
      this.#runner.invalidateDisclosure();
    }
  }

  /** A possible pause: coalesced into at most one running pass. Cheap when nothing is pending. */
  schedule(): void {
    if (this.#closed || (this.#candidates.size === 0 && !this.#refresh)) {
      return;
    }
    this.#again = true;
    if (this.#running) {
      return;
    }
    this.#running = true;
    queueMicrotask(() => {
      void this.#drain();
    });
  }

  /** Final. Unsubscribes before the runner stops; nothing is shown afterwards. */
  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.stale();
    this.#candidates.clear();
    try {
      this.#unsubscribe();
    } catch {
      // The runner's own stop also drops its listener.
    }
  }

  async #drain(): Promise<void> {
    try {
      while (this.#again && !this.#closed) {
        this.#again = false;
        await this.#pass();
      }
    } catch {
      // A failed pass leaves every result privately readable; the next event may try again.
    } finally {
      this.#running = false;
    }
  }

  async #pass(): Promise<void> {
    if (!this.#facts.allowed()) {
      return;
    }
    if (this.#refresh) {
      this.#refresh = false;
      try {
        this.#remember(await this.#runner.lookup());
      } catch {
        this.#refresh = true;
        return;
      }
    }
    if (this.#candidates.size === 0 || !this.#ready()) {
      return;
    }
    // `close` and every fact change advance the generation.
    const generation = this.#generation;
    if (!(await this.#facts.drained()) || generation !== this.#generation || !this.#ready()) {
      return;
    }
    for (const id of [...this.#candidates]) {
      if (generation !== this.#generation) {
        return;
      }
      this.#offering = true;
      this.#offerGeneration = generation;
      let outcome: Awaited<ReturnType<IndependentJobRunner["offerNotice"]>>;
      try {
        outcome = await this.#runner.offerNotice(id, this.#sink);
      } catch {
        return; // No claim was saved: it stays a candidate for a later pause.
      } finally {
        this.#offering = false;
      }
      if (outcome === "ineligible") {
        // Another conversation, an expired or deleted result, or a change during the claim:
        // read the metadata again at the next opportunity.
        this.#refresh = true;
        continue;
      }
      // Delivered, suppressed, uncertain or already claimed: never offered again.
      this.#candidates.delete(id);
    }
  }

  #remember(found: Awaited<ReturnType<IndependentJobRunner["lookup"]>>): void {
    this.#facts.observed?.(found);
    this.#candidates.clear();
    for (const entry of found.entries) {
      if (entry.currentProcess && entry.resultAvailable && entry.resultId !== null && entry.notice === "pending" &&
          (this.#facts.accepts?.(entry) ?? true)) {
        this.#candidates.add(entry.resultId);
      }
    }
  }

  /** Cheap gate before any storage work. The runner applies the complete rule at the claim. */
  #ready(): boolean {
    try {
      return (
        !this.#closed &&
        this.#facts.pause()?.safe === true &&
        this.#facts.disclosable() &&
        this.#facts.allowed() &&
        this.#choices()?.optedIn() === true
      );
    } catch {
      return false;
    }
  }

  /** A fresh sample for the runner. Any change since this offer began reads as no pause. */
  #context(): IndependentNoticeContext {
    const current = !this.#closed && this.#generation === this.#offerGeneration;
    const pause = current ? this.#facts.pause() : undefined;
    const allowed = current && this.#facts.allowed();
    const choices = current ? this.#choices() : undefined;
    return {
      optedIn: choices?.optedIn() === true,
      unlocked: allowed,
      muted: pause === undefined || pause.kind === "muted",
      privateMode: !allowed,
      credentialPrompt: !this.#facts.disclosable(),
      userSpeaking: pause?.kind === "user_speaking",
      assistantAudible: pause?.kind === "assistant_audio",
      waitingForReply: pause?.kind === "unanswered" || pause?.kind === "waiting",
      safePause: pause?.safe === true,
      activeSession: pause?.conversation ?? null,
      offlinePermission: choices?.offline() === true,
    };
  }

  #emit(message: typeof INDEPENDENT_RESULT_NOTICE): boolean {
    return !this.#closed && this.#facts.show(`${message} ${NOTICE_HINT}`) === "written";
  }
}
