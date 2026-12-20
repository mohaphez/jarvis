import { parseDurationExpression, TIMER_MAX_SECONDS } from "./duration.js";
import {
  classifyTimerRequest,
  stripTimerFraming,
  timerCanonicalText,
  timerHasQuote,
  timerIsNegative,
  timerIsReported,
  timerLooseText,
} from "./proposal.js";
import { isTimerStatusRequest, TIMER_COMPLETION } from "./status.js";

export type TimerIntent =
  | { readonly kind: "start"; readonly seconds: string; readonly title?: string }
  | { readonly kind: "status"; readonly target?: string }
  | { readonly kind: "cancel"; readonly target?: string }
  | { readonly kind: "list" }
  | { readonly kind: "clarify-duration" }
  | { readonly kind: "clarify-unit"; readonly amount: number }
  | { readonly kind: "refused"; readonly reason: "negated" | "quoted" | "over_limit" | "unsupported" }
  | { readonly kind: "none" };

const MAX_TITLE_WORDS = 6;
const TITLE_BLOCK = new Set([
  "and", "or", "then", "also", "but", "so", "with", "please", "now", "play", "remind", "tell", "call",
  "what", "how", "when", "where", "why", "who", "which", "cancel", "stop", "remove", "delete", "end",
  "set", "start", "create", "make", "begin", "give", "gimme", "want", "need", "like", "could", "can",
  "would", "will", "asked", "said", "saying", "quoted", "quote", "if", "unless", "wait", "send",
  "email", "gmail", "message", "open", "play", "turn", "answer", "run", "launch", "check",
]);
const GLUE = new Set([
  "a", "an", "the", "my", "our", "that", "this", "these", "those", "one", "ones", "it", "its",
  "for", "of", "on", "in", "to", "about", "at", "from", "called", "named", "titled", "please",
  "now", "just", "hey", "jarvis", "ok", "okay", "yeah", "yes", "well", "so", "and", "or",
  "timer", "timers", "cancel", "stop", "remove", "delete", "end", "status", "check", "list",
  "show", "which", "what", "how", "much", "long", "many", "time", "left", "remaining", "still",
  "running", "active", "pending", "done", "finished", "finish", "expired", "expires", "go", "off",
  "is", "are", "was", "were", "do", "does", "did", "have", "has", "had", "we", "i", "you", "me",
  "tell",
]);
const DURATION_WORDS = new Set([
  "second", "seconds", "minute", "minutes", "hour", "hours",
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
  "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand",
]);

function normalizeTitle(candidate: string, explicit: boolean): string | null {
  const collapsed = candidate.trim().toLowerCase().replace(/\s+/gu, " ").replace(/^['"-]+|['"-]+$/gu, "");
  if (collapsed.length === 0 || collapsed.length > 80) return null;
  if (!/^[a-z0-9][a-z0-9 '_-]*$/u.test(collapsed)) return null;
  const words = collapsed.split(" ");
  if (words.length > MAX_TITLE_WORDS) return null;
  if (words.some((word) => TITLE_BLOCK.has(word) || DURATION_WORDS.has(word) || /^[0-9]+$/u.test(word))) return null;
  if (!explicit) {
    const meaningful = words.filter((word) => !GLUE.has(word));
    if (meaningful.length === 0) return null;
    return meaningful.join(" ");
  }
  return words.join(" ");
}

function cleanedTitleWords(words: readonly string[]): string[] {
  return words.filter((word) => !GLUE.has(word));
}

function durationWords(words: readonly string[]): { readonly seconds: string } | "over_limit" | null {
  if (words.length === 0) return null;
  const parsed = parseDurationExpression(words.join(" "));
  if (parsed.kind === "seconds") return { seconds: parsed.seconds };
  if (parsed.kind === "over-limit") return "over_limit";
  return null;
}

function cleanPassive(words: readonly string[]): string[] {
  const copy = [...words];
  while (copy.length > 0 && ["please", "now", "just", "yeah", "ok", "okay", "well", "so"].includes(copy[0] ?? "")) copy.shift();
  return copy;
}

function takeDurationPrefix(tokens: readonly string[]): { readonly seconds: string; readonly rest: readonly string[] } | "over_limit" | null {
  for (let length = tokens.length; length >= 1; length--) {
    const parsed = durationWords(tokens.slice(0, length));
    if (parsed === "over_limit") return "over_limit";
    if (parsed !== null) return { seconds: parsed.seconds, rest: tokens.slice(length) };
  }
  return null;
}

function takeDurationSuffix(tokens: readonly string[]): { readonly seconds: string; readonly rest: readonly string[] } | "over_limit" | null {
  for (let length = tokens.length; length >= 1; length--) {
    const parsed = durationWords(tokens.slice(tokens.length - length));
    if (parsed === "over_limit") return "over_limit";
    if (parsed !== null) return { seconds: parsed.seconds, rest: tokens.slice(0, tokens.length - length) };
  }
  return null;
}

type StartTitleResult = { readonly seconds: string; readonly title?: string } | "over_limit" | "invalid" | null;

/**
 * Parse a titled start only from explicit title positions (a "<title> timer" prefix, a
 * called/named/titled clause, "for <title> for <duration>", or a trailing "for <title>")
 * after one complete duration. Unknown clauses, alternative durations, conditions and
 * multi-action tails refuse instead of becoming a title.
 */
function extractStartTitle(raw: string): StartTitleResult {
  const matches = [...raw.matchAll(/\btimer\b/gu)];
  if (matches.length !== 1) return null;
  const framed = stripTimerFraming(raw);
  if (!framed.intent || framed.text.length === 0) return null;
  if (/\b(?:if|unless)\b/u.test(framed.text)) return "invalid";
  const index = framed.text.search(/\btimer\b/u);
  if (index < 0) return null;
  const beforeTokens = cleanPassive(framed.text.slice(0, index).trim().split(" ").filter(Boolean));
  let afterTokens = cleanPassive(framed.text.slice(index + "timer".length).trim().split(" ").filter(Boolean));
  if (afterTokens[0] === "for" || afterTokens[0] === "of" || afterTokens[0] === "to" || afterTokens[0] === "in") afterTokens = afterTokens.slice(1);
  let seconds: string | null = null;
  let explicitTitle: string | null = null;
  let passiveBefore: string | null = null;
  let passiveAfter: string | null = null;

  // Duration before "timer", with an optional passive title on the other side of the duration.
  if (beforeTokens.length > 0) {
    const direct = durationWords(beforeTokens);
    if (direct === "over_limit") return "over_limit";
    if (direct !== null) {
      seconds = direct.seconds;
    } else {
      const prefix = takeDurationPrefix(beforeTokens);
      if (prefix === "over_limit") return "over_limit";
      if (prefix !== null) {
        seconds = prefix.seconds;
        const rest = cleanedTitleWords(prefix.rest);
        if (rest.length > 0) passiveBefore = rest.join(" ");
      } else {
        const suffix = takeDurationSuffix(beforeTokens);
        if (suffix === "over_limit") return "over_limit";
        if (suffix !== null) {
          seconds = suffix.seconds;
          const rest = cleanedTitleWords(suffix.rest);
          if (rest.length > 0) passiveBefore = rest.join(" ");
        }
      }
    }
  }

  if (seconds === null && beforeTokens.length > 0) {
    const rest = cleanedTitleWords(beforeTokens);
    if (rest.length > 0) passiveBefore = rest.join(" ");
  }

  // "for <title> for <duration>" after "timer" (e.g. "for tea for one minute").
  if (seconds === null && afterTokens.length >= 3) {
    for (let split = 1; split < afterTokens.length; split++) {
      if (afterTokens[split] !== "for" && afterTokens[split] !== "of") continue;
      const tail = durationWords(afterTokens.slice(split + 1));
      if (tail === "over_limit") return "over_limit";
      if (tail === null) continue;
      const titlePart = normalizeTitle(afterTokens.slice(0, split).join(" "), false);
      if (titlePart === null) return "invalid";
      explicitTitle = titlePart;
      seconds = tail.seconds;
      afterTokens = [];
      break;
    }
  }

  // Explicit called/named/titled clause either after duration or before a trailing duration.
  if (seconds === null && afterTokens.length > 0 && ["called", "named", "titled"].includes(afterTokens[0] ?? "")) {
    for (let split = 2; split < afterTokens.length; split++) {
      const token = afterTokens[split];
      if (token !== "for" && token !== "of" && token !== "to" && token !== "in") continue;
      const tail = durationWords(afterTokens.slice(split + 1));
      if (tail === "over_limit") return "over_limit";
      if (tail === null) continue;
      const titlePart = normalizeTitle(afterTokens.slice(1, split).join(" "), true);
      if (titlePart === null) return "invalid";
      explicitTitle = titlePart;
      seconds = tail.seconds;
      afterTokens = [];
      break;
    }
  }

  if (afterTokens.length > 0) {
    const prefix = takeDurationPrefix(afterTokens);
    if (prefix === "over_limit") return "over_limit";
    if (prefix !== null) {
      if (seconds !== null && prefix.rest.length > 0) {
        // Duration before and after is ambiguous or a repeated duration.
        return "invalid";
      }
      seconds ??= prefix.seconds;
      let rest = prefix.rest;
      if (rest[0] === "called" || rest[0] === "named" || rest[0] === "titled") {
        const titlePart = normalizeTitle(rest.slice(1).join(" "), true);
        if (titlePart === null) return "invalid";
        if (explicitTitle !== null && explicitTitle !== titlePart) return "invalid";
        explicitTitle = titlePart;
        rest = [];
      } else if (rest[0] === "for" || rest[0] === "of") {
        const titlePart = normalizeTitle(rest.slice(1).join(" "), false);
        if (titlePart === null) return "invalid";
        passiveAfter = titlePart;
        rest = [];
      }
      if (rest.length > 0) return "invalid";
    } else if (seconds !== null && afterTokens.length > 0) {
      const titlePart = normalizeTitle(afterTokens.join(" "), false);
      if (titlePart === null) return "invalid";
      passiveAfter = titlePart;
    } else if (seconds === null && elementsFormUnknownClause(afterTokens)) {
      return "invalid";
    }
  }

  if (seconds === null) return null;
  if (passiveBefore !== null) {
    const titlePart = normalizeTitle(passiveBefore, false);
    if (titlePart === null) return "invalid";
    passiveBefore = titlePart;
  }
  if (explicitTitle !== null && (passiveBefore !== null || passiveAfter !== null)) return "invalid";
  if (passiveBefore !== null && passiveAfter !== null && passiveBefore !== passiveAfter) return "invalid";
  const title = explicitTitle ?? passiveBefore ?? passiveAfter ?? undefined;
  const number = Number(seconds);
  if (!Number.isSafeInteger(number) || number < 1 || number > TIMER_MAX_SECONDS) return "over_limit";
  return title === undefined ? { seconds } : { seconds, title };
}

function elementsFormUnknownClause(tokens: readonly string[]): boolean {
  return tokens.length > 0;
}

function stripLead(raw: string): string {
  let next = raw.trim();
  for (;;) {
    const before = next;
    next = next
      .replace(/^(?:hey |okay |ok |please |yeah |well |so |hi |hello )+/u, "")
      .replace(/^jarvis(?: |$)/u, "")
      .replace(/^(?:(?:could|can|would|will) you )?(?:please )?(?:tell me |check |show me |give me )?/u, "")
      .trim();
    if (next === before) break;
  }
  return next;
}

function targetWords(raw: string): string | null | undefined {
  const words = raw.split(" ").filter(Boolean).filter((word) => !GLUE.has(word));
  if (words.length === 0) return undefined;
  return normalizeTitle(words.join(" "), false);
}

function parseCancel(canonical: string, raw: string): TimerIntent | null {
  const stripped = stripLead(raw);
  if (!/^(?:cancel|stop|remove|delete|end)\b/u.test(stripped)) return null;
  if (!/\btimers?\b/u.test(stripped)) return null;
  if (timerHasQuote(canonical) || timerIsReported(stripped)) return { kind: "refused", reason: "quoted" };
  let withoutCommand = stripped.replace(/^(?:cancel|stop|remove|delete|end)\b/u, "").trim();
  withoutCommand = withoutCommand.replace(/\s+if (?:it is|it's|the timer is|timer is|currently) running$/u, "").trim();
  if (/\b(?:don'?t|do not|never|not|no|without)\b/u.test(withoutCommand)) return { kind: "refused", reason: "negated" };
  if (/\b(?:if|unless)\b/u.test(withoutCommand)) return { kind: "refused", reason: "unsupported" };
  if (/\btimers\b/u.test(stripped)) return { kind: "refused", reason: "unsupported" };
  const target = targetWords(withoutCommand);
  if (target === null) return { kind: "refused", reason: "unsupported" };
  return target === undefined ? { kind: "cancel" } : { kind: "cancel", target };
}

function parseList(canonical: string, raw: string): TimerIntent | null {
  if (timerHasQuote(canonical) || timerIsReported(raw)) return null;
  const stripped = stripLead(raw);
  if (/^(?:(?:which|what) timers? (?:are |is )?(?:running|active|pending|left)|(?:list|show) (?:all |my |our |the )?timers?|timers? list)$/u.test(stripped)) {
    if (/\b(?:don'?t|do not|never|not|no)\b/u.test(stripped)) return { kind: "refused", reason: "negated" };
    return { kind: "list" };
  }
  return null;
}

function parseStatus(canonical: string, raw: string): TimerIntent | null {
  const hasTimer = /\btimers?\b/u.test(raw);
  const statusQuestion = isTimerStatusRequest(canonical) ||
    (hasTimer && (/^(?:how (?:much|long)|what(?:'s| is)? (?:left|remaining|the status|our|my|the)|status|check|is |has |did |what time|when .*timer|which timer)/u.test(raw) ||
      /\b(?:left|remaining|status|still running|finished|done|expired|how much|how long)\b/u.test(raw)));
  if (!statusQuestion) return null;
  if (/^(?:set|start|run|create|make|put on|begin|give me|gimme)\b/u.test(raw)) return null;
  if (timerHasQuote(canonical) || timerIsReported(raw)) return { kind: "refused", reason: "quoted" };
  if (timerIsNegative(raw) && !/^(?:is|has|did|what|how|status)/u.test(raw)) return { kind: "refused", reason: "negated" };
  if (/\btimers\b/u.test(raw)) return { kind: "refused", reason: "unsupported" };
  const stripped = stripLead(raw);
  if (TIMER_COMPLETION.test(stripped)) return { kind: "status" };
  const withoutCue = stripped
    .replace(/^(?:how (?:much|long)(?: time)?(?: is|'s| was)?|what(?:'s| is)?|status of|status for|status|check|tell me|what time|when)\b/u, "")
    .replace(/\b(?:is|are|was|were|left|remaining|still|running|done|finished|finish|expired|go|off|started|set|have|has|had|do|does|did|we|i|much|long|time)\b/gu, " ")
    .replace(/\s+/gu, " ").trim();
  const target = targetWords(withoutCue);
  if (target === null) return { kind: "refused", reason: "unsupported" };
  return target === undefined ? { kind: "status" } : { kind: "status", target };
}

/** Classify one bounded English utterance into a structured Timer intent. Data only, never authority. */
export function parseTimerIntent(input: unknown): TimerIntent {
  const canonical = timerCanonicalText(input);
  if (canonical === null) return { kind: "none" };
  const raw = timerLooseText(canonical);
  if (raw === null) return { kind: "none" };
  // Questions about how Jarvis learned an outcome are conversation. Words such
  // as "know" and "application" must never be treated as target names.
  if (/\btimer\b/u.test(raw) &&
      /\b(?:how (?:do|did|can|would) you (?:know|tell|find out)|(?:did|can|could) you (?:hear|receive)|timer (?:app(?:lication)? |module )?(?:did )?(?:tell|call|notify|inform|alert|contact|send|told|called|notified) (?:you|jarvis))\b/u.test(raw)) {
    return { kind: "none" };
  }
  const cancel = parseCancel(canonical, raw);
  if (cancel !== null) return cancel;
  const list = parseList(canonical, raw);
  if (list !== null) return list;
  const status = parseStatus(canonical, raw);
  if (status !== null) return status;
  const baseline = classifyTimerRequest(input);
  if (baseline.kind === "start") {
    if (!timerHasQuote(canonical) && !timerIsReported(stripTimerFraming(raw).text) && !timerIsNegative(raw)) {
      const titled = extractStartTitle(raw);
      if (titled === "over_limit") return { kind: "refused", reason: "over_limit" };
      if (titled === "invalid") return { kind: "refused", reason: "unsupported" };
      if (titled !== null && titled.seconds === baseline.seconds) {
        return titled.title === undefined ? { kind: "start", seconds: titled.seconds } : { kind: "start", seconds: titled.seconds, title: titled.title };
      }
    }
    return { kind: "start", seconds: baseline.seconds };
  }
  if (baseline.kind === "none" || (baseline.kind === "refused" && baseline.reason === "unsupported")) {
    if (timerHasQuote(canonical) || timerIsReported(raw) || timerIsNegative(raw)) {
      return baseline.kind === "refused" ? baseline : { kind: "none" };
    }
    const titled = extractStartTitle(raw);
    if (titled === "over_limit") return { kind: "refused", reason: "over_limit" };
    if (titled === "invalid") return { kind: "refused", reason: "unsupported" };
    if (titled !== null) {
      const seconds = Number(titled.seconds);
      if (seconds >= 1 && seconds <= TIMER_MAX_SECONDS) {
        return titled.title === undefined ? { kind: "start", seconds: titled.seconds } : { kind: "start", seconds: titled.seconds, title: titled.title };
      }
    }
    return baseline;
  }
  return baseline;
}

/** A fresh answer to a "which timer?" clarification: a target title, or null when it is a new request/unrelated. */
export function resolveTimerTargetAnswer(input: unknown): string | null {
  const canonical = timerCanonicalText(input);
  if (canonical === null) return null;
  if (timerHasQuote(canonical)) return null;
  const raw = timerLooseText(canonical);
  if (raw === null) return null;
  if (/\btimer\b/u.test(raw)) return "new-request";
  if (timerIsReported(raw) || timerIsNegative(raw)) return null;
  const stripped = stripLead(raw);
  if (/^(?:the )?timer$/u.test(stripped) || stripped.length === 0) return null;
  const cleaned = stripped.replace(/^(?:the|that|this|my|our|a|an)\s+/u, "").replace(/\s+(?:one|timer)$/u, "").trim();
  return normalizeTitle(cleaned, false);
}
