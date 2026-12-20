/** Generated audio and live synthesis use the same closed vocabulary. */
export const timerPhrases = new Map<string, string>([
  ["timer-started", "Your timer's set."],
  ["timer-complete", "Your timer's up."],
  ["timer-elapsed", "Yes, your timer finished."],
  ["timer-idle", "No active timer."],
  ["timer-pending", "Timer pending."],
  ["timer-unknown", "Timer not confirmed."],
  ["timer-refused", "Timer not started."],
  ["timer-ask-duration", "How long should the timer be?"],
  ["timer-ask-unit", "Which time unit?"],
  ["timer-ask-target", "Which timer?"],
  ["timer-status", "Here is the timer status."],
  ["timer-cancelled", "I've stopped your timer."],
]);
for (const [unit, maximum] of [["second", 60], ["minute", 60], ["hour", 24]] as const) {
  for (let count = 1; count <= maximum; count++) {
    const amount = `${String(count)} ${unit}${count === 1 ? "" : "s"}`;
    timerPhrases.set(`timer-${unit}-${String(count)}`, unit === "second" ? `${amount} left.` : `About ${amount}.`);
  }
}

timerPhrases.set("timer-upgrade", "Timer needs an update.");

export type TimerCue = "timer-upgrade" | "timer-started" | "timer-expired" | "timer-complete" | "timer-elapsed" | "timer-idle" |
  "timer-pending" | "timer-unknown" | "timer-refused" | "timer-ask-duration" | "timer-ask-unit" |
  "timer-ask-target" | "timer-cancelled" | "timer-status" | `timer-${"second" | "minute" | "hour"}-${number}`;

export function remainingCue(seconds: number): TimerCue {
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86_400) return "timer-unknown";
  if (seconds <= 60) return `timer-second-${String(seconds)}` as TimerCue;
  if (seconds <= 3600) return `timer-minute-${String(Math.round(seconds / 60))}` as TimerCue;
  return `timer-hour-${String(Math.round(seconds / 3600))}` as TimerCue;
}
