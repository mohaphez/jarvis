import { withoutJarvisAddress } from "../spoken-prefix.js";

const TIMER_QUESTIONS = [
  /^(?:what(?:['’]s| is)? )?(?:timer(?:['’]s)? status|status of timer|timer status)(?: is)?$/u,
  /^how (?:much time|long)(?: is|['’]s)? (?:left|remaining)(?: (?:on|for) timer)?$/u,
  /^how much time (?:do (?:we|i) have|does timer have) left(?: on timer)?$/u,
  /^(?:is|has|did) timer (?:still running|running|done|finished|finish|expired|go off|start|started)$/u,
  /^(?:timer (?:remaining|time left)|how is timer doing|what is left on timer|what is remaining on timer)$/u,
];

/** Read-only. A status question can never double as a start request. */
export function isTimerStatusRequest(input: unknown): boolean {
  if (typeof input !== "string" || input.length === 0 || input.length > 256 || /[\p{Cc}\p{Cf}]/u.test(input)) return false;
  const question = withoutJarvisAddress(input.trim().toLowerCase().replace(/ +/gu, " "))
    .replace(/[.!?]+$/u, "").replace(/^(?:(?:could|can|would) you )?(?:please )?(?:tell me |check )?/u, "")
    .replace(/,? please$/u, "").replace(/\b(?:our|my|the|that|this) timer\b/u, "timer");
  return TIMER_QUESTIONS.some((pattern) => pattern.test(question));
}
