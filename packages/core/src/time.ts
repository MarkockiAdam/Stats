/** Calendar date (YYYY-MM-DD) of an instant in a time zone. */
export function dayInZone(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
    return parts; // en-CA formats as YYYY-MM-DD
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** Milliseconds from `date` until the next midnight in `timeZone`. */
export function msUntilNextMidnight(date: Date, timeZone: string): number {
  const today = dayInZone(date, timeZone);
  // step forward in 15-minute slices until the date changes (handles DST and odd offsets)
  let t = date.getTime();
  const step = 15 * 60 * 1000;
  let guard = 0;
  while (dayInZone(new Date(t), timeZone) === today && guard++ < 200) t += step;
  // refine to the minute
  let lo = t - step;
  let hi = t;
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (dayInZone(new Date(mid), timeZone) === today) lo = mid;
    else hi = mid;
  }
  return Math.max(0, hi - date.getTime());
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function addDays(day: string, n: number): string {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
