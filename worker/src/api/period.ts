import { addDays, dayInZone, zonedMidnight } from "@stats/core";
import { FILTER_KEYS, previousRange, type Filters, type Interval, type Range } from "@stats/db";

export type Period = "today" | "yesterday" | "24h" | "7d" | "30d" | "90d" | "12m" | "mtd" | "ytd" | "all" | "custom";

/**
 * Turns ?period=30d (or ?from=YYYY-MM-DD&to=YYYY-MM-DD) into an exact UTC range,
 * using the project's time zone for where days begin.
 */
export function resolveRange(q: URLSearchParams, tz: string, now = new Date()): { range: Range; interval: Interval; period: Period } {
  const period = (q.get("period") ?? (q.get("from") ? "custom" : "30d")) as Period;
  const today = dayInZone(now, tz);
  const mid = (d: string) => zonedMidnight(d, tz).toISOString();
  let from: string;
  let to: string;
  switch (period) {
    case "today":
      from = mid(today);
      to = mid(addDays(today, 1));
      break;
    case "yesterday":
      from = mid(addDays(today, -1));
      to = mid(today);
      break;
    case "24h":
      from = new Date(now.getTime() - 86400_000).toISOString();
      to = now.toISOString();
      break;
    case "7d":
      from = mid(addDays(today, -6));
      to = mid(addDays(today, 1));
      break;
    case "90d":
      from = mid(addDays(today, -89));
      to = mid(addDays(today, 1));
      break;
    case "12m":
      from = mid(addDays(today, -364));
      to = mid(addDays(today, 1));
      break;
    case "mtd":
      from = mid(today.slice(0, 8) + "01");
      to = mid(addDays(today, 1));
      break;
    case "ytd":
      from = mid(today.slice(0, 5) + "01-01");
      to = mid(addDays(today, 1));
      break;
    case "all":
      from = "2000-01-01T00:00:00.000Z";
      to = mid(addDays(today, 1));
      break;
    case "custom": {
      const f = q.get("from") ?? today;
      const t = q.get("to") ?? today;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(f) || !/^\d{4}-\d{2}-\d{2}$/.test(t)) throw new Error("from/to must be YYYY-MM-DD");
      from = mid(f);
      to = mid(addDays(t, 1));
      if (Date.parse(to) <= Date.parse(from)) throw new Error("to must not be before from");
      break;
    }
    case "30d":
    default:
      from = mid(addDays(today, -29));
      to = mid(addDays(today, 1));
  }
  const days = (Date.parse(to) - Date.parse(from)) / 86400_000;
  const requested = q.get("interval") as Interval | null;
  const interval: Interval =
    requested && ["hour", "day", "week", "month"].includes(requested)
      ? requested
      : days <= 2
        ? "hour"
        : days <= 92
          ? "day"
          : days <= 400
            ? "week"
            : "month";
  // never more than ~2000 buckets
  const safe: Interval = interval === "hour" && days > 31 ? "day" : interval;
  return { range: { from, to, tz }, interval: safe, period };
}

/** Filters come as ?f.channel=ai&f.country=PL */
export function filtersFrom(q: URLSearchParams): Filters {
  const f: Filters = {};
  for (const k of FILTER_KEYS) {
    const v = q.get(`f.${k}`);
    if (v !== null && v !== "") (f as any)[k] = v.slice(0, 300);
  }
  return f;
}

export { previousRange };
