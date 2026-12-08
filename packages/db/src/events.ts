import type { StoredEvent } from "@stats/core";
import type { Sql } from "./sql.js";

const COLS = [
  ["project_id", "text"],
  ["property_id", "text"],
  ["platform", "text"],
  ["ts", "timestamptz"],
  ["name", "text"],
  ["visitor_id", "bigint"],
  ["session_id", "bigint"],
  ["is_entry", "boolean"],
  ["user_id", "text"],
  ["path", "text"],
  ["channel", "text"],
  ["source", "text"],
  ["referrer", "text"],
  ["medium", "text"],
  ["campaign", "text"],
  ["content", "text"],
  ["term", "text"],
  ["country", "text"],
  ["region", "text"],
  ["city", "text"],
  ["browser", "text"],
  ["os", "text"],
  ["os_version", "text"],
  ["device", "text"],
  ["app_version", "text"],
  ["locale", "text"],
  ["duration_ms", "integer"],
  ["scroll_pct", "smallint"],
  ["props", "jsonb"],
] as const;

const CHUNK = 2000;

function column(events: StoredEvent[], name: (typeof COLS)[number][0]): unknown[] {
  return events.map((e) => {
    const v = (e as any)[name];
    if (v === undefined || v === null) return null;
    if (name === "ts") return new Date(v as number).toISOString();
    if (name === "props") return JSON.stringify(v);
    return v;
  });
}

/** Inserts events in batches with one statement per chunk (unnest of column arrays). */
export async function insertEvents(sql: Sql, events: StoredEvent[]): Promise<number> {
  if (events.length === 0) return 0;
  // Make sure each month in the batch has its own partition.
  const months = new Set(events.map((e) => new Date(e.ts).toISOString().slice(0, 7)));
  for (const m of months) await sql.query("select ensure_events_partition($1::date)", [`${m}-01`]);

  const select = COLS.map(([, type], i) =>
    type === "jsonb" ? `(c${i})::jsonb` : `c${i}`,
  ).join(", ");
  const unnest = COLS.map(([, type], i) => `$${i + 1}::${type === "jsonb" ? "text" : type}[]`).join(", ");
  const alias = COLS.map((_, i) => `c${i}`).join(", ");
  const text = `insert into events (${COLS.map(([n]) => n).join(", ")})
    select ${select} from unnest(${unnest}) as t(${alias})`;

  let n = 0;
  for (let i = 0; i < events.length; i += CHUNK) {
    const chunk = events.slice(i, i + CHUNK);
    await sql.query(text, COLS.map(([name]) => column(chunk, name)));
    n += chunk.length;
  }
  return n;
}

interface IdentityRow {
  project_id: string;
  visitor_id: string;
  platform: string;
  first_seen: number;
  last_seen: number;
  user_id: string | null;
  first_channel: string;
  first_source: string;
  first_referrer: string | null;
  first_medium: string | null;
  first_campaign: string | null;
  first_landing: string | null;
  last_channel: string | null;
  last_source: string | null;
  last_campaign: string | null;
  last_touch_at: number | null;
  country: string | null;
  device: string | null;
  ads: string | null;
}

/** Builds one identity row per visitor in the batch: earliest entry = first touch, latest non-direct entry = last touch. */
export function identitiesFromEvents(events: StoredEvent[]): IdentityRow[] {
  const by = new Map<string, IdentityRow>();
  const sorted = [...events].sort((a, b) => a.ts - b.ts);
  for (const e of sorted) {
    const key = `${e.project_id}:${e.visitor_id}`;
    let row = by.get(key);
    if (!row) {
      row = {
        project_id: e.project_id,
        visitor_id: e.visitor_id,
        platform: e.platform,
        first_seen: e.ts,
        last_seen: e.ts,
        user_id: e.user_id,
        first_channel: e.channel,
        first_source: e.source,
        first_referrer: e.referrer,
        first_medium: e.medium,
        first_campaign: e.campaign,
        first_landing: e.path || null,
        last_channel: null,
        last_source: null,
        last_campaign: null,
        last_touch_at: null,
        country: e.country,
        device: e.device,
        ads: null,
      };
      by.set(key, row);
    }
    row.last_seen = Math.max(row.last_seen, e.ts);
    if (e.user_id) row.user_id = e.user_id;
    if (e.is_entry && e.channel !== "direct") {
      row.last_channel = e.channel;
      row.last_source = e.source;
      row.last_campaign = e.campaign;
      row.last_touch_at = e.ts;
    }
    const ads = e.props?.["$ads"];
    if (typeof ads === "string" && !row.ads) row.ads = ads;
  }
  return [...by.values()];
}

/**
 * Upserts identities. First touch never changes once written; last touch, last seen,
 * user id and ad attribution are updated.
 */
export async function upsertIdentities(sql: Sql, rows: IdentityRow[]): Promise<void> {
  if (rows.length === 0) return;
  const cols: [keyof IdentityRow, string][] = [
    ["project_id", "text"],
    ["visitor_id", "bigint"],
    ["platform", "text"],
    ["first_seen", "timestamptz"],
    ["last_seen", "timestamptz"],
    ["user_id", "text"],
    ["first_channel", "text"],
    ["first_source", "text"],
    ["first_referrer", "text"],
    ["first_medium", "text"],
    ["first_campaign", "text"],
    ["first_landing", "text"],
    ["last_channel", "text"],
    ["last_source", "text"],
    ["last_campaign", "text"],
    ["last_touch_at", "timestamptz"],
    ["country", "text"],
    ["device", "text"],
    ["ads", "text"],
  ];
  for (let i = 0; i < rows.length; i += 2000) {
    const chunk = rows.slice(i, i + 2000);
    const params = cols.map(([k, type]) =>
      chunk.map((r) => {
        const v = r[k];
        if (v === null || v === undefined) return null;
        return type === "timestamptz" ? new Date(v as number).toISOString() : v;
      }),
    );
    await sql.query(
      `insert into identities (project_id, visitor_id, platform, first_seen, last_seen, user_id,
         first_channel, first_source, first_referrer, first_medium, first_campaign, first_landing,
         last_channel, last_source, last_campaign, last_touch_at, country, device, ads_attribution)
       select c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, (c18)::jsonb
       from unnest(${cols.map(([, t], j) => `$${j + 1}::${t}[]`).join(", ")})
         as t(${cols.map((_, j) => `c${j}`).join(", ")})
       on conflict (project_id, visitor_id) do update set
         last_seen = greatest(identities.last_seen, excluded.last_seen),
         user_id = coalesce(excluded.user_id, identities.user_id),
         last_channel = case when excluded.last_touch_at is not null
                              and (identities.last_touch_at is null or excluded.last_touch_at >= identities.last_touch_at)
                             then excluded.last_channel else identities.last_channel end,
         last_source = case when excluded.last_touch_at is not null
                              and (identities.last_touch_at is null or excluded.last_touch_at >= identities.last_touch_at)
                             then excluded.last_source else identities.last_source end,
         last_campaign = case when excluded.last_touch_at is not null
                              and (identities.last_touch_at is null or excluded.last_touch_at >= identities.last_touch_at)
                             then excluded.last_campaign else identities.last_campaign end,
         last_touch_at = greatest(identities.last_touch_at, excluded.last_touch_at),
         ads_attribution = coalesce(identities.ads_attribution, excluded.ads_attribution),
         -- an earlier event can arrive late (offline app batches): keep the true first touch
         first_seen = least(identities.first_seen, excluded.first_seen)`,
      params,
    );
  }
}

/** Writes a batch from a project room: events plus identity updates, in one transaction. */
export async function writeBatch(sql: Sql, events: StoredEvent[]): Promise<number> {
  if (events.length === 0) return 0;
  return sql.tx(async (q) => {
    const n = await insertEvents(q, events);
    await upsertIdentities(q, identitiesFromEvents(events));
    return n;
  });
}

/**
 * An app install opened from a link on the website (the link carried the web visitor id):
 * if the install has no better source of its own, it inherits the web visit's first touch.
 */
export async function linkWebVisitor(sql: Sql, projectId: string, appVisitorId: string, webVisitorId: string): Promise<void> {
  await sql.query(
    `update identities a set
       first_channel = w.first_channel, first_source = w.first_source, first_referrer = w.first_referrer,
       first_medium = w.first_medium, first_campaign = w.first_campaign, first_landing = w.first_landing,
       user_id = coalesce(a.user_id, w.user_id)
     from identities w
     where a.project_id = $1 and a.visitor_id = $2::bigint and w.project_id = $1 and w.visitor_id = $3::bigint
       and a.first_channel in ('app_store', 'direct')`,
    [projectId, appVisitorId, webVisitorId],
  );
}
