/**
 * Local calendar days for owner lookups. One rule for every caller: an explicit IANA time
 * zone, never the process's implicit zone, and day arithmetic on dates rather than elapsed hours,
 * so a lookup across midnight or a daylight-saving change names the day the owner means.
 */

/** A requested day: `today`, `yesterday` or an absolute `YYYY-MM-DD`. */
export type CalendarDayRequest = "today" | "yesterday" | (string & {});

const MAX_TIME_ZONE_CHARS = 128;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
/** Formatters are costly to build and filters call them per entry; keep a few zones' worth. */
const MAX_CACHED_ZONES = 16;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** A time zone name the runtime accepts, bounded before it reaches `Intl`. */
export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone.length > MAX_TIME_ZONE_CHARS) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** A real Gregorian date spelled `YYYY-MM-DD`. */
export function isCalendarDay(day: unknown): day is string {
  if (typeof day !== "string" || !DAY_PATTERN.test(day)) return false;
  const time = Date.parse(`${day}T12:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

/** `today`, `yesterday` or a real absolute day. */
export function isCalendarDayRequest(day: unknown): day is CalendarDayRequest {
  return day === "today" || day === "yesterday" || isCalendarDay(day);
}

/** The local `YYYY-MM-DD` of `time` (epoch milliseconds) in `timeZone`. */
export function calendarDay(time: number, timeZone: string): string {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    if (formatters.size >= MAX_CACHED_ZONES) formatters.clear();
    formatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(time);
  const part = (type: string): string => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Resolve `today`/`yesterday` at `now` in `timeZone`; an absolute day is returned unchanged. */
export function resolveCalendarDay(day: CalendarDayRequest, now: number, timeZone: string): string {
  if (day !== "today" && day !== "yesterday") return day;
  const today = calendarDay(now, timeZone);
  // Arithmetic on the date's components, not elapsed hours in the user's time zone.
  return day === "today" ? today : new Date(Date.parse(`${today}T12:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
}
