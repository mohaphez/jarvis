import { withoutJarvisAddress } from "../spoken-prefix.js";

const ENGLISH_SMALL = [
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
] as const;
const NUMBERS = new Map<string, number>();
for (const [index, word] of ENGLISH_SMALL.entries()) NUMBERS.set(word, index + 1);
for (const [tens, word] of [[20, "twenty"], [30, "thirty"], [40, "forty"], [50, "fifty"], [60, "sixty"], [70, "seventy"], [80, "eighty"], [90, "ninety"]] as const) {
  NUMBERS.set(word, tens);
  for (const [index, unit] of ENGLISH_SMALL.slice(0, 9).entries()) {
    NUMBERS.set(`${word} ${unit}`, tens + index + 1);
  }
}

export const TIMER_MAX_SECONDS = 86_400;

function underThousand(text: string): number | null {
  const small = NUMBERS.get(text);
  if (small !== undefined) return small;
  const hundred = /^([a-z]+) hundred(?: (?:and )?(.+))?$/.exec(text);
  const hundreds = NUMBERS.get(hundred?.[1] ?? "");
  const rest = hundred?.[2];
  if (hundreds === undefined || hundreds > 9 || (rest !== undefined && !NUMBERS.has(rest))) return null;
  return hundreds * 100 + (rest === undefined ? 0 : NUMBERS.get(rest) ?? 0);
}

function quantity(text: string): number | null {
  if (/^[1-9][0-9]{0,4}$/.test(text)) return Number(text);
  const words = text.replace(/(?<=[a-z])-(?=[a-z])/g, " ");
  const thousands = /^(.+) thousand(?: (.+))?$/.exec(words);
  if (thousands === null) return underThousand(words);
  const count = NUMBERS.get(thousands[1] ?? "");
  const rest = thousands[2] === undefined ? 0 : underThousand(thousands[2]);
  return count === undefined || rest === null ? null : count * 1000 + rest;
}

function normalized(input: unknown): string | null {
  if (typeof input !== "string" || input.length === 0 || input.length > 256 || /[^\x20-\x7e]/.test(input)) return null;
  return input.trim().replace(/ +/g, " ").toLowerCase();
}

/** A bounded duration token for both trusted typed input and untrusted voice proposals. */
export function parseTimerSeconds(input: unknown): string | null {
  const text = normalized(input);
  if (text === null) return null;
  const duration = /^(.+?) (seconds?|minutes?|hours?)$/.exec(text);
  const amount = quantity(duration?.[1] ?? text);
  const unit = duration?.[2];
  const multiplier = unit?.startsWith("hour") ? 3600 : unit?.startsWith("minute") ? 60 : 1;
  const seconds = amount === null ? 0 : amount * multiplier;
  return seconds >= 1 && seconds <= TIMER_MAX_SECONDS ? String(seconds) : null;
}

export interface TimerProposal {
  readonly seconds: string;
}

function timerRequest(input: unknown): string | null {
  const text = normalized(input);
  if (text === null) return null;
  const request = text.replace(/[.!?]$/, "").trim().replace(/^(?:hi|hello|great|okay|ok)[,.!]? +/, "");
  return withoutJarvisAddress(request)
    .replace(/^(?:please +|(?:could|can|would) you (?:please +)?)/, "")
    .replace(/,? please$/, "").replace(/ for me$/, "");
}

/** For negative feedback only. Never dispatch from a partial match. */
export function resemblesTimerRequest(input: string): boolean {
  return /^(?:set(?: up)?|start) .*\btimer\b/u.test(timerRequest(input) ?? "");
}

/** Whole explicit forms only. This returns data, never approval or dispatch authority. */
export function parseTimerProposal(input: unknown): TimerProposal | null {
  const whole = timerRequest(input);
  if (whole === null) return null;
  const command = /^(?:set(?: up)?|start) (?:(?:a|the) )?(.+)$/.exec(whole)?.[1];
  let duration: string | undefined;
  if (command === undefined) {
    duration = /^timer(?: for)? (.+)$/.exec(whole)?.[1];
  } else {
    const compound = /^(.+)[ -](seconds?|minutes?|hours?) timer$/.exec(command);
    duration = compound?.[1] !== undefined && compound[2] !== undefined
      ? `${compound[1]} ${compound[2]}`
      : /^timer for (.+ (?:seconds?|minutes?|hours?))$/.exec(command)?.[1];
  }
  const seconds = duration === undefined ? null : parseTimerSeconds(duration);
  return seconds === null ? null : Object.freeze({ seconds });
}
