import { appendSpeechFragment, type MonotonicClock, type Timer } from "@jarvis/core";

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
/**
 * Quiet that completes a phrase whose text is demonstrably incomplete, so a short pause or a
 * brief assistant backchannel before the final words does not split one request into two turns.
 * Still bounded: the caller supplies the incomplete-text predicate, and this waits no longer
 * than a normal turn's own gap allows for a ready continuation.
 */
export const PHRASE_CONTINUATION_MS = 1_200;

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

type PhraseIntent = SpokenControl | "check-in-refusal";

/** Control matching preserves marks that distinguish words in the speaker's script. */
function normalizeControlPhrase(text: string): string {
  const words = text.normalize("NFC").toLowerCase()
    .replace(PERSIAN_LETTERS, (letter) => PERSIAN_REPLACEMENTS[letter] ?? letter)
    .replace(/\p{P}/gu, " ").split(/\s+/u).filter((word) => word.length > 0);
  while (EDGE_WORDS.has(words[0] ?? "")) words.shift();
  while (EDGE_WORDS.has(words[words.length - 1] ?? "")) words.pop();
  return words.join(" ");
}

const PHRASES: Readonly<Record<PhraseIntent, readonly string[]>> = {
  sleep: [
    "sleep", "go to sleep", "بخواب", "برو بخواب", "برو به خواب", "برو به حالت خواب",
    "duerme", "va dormir", "geh schlafen", "vai a dormire", "vá dormir",
    "اذهب للنوم", "सो जाओ", "寝て", "进入睡眠",
  ],
  "stop-talking": [
    "stop talking", "حرف نزن", "دیگه حرف نزن", "صحبت نکن", "دیگه صحبت نکن", "ساکت شو",
    "deja de hablar", "arrête de parler", "hör auf zu sprechen", "smetti di parlare", "pare de falar",
    "توقف عن الكلام", "बोलना बंद करो", "話すのをやめて", "停止说话",
  ],
  "check-in-refusal": [
    "no", "nope", "nah", "no thanks", "نه", "نه ممنون", "نه خیر", "نه متشکرم",
    "no gracias", "non", "non merci", "nein", "nein danke", "no grazie", "não", "não obrigado",
    "لا", "لا شكرا", "नहीं", "नहीं धन्यवाद", "いいえ", "不用了",
  ],
};

const PHRASE_INTENTS = new Map<string, PhraseIntent>();
for (const intent of Object.keys(PHRASES) as PhraseIntent[]) {
  for (const phrase of PHRASES[intent]) PHRASE_INTENTS.set(normalizeControlPhrase(phrase), intent);
}

function matchPhrase(phrase: string): PhraseIntent | undefined {
  if (phrase.length > PHRASE_LIMIT || /[\p{Cc}\p{Cf}]/u.test(phrase.replace(/‌/gu, ""))) return undefined;
  return PHRASE_INTENTS.get(normalizeControlPhrase(phrase));
}

/**
 * The control a complete user phrase names, or `undefined`. The whole normalized phrase must be
 * one control phrase, so negated, longer or partial text ("don't stop talking", "stop talking
 * about tides", "stop") never matches.
 */
export function matchControl(phrase: string): SpokenControl | undefined {
  const intent = matchPhrase(phrase);
  return intent === "check-in-refusal" ? undefined : intent;
}

/** Only a complete, unnegated refusal in an active check-in asks to disconnect. */
export function isCheckInRefusal(phrase: string): boolean {
  return matchPhrase(phrase) === "check-in-refusal";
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
  /** Repeated identical transcript events ignored before phrase assembly. */
  duplicates: number;
}

/** Fresh zeroed counters, shared by every session's {@link PhraseControls}. */
export function emptyControlCounters(): ControlCounters {
  return { sleep: 0, stopTalking: 0, overLimit: 0, duplicates: 0 };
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
  #extended = false;
  #timer: Timer | undefined;
  #cleared = false;

  readonly #incomplete: ((text: string) => boolean) | undefined;

  constructor(
    clock: MonotonicClock,
    counters: ControlCounters,
    onControl: (control: SpokenControl) => void,
    onComplete?: (turn: PhraseTurn) => void,
    incomplete?: (text: string) => boolean,
  ) {
    this.#clock = clock;
    this.#counters = counters;
    this.#onControl = onControl;
    this.#onComplete = onComplete;
    this.#incomplete = incomplete;
  }

  userText(text: string): void {
    if (this.#cleared || text.length === 0) {
      return;
    }
    // Urgent controls stay usable while an unfinished phrase has its bounded continuation open.
    if (this.#turnOpen && this.#extended && matchControl(text) !== undefined) {
      this.#text = "";
      this.#fragments = 0;
      this.#overLimit = false;
      this.#extended = false;
    }
    this.#openTurn(false);
    this.#fragments++;
    if (!this.#overLimit) {
      const next = appendSpeechFragment(this.#text, text);
      if (this.#fragments > PHRASE_FRAGMENT_LIMIT || next.length > PHRASE_LIMIT) {
        this.#overLimit = true;
        this.#text = "";
      } else {
        this.#text = next;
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
    let gap = PHRASE_GAP_MS;
    if (!this.#overLimit && this.#incomplete !== undefined) {
      try {
        if (this.#incomplete(this.#text)) {
          gap = PHRASE_CONTINUATION_MS;
        }
      } catch {
        // An observation callback cannot keep a phrase open or delay completion.
      }
    }
    this.#extended = gap === PHRASE_CONTINUATION_MS;
    this.#timer = this.#clock.setTimer(gap, () => {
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
    this.#extended = false;
  }

  #cancelTimer(): void {
    this.#timer?.cancel();
    this.#timer = undefined;
  }
}
