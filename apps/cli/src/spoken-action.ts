import { parseTimerProposal, type TimerProposal } from "./timer/proposal.js";
import { withoutJarvisAddress } from "./spoken-prefix.js";

const TIMER_QUESTIONS = [
  /^(?:what(?:['’]s| is)? )?(?:timer(?:['’]s)? status|status of timer)(?: is)?$/u,
  /^how (?:much time|long)(?: is|['’]s)? (?:left|remaining)(?: (?:on|for) timer)?$/u,
  /^how much time (?:do (?:we|i) have|does timer have) left(?: on timer)?$/u,
  /^(?:is|has|did) timer (?:still running|running|done|finished|finish|expired|go off|start|started)$/u,
  /^(?:timer (?:remaining|time left)|how is timer doing)$/u,
];

/** Read-only. A status question can never double as a start request. */
export function isSpokenTimerStatus(input: string): boolean {
  if (input.length > 256 || /[\p{Cc}\p{Cf}]/u.test(input)) return false;
  const question = withoutJarvisAddress(input.trim().toLowerCase().replace(/ +/gu, " "))
    .replace(/[.!?]$/u, "").replace(/^(?:(?:could|can|would) you )?(?:please )?(?:tell me |check )?/u, "")
    .replace(/,? please$/u, "").replace(/\b(?:our|my|the|that|this) timer\b/u, "timer");
  return TIMER_QUESTIONS.some((pattern) => pattern.test(question));
}

const LOCAL_TIMER_FORMS: readonly RegExp[] = [
  /^(?:pon|inicia) un temporizador de ([1-9][0-9]{0,4}) segundos?$/u,
  /^(?:règle|démarre) un minuteur de ([1-9][0-9]{0,4}) secondes?$/u,
  /^stelle einen timer auf ([1-9][0-9]{0,4}) sekunden?$/u,
  /^starte einen timer für ([1-9][0-9]{0,4}) sekunden?$/u,
];

/** Untrusted whole-phrase proposal data only; the trusted host still owns intent and approval. */
export function parseSpokenTimerProposal(input: unknown): TimerProposal | null {
  if (typeof input !== "string" || input.length === 0 || input.length > 256 || /[\p{Cc}\p{Cf}]/u.test(input)) {
    return null;
  }
  const english = parseTimerProposal(input);
  if (english !== null) return english;
  const whole = input.toLowerCase().replace(/^ +| +$/gu, "").replace(/ +/gu, " ").replace(/[.!?]$/u, "");
  for (const form of LOCAL_TIMER_FORMS) {
    const duration = form.exec(whole)?.[1];
    if (duration !== undefined) return parseTimerProposal(`set a timer for ${duration} seconds`);
  }
  return null;
}
