import { withoutJarvisAddress } from "../spoken-prefix.js";

/** Read-only completion questions, including informal speech transcription. */
export const TIMER_COMPLETION = /^(?:(?:is|has|did) )?(?:(?:our|my|the|this|that) )?timer (?:(?:is|has) )?(?:finish(?:ed)?|done|expired|go off|gone off)(?: (?:it|yet|already|now))?$/u;

const TIMER_QUESTIONS = [
  TIMER_COMPLETION,
  /^(?:what(?:['’]s| is)? )?(?:timer(?:['’]s)? status|status (?:of|for) timer|timer status)(?: is)?$/u,
  /^how (?:much(?: time)?|long)(?: is|['’]s)? (?:left|remaining)(?: (?:on|for|of|in))?(?: (?:the |my |our |that |this )?(?:[a-z0-9' -]{1,60} )?)?timer(?: [a-z0-9' -]{1,60})?$/u,
  /^how (?:much(?: time)?|long)(?: is|['’]s)? (?:left|remaining)$/u,
  /^what(?:['’]s| is)? (?:left|remaining)$/u,
  /^how much time (?:do (?:we|i) have|does (?:the |my |our )?timer have) left(?: (?:on|for|of) [a-z0-9' -]{0,60})?$/u,
  /^(?:is|has|did) (?:the |my |our )?(?:[a-z0-9' -]{1,60} )?timer (?:still running|running|done|finished|finish|expired|go off|start|started)$/u,
  /^(?:timer (?:remaining|time left)|how is (?:the |my |our )?(?:[a-z0-9' -]{1,60} )?timer doing|what is (?:left|remaining) (?:on|for|of) (?:the |my |our )?(?:[a-z0-9' -]{1,60} )?timer|status (?:of|for) (?:the |my |our )?(?:[a-z0-9' -]{1,60} )?timer)$/u,
  /^(?:what(?:['’]s| is)? left|remaining time|time left)(?: (?:on|for|of))?(?: (?:the |my |our )?[a-z0-9' -]{0,60} )?timer$/u,
];

/** Read-only. A status question can never double as a start request. */
export function isTimerStatusRequest(input: unknown): boolean {
  if (typeof input !== "string" || input.length === 0 || input.length > 256 || /[\p{Cc}\p{Cf}]/u.test(input)) return false;
  const question = withoutJarvisAddress(input.trim().toLowerCase().replace(/ +/gu, " "))
    .replace(/[.!?]+$/u, "").replace(/^(?:(?:could|can|would) you )?(?:please )?(?:tell me |check )?/u, "")
    .replace(/,? please$/u, "").replace(/\b(?:our|my|the|that|this) timer\b/u, "timer");
  return TIMER_QUESTIONS.some((pattern) => pattern.test(question));
}
