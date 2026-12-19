const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/u;

/** Validate an IANA time zone with Intl; returns the canonical zone name or null. */
export function validZone(zone: string): string | null {
  if (zone.length === 0 || zone.length > 64) return null;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
    return resolved;
  } catch { return null; }
}

export function systemZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Convert a local wall time "YYYY-MM-DD HH:MM" in an IANA zone to UTC epoch milliseconds. */
export function zonedDateTimeToEpoch(zone: string, text: string): number | null {
  const canonical = validZone(zone);
  const match = DATE_TIME.exec(text.trim());
  if (canonical === null || match === null) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: canonical, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(guess));
    const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? "0");
    const rendered = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
    const delta = target - rendered;
    if (delta === 0) {
      const verify = new Intl.DateTimeFormat("en-CA", {
        timeZone: canonical, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }).formatToParts(new Date(guess));
      const read = (type: string): number => Number(verify.find((part) => part.type === type)?.value ?? "0");
      return read("year") === year && read("month") === month && read("day") === day &&
        read("hour") === hour && read("minute") === minute ? guess : null;
    }
    guess += delta;
  }
  return null;
}

/** Local wall-clock HH:MM in a zone for an epoch, used by quiet-hour evaluation. */
export function localMinutes(epoch: number, zone: string): number | null {
  const canonical = validZone(zone);
  if (canonical === null) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: canonical, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(epoch));
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "");
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "");
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  return hour * 60 + minute;
}

export function parseClock(text: string): number | null {
  const match = /^([01][0-9]|2[0-3]):([0-5][0-9])$/u.exec(text.trim());
  if (match === null) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}
