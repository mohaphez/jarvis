import type { MonotonicClock, Timer } from "@jarvis/core";

/**
 * Spoken controls that only reduce what Jarvis does. Neither one grants, runs or changes
 * anything else:
 * - `sleep`: end the session; local standby stays as configured.
 * - `stop-talking`: stop the reply that is playing; the session continues.
 */
export type SpokenControl = "sleep" | "stop-talking";

/** Longest user phrase, in UTF-16 code units, that can still be a control. */
export const PHRASE_LIMIT = 96;
/** Most transcript fragments one phrase may join before it can no longer be a control. */
export const PHRASE_FRAGMENT_LIMIT = 32;
/** Quiet after the latest user fragment, with local speech ended, that completes a phrase. */
export const PHRASE_GAP_MS = 400;

/** Arabic yeh and kaf become their Persian forms; a zero-width non-joiner separates words. */
const PERSIAN_LETTERS = /[يك‌]/gu;
const PERSIAN_REPLACEMENTS: Readonly<Record<string, string>> = { ي: "ی", ك: "ک", "‌": " " };
const EDGE_WORDS: ReadonlySet<string> = new Set(["jarvis", "جارویس", "please", "لطفا"]);

/**
 * Lowercase, compatibility-normalized words without marks or punctuation, with Arabic letter
 * variants mapped to Persian ones and a leading or trailing "Jarvis" or "please" removed.
 */
export function normalizePhrase(text: string): string {
  const folded = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(PERSIAN_LETTERS, (letter) => PERSIAN_REPLACEMENTS[letter] ?? letter)
    .replace(/\p{M}/gu, "")
    .replace(/\p{P}/gu, " ");
  const words = folded.split(/\s+/u).filter((word) => word.length > 0);
  while (words.length > 0 && EDGE_WORDS.has(words[0] ?? "")) {
    words.shift();
  }
  while (words.length > 0 && EDGE_WORDS.has(words[words.length - 1] ?? "")) {
    words.pop();
  }
  return words.join(" ");
}

const CONTROL_PHRASES: ReadonlyMap<string, SpokenControl> = new Map(
  (
    [
      ["sleep", "sleep"],
      ["go to sleep", "sleep"],
      ["بخواب", "sleep"],
      ["برو بخواب", "sleep"],
      ["برو به خواب", "sleep"],
      ["برو به حالت خواب", "sleep"],
      ["stop talking", "stop-talking"],
      ["حرف نزن", "stop-talking"],
      ["دیگه حرف نزن", "stop-talking"],
      ["صحبت نکن", "stop-talking"],
      ["دیگه صحبت نکن", "stop-talking"],
      ["ساکت شو", "stop-talking"],
    ] as const
  ).map(([phrase, control]) => [normalizePhrase(phrase), control]),
);

/**
 * The control a complete user phrase names, or `undefined`. The whole normalized phrase must be
 * one control phrase, so negated, longer or partial text ("don't stop talking", "stop talking
 * about tides", "stop") never matches.
 */
export function matchControl(phrase: string): SpokenControl | undefined {
  return phrase.length > PHRASE_LIMIT ? undefined : CONTROL_PHRASES.get(normalizePhrase(phrase));
}

const CHECK_IN_REFUSALS: ReadonlySet<string> = new Set(
  ["no", "nope", "nah", "no thanks", "نه", "نه ممنون", "نه خیر", "نه متشکرم"].map((phrase) => normalizePhrase(phrase)),
);

/** Only a complete, unnegated refusal in an active check-in asks to disconnect. */
export function isCheckInRefusal(phrase: string): boolean {
  return phrase.length <= PHRASE_LIMIT && CHECK_IN_REFUSALS.has(normalizePhrase(phrase));
}

/** One bounded user turn, with its origin preserved until every outcome is known. */
export interface PhraseTurn {
  readonly phrase: string;
  readonly startedAt: number;
  /** True only when every buffered fragment originated after local speech began. */
  readonly localSpeech: boolean;
  /** When this turn's local speech began, independently of any older buffered text. */
  readonly speechStartedAt: number | undefined;
  readonly control: SpokenControl | undefined;
}

/** Outcome counts for diagnostics. Numbers only. */
export interface ControlCounters {
  sleep: number;
  stopTalking: number;
  /** Phrases that grew past the length or fragment bound and so could not be controls. */
  overLimit: number;
}

/** Fresh zeroed counters, shared by every session's {@link PhraseControls}. */
export function emptyControlCounters(): ControlCounters {
  return { sleep: 0, stopTalking: 0, overLimit: 0 };
}

/**
 * Assembles one session's user transcript fragments into phrases and recognizes controls.
 * Create one per session and `clear` it when the session ends; a cleared instance ignores
 * further input, so a late callback cannot rearm it.
 *
 * - Only user text enters. Assistant text, including an echo of the user's words, never does.
 * - A phrase completes once no user fragment arrived for {@link PHRASE_GAP_MS} and no local
 *   speech segment is in progress. Speech that resumes before then extends the same phrase, so
 *   a negation split from its command by a short pause still reads as one phrase. That control
 *   assembly never rewrites the origin of text that was already buffered before the speech.
 * - A phrase over {@link PHRASE_LIMIT} or {@link PHRASE_FRAGMENT_LIMIT} stops collecting text and
 *   completes as no control: a burst of fragments can never leave a control-shaped suffix.
 * - At most one timer and {@link PHRASE_LIMIT} code units are held. `clear` drops everything.
 * - The optional completion callback receives every bounded turn outcome, including over-limit,
 *   unrecognized and control turns, with its start time and local-speech provenance.
 */
export class PhraseControls {
  readonly #counters: ControlCounters;
  readonly #clock: MonotonicClock;
  readonly #onControl: (control: SpokenControl) => void;
  readonly #onComplete: ((turn: PhraseTurn) => void) | undefined;
  #text = "";
  #fragments = 0;
  #overLimit = false;
  #turnOpen = false;
  #startedAt = 0;
  #speechStartedAt: number | undefined;
  #textBeforeSpeech = false;
  #userSpeaking = false;
  #timer: Timer | undefined;
  #cleared = false;

  constructor(
    clock: MonotonicClock,
    counters: ControlCounters,
    onControl: (control: SpokenControl) => void,
    onComplete?: (turn: PhraseTurn) => void,
  ) {
    this.#clock = clock;
    this.#counters = counters;
    this.#onControl = onControl;
    this.#onComplete = onComplete;
  }

  userText(text: string): void {
    if (this.#cleared || text.length === 0) {
      return;
    }
    this.#openTurn(false);
    this.#fragments++;
    if (!this.#overLimit) {
      if (this.#fragments > PHRASE_FRAGMENT_LIMIT || this.#text.length + text.length > PHRASE_LIMIT) {
        this.#overLimit = true;
        this.#text = "";
      } else {
        this.#text += text;
      }
    }
    this.#schedule();
  }

  speechStarted(): void {
    if (this.#cleared) {
      return;
    }
    this.#openTurn(true);
    this.#userSpeaking = true;
    this.#cancelTimer();
  }

  speechEnded(): void {
    if (this.#cleared) {
      return;
    }
    this.#userSpeaking = false;
    if (this.#turnOpen) {
      // Leave the existing bounded gap for transcript fragments adjacent to speech-end. An empty
      // turn then completes as unrecognized instead of staying eligible for a later unrelated turn.
      this.#schedule();
    }
  }

  /** Final: drop text and timer; later calls do nothing. */
  clear(): void {
    this.#cleared = true;
    this.#cancelTimer();
    this.#reset();
    this.#userSpeaking = false;
  }

  #openTurn(localSpeech: boolean): void {
    if (!this.#turnOpen) {
      this.#turnOpen = true;
      this.#startedAt = this.#clock.now();
    }
    if (localSpeech) {
      this.#speechStartedAt ??= this.#clock.now();
    } else if (this.#speechStartedAt === undefined) {
      // Later speech is a separate activity signal; it cannot retroactively make this text fresh.
      this.#textBeforeSpeech = true;
    }
  }

  #schedule(): void {
    this.#cancelTimer();
    if (this.#userSpeaking) {
      return; // the end of this speech segment schedules completion
    }
    this.#timer = this.#clock.setTimer(PHRASE_GAP_MS, () => {
      this.#timer = undefined;
      this.#complete();
    });
  }

  #complete(): void {
    const overLimit = this.#overLimit;
    const control = overLimit ? undefined : matchControl(this.#text);
    const turn: PhraseTurn = {
      phrase: this.#text,
      startedAt: this.#startedAt,
      localSpeech: this.#speechStartedAt !== undefined && !this.#textBeforeSpeech && this.#fragments > 0,
      speechStartedAt: this.#speechStartedAt,
      control,
    };
    this.#reset();
    if (overLimit) {
      this.#counters.overLimit++;
    } else if (control === "sleep") {
      this.#counters.sleep++;
      this.#onControl(control);
    } else if (control === "stop-talking") {
      this.#counters.stopTalking++;
      this.#onControl(control);
    }
    this.#onComplete?.(turn);
  }

  #reset(): void {
    this.#text = "";
    this.#fragments = 0;
    this.#overLimit = false;
    this.#turnOpen = false;
    this.#startedAt = 0;
    this.#speechStartedAt = undefined;
    this.#textBeforeSpeech = false;
  }

  #cancelTimer(): void {
    this.#timer?.cancel();
    this.#timer = undefined;
  }
}
