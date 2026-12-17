const ENGLISH_SMALL = [
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
] as const;
const NUMBERS = new Map<string, number>();
for (const [index, word] of ENGLISH_SMALL.entries()) NUMBERS.set(word, index + 1);
for (const [tens, word] of [[20, "twenty"], [30, "thirty"], [40, "forty"]] as const) {
  NUMBERS.set(word, tens);
  for (const [index, unit] of ENGLISH_SMALL.slice(0, 9).entries()) {
    const seconds = tens + index + 1;
    if (seconds <= 45) NUMBERS.set(`${word} ${unit}`, seconds);
  }
}

function normalized(input: unknown): string | null {
  if (typeof input !== "string" || input.length === 0 || input.length > 256 || /[^\x20-\x7e]/.test(input)) return null;
  return input.trim().replace(/ +/g, " ").toLowerCase();
}

/** A bounded duration token for both trusted typed input and untrusted voice proposals. */
export function parseTimerSeconds(input: unknown): string | null {
  const text = normalized(input);
  if (text === null) return null;
  if (/^[1-9][0-9]?$/.test(text)) {
    const seconds = Number(text);
    return seconds <= 45 ? String(seconds) : null;
  }
  const seconds = NUMBERS.get(text.replace(/(?<=[a-z])-(?=[a-z])/g, " "));
  return seconds === undefined ? null : String(seconds);
}

export interface TimerProposal {
  readonly seconds: string;
}

/** Whole explicit forms only. This returns data, never approval or dispatch authority. */
export function parseTimerProposal(input: unknown): TimerProposal | null {
  const text = normalized(input);
  if (text === null) return null;
  const whole = text.replace(/[.!?]$/, "").trim();
  const english = /^(?:set|start) a timer for (.+) seconds?$/.exec(whole)
    ?? /^(?:set|start) a (.+)-second timer$/.exec(whole);
  const duration = english?.[1];
  const seconds = duration === undefined ? null : parseTimerSeconds(duration);
  return seconds === null ? null : Object.freeze({ seconds });
}
