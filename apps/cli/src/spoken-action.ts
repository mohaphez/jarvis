import { parseTimerProposal, type TimerProposal } from "./timer/proposal.js";

export { TIMER_MAX_SECONDS, parseTimerSeconds } from "./timer/duration.js";
export {
  classifyTimerRequest,
  isIncompleteTimerSpeech,
  resolveTimerClarification,
  TIMER_ANSWER_TTL_MS,
  type TimerClarification,
  type TimerProposal,
  type TimerRequest,
} from "./timer/proposal.js";
export { isTimerStatusRequest as isSpokenTimerStatus } from "./timer/status.js";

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
