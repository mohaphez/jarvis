export const TIMER_MAX_SECONDS = 86_400;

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

function underThousand(text: string): number | null {
  const small = NUMBERS.get(text);
  if (small !== undefined) return small;
  const hundred = /^([a-z]+) hundred(?: (?:and )?(.+))?$/.exec(text);
  const hundreds = NUMBERS.get(hundred?.[1] ?? "");
  const rest = hundred?.[2];
  if (hundreds === undefined || hundreds > 9 || (rest !== undefined && !NUMBERS.has(rest))) return null;
  return hundreds * 100 + (rest === undefined ? 0 : NUMBERS.get(rest) ?? 0);
}

/** Parse one whole quantity in digits or natural English words. */
export function quantity(text: string): number | null {
  if (/^[1-9][0-9]{0,4}$/.test(text)) return Number(text);
  const words = text.replace(/(?<=[a-z])-(?=[a-z])/g, " ");
  const thousands = /^(.+) thousand(?: (.+))?$/.exec(words);
  if (thousands === null) return underThousand(words);
  const count = NUMBERS.get(thousands[1] ?? "");
  const rest = thousands[2] === undefined ? 0 : underThousand(thousands[2]);
  return count === undefined || rest === null ? null : count * 1000 + rest;
}

export type DurationExpression =
  | { readonly kind: "seconds"; readonly seconds: string }
  | { readonly kind: "missing-unit"; readonly amount: number }
  | { readonly kind: "missing-duration" }
  | { readonly kind: "over-limit" }
  | { readonly kind: "invalid" };

/**
 * Parse a whole duration expression: one or more distinct supported units in seconds, minutes
 * and hours (including mixed forms such as "1 minute 30 seconds"), with articles "a"/"an"
 * meaning one. Missing amounts, repeated units and trailing units without amounts are invalid.
 */
export function parseDurationExpression(raw: string): DurationExpression {
  const text = raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/,/g, " ")
    .replace(/(?<=[a-z])-(?=[a-z])/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length === 0) return { kind: "missing-duration" };
  if (/[^a-z0-9 ]/u.test(text)) return { kind: "invalid" };
  const unitPattern = /\b(seconds?|minutes?|hours?)\b/gu;
  const matches = [...text.matchAll(unitPattern)];
  if (matches.length === 0) {
    const words = text.replace(/^(?:a|an) /u, "");
    const amount = quantity(words);
    if (amount !== null && amount >= 1 && amount <= TIMER_MAX_SECONDS) return { kind: "missing-unit", amount };
    if (amount !== null) return { kind: "over-limit" };
    return /^[a-z ]+$/u.test(text) ? { kind: "missing-duration" } : { kind: "invalid" };
  }
  let total = 0;
  let cursor = 0;
  const seenUnits = new Set<string>();
  for (const [index, match] of matches.entries()) {
    const segment = text.slice(cursor, match.index).trim().replace(/^and\s+/u, "").trim();
    cursor = match.index + match[0].length;
    let amount: number | null;
    if (segment === "a" || segment === "an") amount = 1;
    else if (segment === "") {
      return index === 0 ? { kind: "missing-duration" } : { kind: "invalid" };
    } else amount = quantity(segment);
    if (amount === null || amount < 1) return { kind: "invalid" };
    const unit = match[1] ?? "";
    const canonical = unit.startsWith("hour") ? "hour" : unit.startsWith("minute") ? "minute" : "second";
    if (seenUnits.has(canonical)) return { kind: "invalid" };
    seenUnits.add(canonical);
    const multiplier = canonical === "hour" ? 3600 : canonical === "minute" ? 60 : 1;
    if (amount > Math.floor(TIMER_MAX_SECONDS / multiplier)) return { kind: "over-limit" };
    total += amount * multiplier;
    if (total > TIMER_MAX_SECONDS) return { kind: "over-limit" };
  }
  const rest = text.slice(cursor).trim();
  if (rest.length > 0) return { kind: "invalid" };
  if (total < 1) return { kind: "invalid" };
  return { kind: "seconds", seconds: String(total) };
}

/** A bounded canonical duration token for trusted typed input, receipts and proposals. */
export function parseTimerSeconds(input: unknown): string | null {
  if (typeof input !== "string" || input.length === 0 || input.length > 256 || /[^\x20-\x7e]/.test(input)) return null;
  const text = input.trim().replace(/ +/g, " ").toLowerCase();
  if (/^[1-9][0-9]{0,4}$/.test(text)) {
    const seconds = Number(text);
    return seconds >= 1 && seconds <= TIMER_MAX_SECONDS ? String(seconds) : null;
  }
  const parsed = parseDurationExpression(text);
  return parsed.kind === "seconds" ? parsed.seconds : null;
}
