import { parseDurationExpression } from "./duration.js";
import { isTimerStatusRequest } from "./status.js";

export { TIMER_MAX_SECONDS, parseTimerSeconds } from "./duration.js";

export interface TimerProposal {
  readonly seconds: string;
}

/** Request classification for one bounded English utterance. Data only, never authority. */
export type TimerRequest =
  | { readonly kind: "start"; readonly seconds: string }
  | { readonly kind: "clarify-duration" }
  | { readonly kind: "clarify-unit"; readonly amount: number }
  | { readonly kind: "refused"; readonly reason: "negated" | "quoted" | "over_limit" | "unsupported" }
  | { readonly kind: "none" };

/** A still-open clarification asks for the missing piece once; its answer must be fresh speech. */
export type TimerClarification =
  | { readonly kind: "duration" }
  | { readonly kind: "unit"; readonly amount: number };

export type TimerClarificationAnswer =
  | { readonly kind: "start"; readonly seconds: string }
  | { readonly kind: "clarify"; readonly pending: TimerClarification }
  | { readonly kind: "refused"; readonly reason: "negated" | "quoted" | "over_limit" | "unsupported" }
  | { readonly kind: "none" };

export const TIMER_ANSWER_TTL_MS = 15_000;

/**
 * Map common STT curly apostrophes and double quotes to ASCII before the printable-ASCII bound.
 * Other non-ASCII text remains unsupported here (translated forms stay in spoken-action).
 */
export function timerCanonicalText(input: unknown): string | null {
  if (typeof input !== "string" || input.length === 0 || input.length > 256) return null;
  const normalized = input
    .replace(/[’‘ʼ′]/gu, "'")
    .replace(/[“”„‟]/gu, '"');
  return /[^\x20-\x7e]/u.test(normalized) ? null : normalized;
}

/** Lowercase printable ASCII with punctuation collapsed to single spaces. */
export function timerLooseText(input: unknown): string | null {
  const canonical = timerCanonicalText(input);
  if (canonical === null) return null;
  return canonical.trim().toLowerCase().replace(/[.,!?;:]+/g, " ").replace(/\s+/g, " ").trim();
}

function stripTrailing(text: string): string {
  let next = text;
  for (;;) {
    const stripped = next.replace(/(?:^| )(?:please|now|thanks|thank you|for me)$/u, "").trim();
    if (stripped !== next) { next = stripped; continue; }
    // Harmless greeting appended after a request, including split transcript fragments such
    // as "set a timer for one minute. Hello" or "one minute timer hello".
    const greeting = next.replace(/(?:^| )(?:hello|hi|hey)(?: jarvis)?$/u, "").trim();
    if (greeting === next) return next;
    if (greeting.length === 0) return next;
    next = greeting;
  }
}

const LEADING_FILLERS: readonly RegExp[] = [
  /^hey jarvis(?: |$)/u,
  /^jarvis(?: |$)/u,
  /^(?:i'?m|i am) (?:good|fine|okay|ok|well|done)(?: |$)/u,
  /^(?:okay|ok|alright|all right|so|well|hi|hello|hey|um|uh|thanks|thank you|great|sure|yes|yeah)(?: |$)/u,
  /^(?:nice(?: one| job| work)?|good(?: one| job| work)?|great|perfect|awesome|excellent|cool|wonderful|brilliant|lovely|good job|well done)(?: |$)/u,
  /^(?:that was great|that's great|that is great|that was nice|that's nice|that is nice|you're great|appreciate it|cheers)(?: |$)/u,
];

/** Politeness and answer corrections, none of which by itself proves Timer request intent. */
const LEADING_COURTESY: readonly RegExp[] = [
  /^please(?: |$)/u,
  /^(?:(?:could|can|would|will) you)(?: please)?(?: |$)/u,
  /^(?:actually|make it|set it to|change it to)(?: |$)/u,
];

/** Direct polite request wrappers: "I want to ask you to ...", "I wanna ask you to ...", etc. */
const DIRECT_POLITE_REQUEST: readonly RegExp[] = [
  /^(?:(?:can|could|may) i(?: please)?|i(?:'d| would)? (?:like|love|want|need)|i wanna)(?: just| really)? (?:to )?ask you to(?: |$)/u,
  /^(?:i(?:'d| would)? (?:like|love|want|need)|i wanna)(?: just| really)? you to(?: |$)/u,
  /^i(?:'m| am)(?: just| really)? asking you to(?: |$)/u,
];

/** First-person "ask you about/if/whether ..." is conversation, not a direct Timer command. */
const NON_DIRECT_ASK = /^(?:i(?:'d| would)? (?:like|love|want|need)|i wanna)(?: just| really)? (?:to )?ask you (?!to(?: |$))/u;

/** Request verbs/nouns that express genuine Timer intent. */
const LEADING_INTENT: readonly RegExp[] = [
  /^(?:can|could|may) i(?: please)? (?:get|have)(?: |$)/u,
  /^i(?:'d| would)? (?:like|love|want|need)(?: to)?(?: have| get| set| start| run| create| make| put| put on| begin)?(?: |$)/u,
  /^i wanna(?: |$)/u,
  /^(?:give me|gimme|get me)(?: |$)/u,
  /^(?:set up|set|start|run|create|make|put on|put|begin)(?: |$)/u,
];

const UNIT_WORD = /^(?:seconds?|minutes?|hours?)$/u;

/**
 * Strip a leading article, except "a"/"an" directly before a duration unit: those are the
 * quantity one ("a minute timer" is 60 seconds, not a bare missing-amount unit).
 */
function stripArticle(text: string): string {
  const match = /^(a|an|the)(?: |$)/u.exec(text);
  if (match === null) return text;
  const rest = text.slice(match[0].length);
  const first = rest.split(" ")[0] ?? "";
  if (match[1] !== "the" && UNIT_WORD.test(first)) {
    return text;
  }
  return rest;
}

export interface TimerFraming {
  readonly text: string;
  readonly intent: boolean;
  /** A direct polite request wrapper such as "I want to ask you to" was consumed. */
  readonly direct: boolean;
}

/** Remove conversational framing while recording whether a genuine request phrase was present. */
export function stripTimerFraming(text: string): TimerFraming {
  let next = stripTrailing(text).trim();
  let intent = false;
  let direct = false;
  for (;;) {
    const before = next;
    for (const pattern of LEADING_FILLERS) next = next.replace(pattern, "").trim();
    for (const pattern of LEADING_COURTESY) next = next.replace(pattern, "").trim();
    for (const pattern of DIRECT_POLITE_REQUEST) {
      const stripped = next.replace(pattern, "").trim();
      if (stripped !== next) {
        intent = true;
        direct = true;
        next = stripped;
      }
    }
    if (NON_DIRECT_ASK.test(next)) return { text: next, intent, direct };
    for (const pattern of LEADING_INTENT) {
      const stripped = next.replace(pattern, "").trim();
      if (stripped !== next) {
        intent = true;
        next = stripped;
      }
    }
    next = stripArticle(next).trim();
    next = stripTrailing(next);
    if (next === before) return { text: next, intent, direct };
  }
}

export function timerIsReported(text: string): boolean {
  return /^(?:say|tell (?:me|him|her|them)|ask|repeat|what did .+ say|he said|she said|they said|someone said|i said|if i (?:say|said))(?: |$)/u.test(text);
}

export function timerIsNegative(text: string): boolean {
  return /\b(?:don'?t|do not|does not|did not|never|not|no|without|stop|cancel|remove|delete|clear|forget|ignore)\b/u.test(text);
}

const COMMAND_WORD = /\b(?:set(?:\s+up)?|start|run|create|make|put on|give me|gimme|get me|need|want|i'd like|i would like)\b/u;

export function timerHasQuote(canonical: string): boolean {
  return /["`]/u.test(canonical) || /^'|'$/u.test(canonical.trim());
}

/** Text with quote marks removed only for intent detection on quoted Timer requests. */
function withoutQuotes(text: string): string {
  return text.replace(/["`]/gu, "").replace(/^'+|'+$/gu, "").trim();
}

/** True when a framed phrase has a Timer command shape even without an explicit request verb. */
function timerShapeIntent(framed: string): boolean {
  if (/^timer\b/u.test(framed)) {
    const rest = framed.slice("timer".length).trim();
    if (rest.length === 0) return false;
    return !/^(?:status|is|are|was|how|what|when|where|why|who)\b/u.test(rest);
  }
  if (/\btimer$/u.test(framed)) {
    const before = framed.slice(0, framed.length - "timer".length).trim();
    if (before.length === 0) return false;
    const parsed = parseDurationExpression(before);
    return parsed.kind === "seconds" || parsed.kind === "missing-unit" || parsed.kind === "over-limit";
  }
  return false;
}

function mapDuration(parsed: ReturnType<typeof parseDurationExpression>): TimerRequest {
  switch (parsed.kind) {
    case "seconds":
      return { kind: "start", seconds: parsed.seconds };
    case "missing-unit":
      return { kind: "clarify-unit", amount: parsed.amount };
    case "missing-duration":
      return { kind: "clarify-duration" };
    case "over-limit":
      return { kind: "refused", reason: "over_limit" };
    case "invalid":
      return { kind: "refused", reason: "unsupported" };
  }
}

/**
 * Classify one bounded English phrase as a complete Timer start, a bounded clarification request,
 * a refusal, or unrelated speech. This returns data only, never approval or dispatch authority.
 * Status questions are recognized separately and never classify as starts. Ordinary questions
 * or statements that merely mention a timer stay `none`; genuine request intent is required
 * before any start, clarification or refusal.
 */
export function classifyTimerRequest(input: unknown): TimerRequest {
  const canonical = timerCanonicalText(input);
  if (canonical === null) return { kind: "none" };
  if (isTimerStatusRequest(input)) return { kind: "none" };
  const raw = timerLooseText(canonical);
  if (raw === null) return { kind: "none" };
  if (!/\btimer\b/u.test(raw)) return { kind: "none" };
  const quoted = timerHasQuote(canonical);
  const framed = stripTimerFraming(raw);
  const intentFramed = quoted ? stripTimerFraming(withoutQuotes(raw)) : framed;
  const reported = timerIsReported(framed.text);
  const commandWord = COMMAND_WORD.test(raw);
  const intent = intentFramed.intent || timerShapeIntent(intentFramed.text);
  if (quoted && (intent || commandWord)) return { kind: "refused", reason: "quoted" };
  if (reported && (intent || commandWord)) return { kind: "refused", reason: "quoted" };
  if (!intent) {
    if (timerIsNegative(framed.text)) return { kind: "refused", reason: "negated" };
    return { kind: "none" };
  }
  if (timerIsNegative(framed.text)) return { kind: "refused", reason: "negated" };
  const matches = [...framed.text.matchAll(/\btimer\b/gu)];
  if (matches.length !== 1) return { kind: "refused", reason: "unsupported" };
  const index = matches[0]?.index ?? -1;
  let before = framed.text.slice(0, index).trim();
  let after = framed.text.slice(index + "timer".length).trim();
  before = stripArticle(before).trim();
  if (before.length === 0) {
    const hadFor = /^(?:for|of|to)(?: |$)/u.test(after);
    after = after.replace(/^(?:for|of|to)(?: |$)/u, "").trim();
    if (after.length === 0) return { kind: "clarify-duration" };
    const parsed = parseDurationExpression(after);
    // Preserve the established typed/spoken short form "timer 30" as seconds; a natural
    // "timer for 30" missing its unit still asks which unit.
    if (!hadFor && parsed.kind === "missing-unit") {
      return { kind: "start", seconds: String(parsed.amount) };
    }
    return mapDuration(parsed);
  }
  if (after.length > 0) return { kind: "refused", reason: "unsupported" };
  before = stripArticle(before).trim();
  if (before.length === 0) return { kind: "clarify-duration" };
  return mapDuration(parseDurationExpression(before));
}

/** For feedback only. Never dispatch from a partial match. */
export function resemblesTimerRequest(input: string): boolean {
  return classifyTimerRequest(input).kind !== "none";
}

/**
 * True when the text is demonstrably an unfinished Timer utterance that should keep a bounded
 * continuation window open for its final words. Complete, refused and unrelated speech are false.
 */
export function isIncompleteTimerSpeech(input: unknown): boolean {
  const canonical = timerCanonicalText(input);
  if (canonical === null) return false;
  if (/[?]\s*$/u.test(canonical)) return false;
  if (isTimerStatusRequest(input)) return false;
  if (timerHasQuote(canonical)) return false;
  const raw = timerLooseText(canonical);
  if (raw === null) return false;
  const classification = classifyTimerRequest(input);
  if (classification.kind === "clarify-duration" || classification.kind === "clarify-unit") return true;
  if (classification.kind === "start") return false;
  if (classification.kind === "refused" && classification.reason !== "unsupported") return false;

  // Duration words before the word "timer" or an unfinished compound unit after it.
  if (/\btimer\b/u.test(raw)) {
    if (/\b(?:seconds?|minutes?|hours?)\s+(?:and\s+)?(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)$/u.test(raw)) {
      return true;
    }
    if (/\b(?:and|plus)$/u.test(raw)) return true;
    return false;
  }
  if (classification.kind === "refused") return false;

  const framedResult = stripTimerFraming(raw);
  const framed = framedResult.text;
  if (framed.length === 0) return framedResult.direct;
  if (/\b(?:set up|set|start|run|create|make|put on|give me|i need|i want|i'd like)(?: (?:a|an|the))?(?: timer)?$/u.test(raw)) {
    return true;
  }
  const parsed = parseDurationExpression(framed);
  return parsed.kind === "seconds" || parsed.kind === "missing-unit";
}

/** Resolve one fresh answer to a pending clarification; unrelated text returns `none`. */
export function resolveTimerClarification(pending: TimerClarification, input: unknown): TimerClarificationAnswer {
  const canonical = timerCanonicalText(input);
  if (canonical === null) return { kind: "none" };
  if (isTimerStatusRequest(input)) return { kind: "none" };
  if (timerHasQuote(canonical)) return { kind: "refused", reason: "quoted" };
  const raw = timerLooseText(canonical);
  if (raw === null) return { kind: "none" };
  if (timerIsReported(raw)) return { kind: "refused", reason: "quoted" };
  if (timerIsNegative(raw)) return { kind: "refused", reason: "negated" };
  if (/\btimer\b/u.test(raw)) return { kind: "none" }; // a fresh whole request, not an answer
  const framed = stripTimerFraming(raw).text.replace(/^(?:for|of)(?: |$)/u, "").trim();
  if (framed.length === 0) return { kind: "none" };
  if (pending.kind === "unit") {
    const unit = /^(?:a |an )?(seconds?|minutes?|hours?)$/u.exec(framed)?.[1];
    if (unit !== undefined) {
      const multiplier = unit.startsWith("hour") ? 3600 : unit.startsWith("minute") ? 60 : 1;
      const seconds = pending.amount * multiplier;
      if (seconds >= 1 && seconds <= 86_400) return { kind: "start", seconds: String(seconds) };
      return { kind: "refused", reason: "over_limit" };
    }
  }
  const parsed = parseDurationExpression(framed);
  switch (parsed.kind) {
    case "seconds":
      return { kind: "start", seconds: parsed.seconds };
    case "missing-unit":
      return { kind: "clarify", pending: { kind: "unit", amount: parsed.amount } };
    case "missing-duration":
      return { kind: "none" };
    case "over-limit":
      return { kind: "refused", reason: "over_limit" };
    case "invalid": {
      const durationWords = /\b(?:\d+|seconds?|minutes?|hours?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b/u;
      return durationWords.test(framed) ? { kind: "refused", reason: "unsupported" } : { kind: "none" };
    }
  }
}

/**
 * Whole explicit forms only, with optional wake/filler framing, either word order and
 * article-free duration units. Returns data, never approval or dispatch authority.
 */
export function parseTimerProposal(input: unknown): TimerProposal | null {
  const result = classifyTimerRequest(input);
  return result.kind === "start" ? Object.freeze({ seconds: result.seconds }) : null;
}
