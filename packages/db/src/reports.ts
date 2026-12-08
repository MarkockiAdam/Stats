import type { Sql } from "./sql.js";

/**
 * Every report the dashboard, the API and MCP use. All SQL lives here, behind plain functions,
 * so moving events to another store later means reimplementing this file only.
 *
 * Conventions:
 * - `range.from` inclusive, `range.to` exclusive, both ISO instants; `range.tz` buckets days.
 * - Money is in USD (`usd_gross`), sandbox/test payments excluded unless asked.
 * - Ids come back as strings (bigint), numbers as JS numbers.
 */

export interface Range {
  from: string;
  to: string;
  tz: string;
}

export interface Filters {
  property_id?: string;
  platform?: string;
  channel?: string;
  source?: string;
  campaign?: string;
  medium?: string;
  referrer?: string;
  path?: string;
  entry_page?: string;
  country?: string;
  region?: string;
  city?: string;
  device?: string;
  browser?: string;
  os?: string;
  app_version?: string;
  event?: string;
}

export const FILTER_KEYS: (keyof Filters)[] = [
  "property_id",
  "platform",
  "channel",
  "source",
  "campaign",
  "medium",
  "referrer",
  "path",
  "entry_page",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "app_version",
  "event",
];

/** Events that are not a person doing something (crawlers, measurements). */
const NOT_ACTIVITY = `('$crawl', '$vital', '$error', '$crash')`;
const PAGE = `('pageview', 'screen')`;

class Params {
  values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

function likeOrEq(col: string, value: string, p: Params): string {
  if (value.includes("*")) return `${col} like ${p.add(value.replace(/[%_]/g, "\\$&").replace(/\*/g, "%"))}`;
  return `${col} = ${p.add(value)}`;
}

/** WHERE for events: project, time range, filters. Column prefix lets it work in joins. */
function eventWhere(projectId: string, range: Range, f: Filters, p: Params, a = ""): string {
  const c = (n: string) => (a ? `${a}.${n}` : n);
  const parts = [`${c("project_id")} = ${p.add(projectId)}`, `${c("ts")} >= ${p.add(range.from)}::timestamptz`, `${c("ts")} < ${p.add(range.to)}::timestamptz`];
  for (const key of FILTER_KEYS) {
    const v = f[key];
    if (v === undefined || v === null || v === "") continue;
    if (key === "path") parts.push(likeOrEq(c("path"), v, p));
    else if (key === "entry_page")
      parts.push(
        `${c("session_id")} in (select session_id from events where project_id = ${p.add(projectId)} and is_entry and ${likeOrEq("path", v, p)} and ts >= ${p.add(range.from)}::timestamptz and ts < ${p.add(range.to)}::timestamptz)`,
      );
    else if (key === "event") parts.push(`${c("name")} = ${p.add(v)}`);
    else if (key === "referrer") parts.push(likeOrEq(c("referrer"), v, p));
    else parts.push(`${c(key)} = ${p.add(v)}`);
  }
  return parts.join(" and ");
}

function hasEventFilters(f: Filters): boolean {
  return FILTER_KEYS.some((k) => f[k] !== undefined && f[k] !== null && f[k] !== "");
}

/** WHERE for payments in range; when event filters are set, only payments by matching visitors. */
function paymentWhere(projectId: string, range: Range, f: Filters, p: Params, opts: { sandbox?: boolean; a?: string } = {}): string {
  const a = opts.a ? `${opts.a}.` : "";
  const parts = [`${a}project_id = ${p.add(projectId)}`, `${a}occurred_at >= ${p.add(range.from)}::timestamptz`, `${a}occurred_at < ${p.add(range.to)}::timestamptz`];
  if (!opts.sandbox) parts.push(`${a}environment = 'production'`);
  if (f.platform) parts.push(`${a}platform = ${p.add(f.platform)}`);
  const eventOnly = { ...f, platform: undefined };
  if (hasEventFilters(eventOnly)) {
    const inner = new Params();
    inner.values = p.values; // share numbering
    const w = eventWhere(projectId, widen(range), eventOnly, inner);
    parts.push(`${a}visitor_id in (select visitor_id from events where ${w})`);
  }
  return parts.join(" and ");
}

/** Payments often come days after the visit: look back 90 days for the visitor's events. */
function widen(range: Range): Range {
  const from = new Date(Date.parse(range.from) - 90 * 86400_000).toISOString();
  return { ...range, from };
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

export function previousRange(range: Range): Range {
  const len = Date.parse(range.to) - Date.parse(range.from);
  return { from: new Date(Date.parse(range.from) - len).toISOString(), to: range.from, tz: range.tz };
}

// ───────────────────────── overview ─────────────────────────

export interface Overview {
  visitors: number;
  visits: number;
  pageviews: number;
  bounce_rate: number;
  avg_visit_seconds: number;
  revenue: number;
  net_revenue: number;
  refunds: number;
  payments: number;
  payers: number;
  conversion_rate: number;
  revenue_per_visitor: number;
}

export async function overview(sql: Sql, projectId: string, range: Range, f: Filters = {}): Promise<Overview> {
  const p = new Params();
  const w = eventWhere(projectId, range, f, p);
  const [traffic] = await sql.query(
    `with s as (
       select session_id, visitor_id,
              count(*) filter (where name in ${PAGE}) as pages,
              count(*) filter (where name not in ${PAGE} and name not like '$%') as actions,
              extract(epoch from max(ts) - min(ts)) + coalesce(max(duration_ms) filter (where name in ${PAGE}), 0) / 1000.0 as secs
       from events where ${w} and name not in ${NOT_ACTIVITY}
       group by session_id, visitor_id)
     select count(distinct visitor_id)::int as visitors,
            count(*)::int as visits,
            coalesce(sum(pages), 0)::int as pageviews,
            coalesce(avg(case when pages <= 1 and actions = 0 then 1.0 else 0.0 end), 0)::float8 as bounce_rate,
            coalesce(avg(secs), 0)::float8 as avg_visit_seconds
     from s`,
    p.values,
  );
  const q = new Params();
  const pw = paymentWhere(projectId, range, f, q);
  const [money] = await sql.query(
    `select coalesce(sum(usd_gross) filter (where usd_gross > 0), 0)::float8 as revenue,
            coalesce(sum(coalesce(usd_net, usd_gross)), 0)::float8 as net_revenue,
            coalesce(-sum(usd_gross) filter (where usd_gross < 0), 0)::float8 as refunds,
            count(*) filter (where usd_gross > 0)::int as payments,
            count(distinct coalesce(visitor_id::text, provider_customer_id, provider_txn_id)) filter (where usd_gross > 0)::int as payers
     from payments where ${pw}`,
    q.values,
  );
  const visitors = num(traffic?.visitors);
  const revenue = num(money?.revenue);
  const payers = num(money?.payers);
  return {
    visitors,
    visits: num(traffic?.visits),
    pageviews: num(traffic?.pageviews),
    bounce_rate: num(traffic?.bounce_rate),
    avg_visit_seconds: num(traffic?.avg_visit_seconds),
    revenue,
    net_revenue: num(money?.net_revenue),
    refunds: num(money?.refunds),
    payments: num(money?.payments),
    payers,
    conversion_rate: visitors > 0 ? payers / visitors : 0,
    revenue_per_visitor: visitors > 0 ? revenue / visitors : 0,
  };
}

// ───────────────────────── time series ─────────────────────────

export type Interval = "hour" | "day" | "week" | "month";

export interface SeriesPoint {
  t: string; // local bucket start, "YYYY-MM-DDTHH:MM"
  visitors: number;
  visits: number;
  pageviews: number;
  revenue: number;
}

export async function timeseries(sql: Sql, projectId: string, range: Range, interval: Interval, f: Filters = {}): Promise<SeriesPoint[]> {
  const p = new Params();
  const w = eventWhere(projectId, range, f, p);
  const tz = p.add(range.tz);
  const iv = p.add(interval);
  const traffic = await sql.query(
    `select to_char(date_trunc(${iv}, ts at time zone ${tz}), 'YYYY-MM-DD"T"HH24:MI') as t,
            count(distinct visitor_id)::int as visitors,
            count(distinct session_id)::int as visits,
            count(*) filter (where name in ${PAGE})::int as pageviews
     from events where ${w} and name not in ${NOT_ACTIVITY}
     group by 1`,
    p.values,
  );
  const q = new Params();
  const pw = paymentWhere(projectId, range, f, q);
  const qtz = q.add(range.tz);
  const qiv = q.add(interval);
  const money = await sql.query(
    `select to_char(date_trunc(${qiv}, occurred_at at time zone ${qtz}), 'YYYY-MM-DD"T"HH24:MI') as t,
            coalesce(sum(usd_gross) filter (where usd_gross > 0), 0)::float8 as revenue
     from payments where ${pw} group by 1`,
    q.values,
  );
  const s = new Params();
  const buckets = await sql.query<{ t: string }>(
    `select to_char(g, 'YYYY-MM-DD"T"HH24:MI') as t
     from generate_series(date_trunc(${s.add(interval)}, ${s.add(range.from)}::timestamptz at time zone ${s.add(range.tz)}),
                          (${s.add(range.to)}::timestamptz - interval '1 second') at time zone $3,
                          ('1 ' || $1)::interval) g`,
    s.values,
  );
  const tmap = new Map(traffic.map((r: any) => [r.t, r]));
  const mmap = new Map(money.map((r: any) => [r.t, num(r.revenue)]));
  return buckets.map(({ t }) => {
    const r: any = tmap.get(t);
    return { t, visitors: num(r?.visitors), visits: num(r?.visits), pageviews: num(r?.pageviews), revenue: mmap.get(t) ?? 0 };
  });
}

// ───────────────────────── breakdowns ─────────────────────────

export type Dimension =
  | "channel"
  | "source"
  | "referrer"
  | "campaign"
  | "medium"
  | "page"
  | "entry_page"
  | "exit_page"
  | "country"
  | "region"
  | "city"
  | "browser"
  | "os"
  | "device"
  | "platform"
  | "app_version"
  | "locale"
  | "event";

export const DIMENSIONS: Dimension[] = [
  "channel",
  "source",
  "referrer",
  "campaign",
  "medium",
  "page",
  "entry_page",
  "exit_page",
  "country",
  "region",
  "city",
  "browser",
  "os",
  "device",
  "platform",
  "app_version",
  "locale",
  "event",
];

/** Dimensions that describe where a visitor came from: revenue is credited via first touch. */
const TOUCH_DIMS: Partial<Record<Dimension, string>> = {
  channel: "first_channel",
  source: "first_source",
  referrer: "first_referrer",
  campaign: "first_campaign",
  medium: "first_medium",
  entry_page: "first_landing",
  country: "country",
  device: "device",
  platform: "platform",
};

export interface BreakdownRow {
  value: string;
  visitors: number;
  visits: number;
  pageviews: number;
  revenue: number;
  payers: number;
  conversion_rate: number;
}

export async function breakdown(
  sql: Sql,
  projectId: string,
  range: Range,
  dimension: Dimension,
  f: Filters = {},
  limit = 50,
): Promise<BreakdownRow[]> {
  if (!DIMENSIONS.includes(dimension)) throw new Error(`Unknown dimension ${dimension}`);
  const p = new Params();
  const w = eventWhere(projectId, range, f, p);
  let rows: any[];
  if (dimension === "exit_page") {
    rows = await sql.query(
      `with last as (
         select distinct on (session_id) session_id, visitor_id, path
         from events where ${w} and name in ${PAGE} order by session_id, ts desc)
       select coalesce(path, '') as value, count(distinct visitor_id)::int as visitors, count(*)::int as visits, count(*)::int as pageviews
       from last group by 1 order by visitors desc limit ${Number(limit)}`,
      p.values,
    );
  } else {
    const col =
      dimension === "page" || dimension === "entry_page"
        ? "path"
        : dimension === "event"
          ? "name"
          : dimension;
    const extra =
      dimension === "page"
        ? `and name in ${PAGE}`
        : dimension === "entry_page"
          ? `and is_entry`
          : dimension === "event"
            ? `and name not in ('pageview', 'screen') and name not like '$%'`
            : `and name not in ${NOT_ACTIVITY}`;
    rows = await sql.query(
      `select coalesce(${col}::text, '') as value,
              count(distinct visitor_id)::int as visitors,
              count(distinct session_id)::int as visits,
              count(*) filter (where name in ${PAGE})::int as pageviews
       from events where ${w} ${extra}
       group by 1 order by visitors desc, value limit ${Number(limit)}`,
      p.values,
    );
  }

  // revenue per value
  const q = new Params();
  const pw = paymentWhere(projectId, range, f, q, { a: "pay" });
  const touch = TOUCH_DIMS[dimension];
  let money: any[];
  if (touch) {
    money = await sql.query(
      `select coalesce(i.${touch}::text, '') as value,
              coalesce(sum(pay.usd_gross) filter (where pay.usd_gross > 0), 0)::float8 as revenue,
              count(distinct pay.visitor_id) filter (where pay.usd_gross > 0)::int as payers
       from payments pay join identities i on i.project_id = pay.project_id and i.visitor_id = pay.visitor_id
       where ${pw} group by 1`,
      q.values,
    );
  } else {
    // credited to every value the paying visitor had (assisted revenue)
    const col = dimension === "page" || dimension === "exit_page" ? "path" : dimension === "event" ? "name" : dimension;
    const wf = q.add(new Date(Date.parse(range.from) - 90 * 86400_000).toISOString());
    const wt = q.add(range.to);
    money = await sql.query(
      `with v as (
         select distinct e.visitor_id, coalesce(e.${col}::text, '') as value
         from events e
         where e.project_id = $1 and e.ts >= ${wf}::timestamptz and e.ts < ${wt}::timestamptz
           and e.visitor_id in (select pay.visitor_id from payments pay where ${pw}))
       select v.value, coalesce(sum(pay.usd_gross) filter (where pay.usd_gross > 0), 0)::float8 as revenue,
              count(distinct pay.visitor_id) filter (where pay.usd_gross > 0)::int as payers
       from payments pay join v on v.visitor_id = pay.visitor_id
       where ${pw} group by 1`,
      q.values,
    );
  }
  const mm = new Map(money.map((r) => [r.value, r]));
  const out: BreakdownRow[] = rows.map((r) => {
    const m = mm.get(r.value);
    const visitors = num(r.visitors);
    const payers = num(m?.payers);
    return {
      value: r.value,
      visitors,
      visits: num(r.visits),
      pageviews: num(r.pageviews),
      revenue: num(m?.revenue),
      payers,
      conversion_rate: visitors > 0 ? payers / visitors : 0,
    };
  });
  // values that earned money but had no visits in range (visit was earlier) still show up
  const seen = new Set(out.map((r) => r.value));
  for (const m of money) {
    if (!seen.has(m.value) && num(m.revenue) > 0) {
      out.push({ value: m.value, visitors: 0, visits: 0, pageviews: 0, revenue: num(m.revenue), payers: num(m.payers), conversion_rate: 0 });
    }
  }
  return out;
}

// ───────────────────────── revenue ─────────────────────────

export async function revenueSummary(sql: Sql, projectId: string, range: Range, f: Filters = {}) {
  const p = new Params();
  const pw = paymentWhere(projectId, range, f, p);
  const [totals] = await sql.query(
    `select coalesce(sum(usd_gross) filter (where usd_gross > 0), 0)::float8 as gross,
            coalesce(sum(coalesce(usd_net, usd_gross)), 0)::float8 as net,
            coalesce(-sum(usd_gross) filter (where usd_gross < 0), 0)::float8 as refunds,
            count(*) filter (where usd_gross > 0)::int as payments,
            count(*) filter (where usd_gross < 0)::int as refund_count,
            count(distinct coalesce(visitor_id::text, provider_customer_id, provider_txn_id)) filter (where usd_gross > 0)::int as payers,
            coalesce(sum(usd_gross) filter (where usd_gross > 0 and visitor_id is null), 0)::float8 as unattributed
     from payments where ${pw}`,
    p.values,
  );
  const by = async (col: string) =>
    (await sql.query(
      `select coalesce(${col}, 'unknown') as value,
              coalesce(sum(usd_gross) filter (where usd_gross > 0), 0)::float8 as revenue,
              coalesce(sum(coalesce(usd_net, usd_gross)), 0)::float8 as net,
              count(*) filter (where usd_gross > 0)::int as payments
       from payments where ${pw} group by 1 order by revenue desc limit 50`,
      p.values,
    )).map((r: any) => ({ value: r.value, revenue: num(r.revenue), net: num(r.net), payments: num(r.payments) }));

  const s = new Params();
  s.add(projectId);
  const [subs] = await sql.query(
    `select coalesce(sum(mrr_usd) filter (where status in ('active', 'past_due')), 0)::float8 as mrr,
            count(*) filter (where status in ('active', 'past_due'))::int as active,
            count(*) filter (where status = 'trialing')::int as trialing,
            count(*) filter (where canceled_at >= $2::timestamptz and canceled_at < $3::timestamptz)::int as churned
     from subscriptions where project_id = $1 and environment = 'production'`,
    [projectId, range.from, range.to],
  );
  return {
    gross: num(totals?.gross),
    net: num(totals?.net),
    refunds: num(totals?.refunds),
    payments: num(totals?.payments),
    refund_count: num(totals?.refund_count),
    payers: num(totals?.payers),
    unattributed: num(totals?.unattributed),
    mrr: num(subs?.mrr),
    active_subscriptions: num(subs?.active),
    trialing: num(subs?.trialing),
    churned: num(subs?.churned),
    by_kind: await by("kind"),
    by_platform: await by("platform"),
    by_product: await by("product_id"),
    by_country: await by("country"),
    by_provider: await by("provider"),
  };
}

export interface PaymentRow {
  id: string;
  occurred_at: string;
  provider: string;
  kind: string;
  product_id: string | null;
  gross: number;
  currency: string;
  usd_gross: number;
  usd_net: number | null;
  country: string | null;
  platform: string | null;
  visitor_id: string | null;
  first_channel: string | null;
  first_source: string | null;
  first_campaign: string | null;
  first_landing: string | null;
  first_referrer: string | null;
  first_seen: string | null;
  environment: string;
}

export async function paymentsFeed(
  sql: Sql,
  projectId: string,
  range: Range,
  opts: { limit?: number; before?: string; sandbox?: boolean } = {},
): Promise<PaymentRow[]> {
  const p = new Params();
  const pw = paymentWhere(projectId, range, {}, p, { sandbox: opts.sandbox, a: "pay" });
  const before = opts.before ? ` and pay.id < ${p.add(opts.before)}::bigint` : "";
  const rows = await sql.query(
    `select pay.id::text, pay.occurred_at, pay.provider, pay.kind, pay.product_id, pay.gross::float8, pay.currency,
            pay.usd_gross::float8, pay.usd_net::float8, pay.country, pay.platform, pay.visitor_id::text, pay.environment,
            i.first_channel, i.first_source, i.first_campaign, i.first_landing, i.first_referrer, i.first_seen
     from payments pay
     left join identities i on i.project_id = pay.project_id and i.visitor_id = pay.visitor_id
     where ${pw}${before}
     order by pay.occurred_at desc, pay.id desc limit ${Math.min(500, opts.limit ?? 100)}`,
    p.values,
  );
  return rows.map((r: any) => ({ ...r, occurred_at: iso(r.occurred_at), first_seen: r.first_seen ? iso(r.first_seen) : null }));
}

// ───────────────────────── attribution ─────────────────────────

export type AttributionDimension = "channel" | "source" | "campaign" | "referrer" | "landing" | "medium";

export interface AttributionRow {
  value: string;
  visitors: number;
  payers: number;
  payments: number;
  revenue: number;
  net_revenue: number;
  conversion_rate: number;
  revenue_per_visitor: number;
  avg_days_to_pay: number | null;
  refund_rate: number;
  /** All revenue ever from visitors who first arrived in the range, per paying visitor. */
  ltv_per_payer: number;
}

/**
 * Revenue by where people came from. `first` credits the first touch, `last` the last
 * non-direct touch before paying (falls back to first touch).
 */
export async function attribution(
  sql: Sql,
  projectId: string,
  range: Range,
  dimension: AttributionDimension,
  model: "first" | "last" = "first",
  f: Filters = {},
): Promise<AttributionRow[]> {
  const firstCol = ({ channel: "first_channel", source: "first_source", campaign: "first_campaign", referrer: "first_referrer", landing: "first_landing", medium: "first_medium" } as const)[dimension];
  const lastCol = ({ channel: "last_channel", source: "last_source", campaign: "last_campaign" } as Record<string, string>)[dimension];
  const expr = model === "last" && lastCol ? `coalesce(i.${lastCol}, i.${firstCol})` : `i.${firstCol}`;

  const p = new Params();
  p.add(projectId); // $1
  p.add(range.from); // $2
  p.add(range.to); // $3
  const platform = f.platform ? ` and i.platform = ${p.add(f.platform)}` : "";
  const prop = f.property_id ? ` and exists (select 1 from events e where e.project_id = $1 and e.visitor_id = i.visitor_id and e.property_id = ${p.add(f.property_id)})` : "";
  const rows = await sql.query(
    `with new_visitors as (
       select coalesce(${expr}, '') as value, count(*)::int as visitors
       from identities i where i.project_id = $1 and i.first_seen >= $2::timestamptz and i.first_seen < $3::timestamptz${platform}${prop}
       group by 1),
     paid as (
       select coalesce(${expr}, '(unattributed)') as value,
              count(distinct pay.visitor_id) filter (where pay.usd_gross > 0)::int as payers,
              count(*) filter (where pay.usd_gross > 0)::int as payments,
              coalesce(sum(pay.usd_gross) filter (where pay.usd_gross > 0), 0)::float8 as revenue,
              coalesce(sum(coalesce(pay.usd_net, pay.usd_gross)), 0)::float8 as net_revenue,
              coalesce(-sum(pay.usd_gross) filter (where pay.usd_gross < 0), 0)::float8 as refunds,
              avg(extract(epoch from pay.occurred_at - i.first_seen) / 86400.0) filter (where pay.usd_gross > 0)::float8 as days_to_pay
       from payments pay left join identities i on i.project_id = pay.project_id and i.visitor_id = pay.visitor_id
       where pay.project_id = $1 and pay.occurred_at >= $2::timestamptz and pay.occurred_at < $3::timestamptz
         and pay.environment = 'production'${f.platform ? ` and pay.platform = ${p.add(f.platform)}` : ""}
       group by 1),
     ltv as (
       select coalesce(${expr}, '') as value,
              coalesce(sum(pay.usd_gross), 0)::float8 as lifetime,
              count(distinct pay.visitor_id) filter (where pay.usd_gross > 0)::int as lifetime_payers
       from identities i join payments pay on pay.project_id = i.project_id and pay.visitor_id = i.visitor_id and pay.environment = 'production'
       where i.project_id = $1 and i.first_seen >= $2::timestamptz and i.first_seen < $3::timestamptz${platform}
       group by 1)
     select coalesce(n.value, paid.value, ltv.value) as value,
            coalesce(n.visitors, 0) as visitors, coalesce(paid.payers, 0) as payers, coalesce(paid.payments, 0) as payments,
            coalesce(paid.revenue, 0) as revenue, coalesce(paid.net_revenue, 0) as net_revenue, coalesce(paid.refunds, 0) as refunds,
            paid.days_to_pay, coalesce(ltv.lifetime, 0) as lifetime, coalesce(ltv.lifetime_payers, 0) as lifetime_payers
     from new_visitors n
     full join paid on paid.value = n.value
     full join ltv on ltv.value = coalesce(n.value, paid.value)
     order by revenue desc, visitors desc`,
    p.values,
  );
  return rows.map((r: any) => {
    const visitors = num(r.visitors);
    const revenue = num(r.revenue);
    const payers = num(r.payers);
    return {
      value: r.value,
      visitors,
      payers,
      payments: num(r.payments),
      revenue,
      net_revenue: num(r.net_revenue),
      conversion_rate: visitors > 0 ? payers / visitors : 0,
      revenue_per_visitor: visitors > 0 ? revenue / visitors : 0,
      avg_days_to_pay: r.days_to_pay === null || r.days_to_pay === undefined ? null : num(r.days_to_pay),
      refund_rate: revenue > 0 ? num(r.refunds) / revenue : 0,
      ltv_per_payer: num(r.lifetime_payers) > 0 ? num(r.lifetime) / num(r.lifetime_payers) : 0,
    };
  });
}

// ───────────────────────── funnels ─────────────────────────

export type FunnelStep =
  | { kind: "page"; path: string; label?: string }
  | { kind: "event"; name: string; label?: string; prop?: { key: string; value: string } }
  | { kind: "payment"; label?: string };

export interface FunnelResult {
  steps: { label: string; visitors: number; conversion_from_start: number; conversion_from_previous: number; median_seconds_from_previous: number | null }[];
  by_group?: Record<string, number[]>;
}

export async function funnel(
  sql: Sql,
  projectId: string,
  range: Range,
  steps: FunnelStep[],
  windowHours = 24,
  f: Filters = {},
  groupBy?: "channel" | "source" | "platform" | "device" | "country",
): Promise<FunnelResult> {
  if (steps.length < 2 || steps.length > 10) throw new Error("A funnel needs 2 to 10 steps");
  if (steps[0]!.kind === "payment") throw new Error("A funnel can't start with a payment");
  const q = new Params();
  const baseQ = eventWhere(projectId, range, f, q, "e");
  const winQ = q.add(`${Math.max(1, Math.min(24 * 90, windowHours))} hours`);
  const matchQ = (s: FunnelStep, a: string): string => {
    if (s.kind === "page") return `${a}.name in ${PAGE} and ${likeOrEq(`${a}.path`, s.path, q)}`;
    if (s.kind === "event") {
      let m = `${a}.name = ${q.add(s.name)}`;
      if (s.prop) m += ` and ${a}.props ->> ${q.add(s.prop.key)} = ${q.add(s.prop.value)}`;
      return m;
    }
    throw new Error("unreachable");
  };
  const grp = groupBy ? `e.${groupBy}` : `''`;
  // s1: each visitor's first matching step-1 event in range; t0 starts the window.
  // sN: the earliest match of step N after step N-1, within the window from t0.
  const cq: string[] = [
    `s1 as (select distinct on (e.visitor_id) e.visitor_id, e.ts, e.ts as t0, coalesce(${grp}::text, '') as grp
            from events e where ${baseQ} and ${matchQ(steps[0]!, "e")} order by e.visitor_id, e.ts)`,
  ];
  for (let i = 1; i < steps.length; i++) {
    const s = steps[i]!;
    const prev = `s${i}`;
    cq.push(
      s.kind === "payment"
        ? `s${i + 1} as (select pr.visitor_id, min(pay.occurred_at) as ts, min(pr.t0) as t0, min(pr.grp) as grp
            from ${prev} pr join payments pay on pay.project_id = $1 and pay.visitor_id = pr.visitor_id
            where pay.usd_gross > 0 and pay.environment = 'production' and pay.occurred_at >= pr.ts and pay.occurred_at <= pr.t0 + ${winQ}::interval
            group by pr.visitor_id)`
        : `s${i + 1} as (select pr.visitor_id, min(e.ts) as ts, min(pr.t0) as t0, min(pr.grp) as grp
            from ${prev} pr join events e on e.project_id = $1 and e.visitor_id = pr.visitor_id
            where ${matchQ(s, "e")} and e.ts >= pr.ts and e.ts <= pr.t0 + ${winQ}::interval
            group by pr.visitor_id)`,
    );
  }
  const timing = steps
    .slice(1)
    .map((_, i) => `select ${i + 2} as step, percentile_cont(0.5) within group (order by extract(epoch from b.ts - a.ts))::float8 as med from s${i + 2} b join s${i + 1} a using (visitor_id)`)
    .join(" union all ");
  const counts = await sql.query(
    `with ${cq.join(", ")} ${steps.map((_, i) => `select ${i + 1} as step, grp, count(*)::int as n from s${i + 1} group by grp`).join(" union all ")}`,
    q.values,
  );
  const med = await sql.query(`with ${cq.join(", ")} ${timing}`, q.values);

  const totals = steps.map((_, i) => counts.filter((r: any) => Number(r.step) === i + 1).reduce((a: number, r: any) => a + num(r.n), 0));
  const medMap = new Map(med.map((r: any) => [Number(r.step), r.med === null ? null : num(r.med)]));
  const result: FunnelResult = {
    steps: steps.map((s, i) => ({
      label: s.label ?? (s.kind === "page" ? `Visited ${s.path}` : s.kind === "event" ? s.name : "Paid"),
      visitors: totals[i]!,
      conversion_from_start: totals[0]! > 0 ? totals[i]! / totals[0]! : 0,
      conversion_from_previous: i === 0 ? 1 : totals[i - 1]! > 0 ? totals[i]! / totals[i - 1]! : 0,
      median_seconds_from_previous: i === 0 ? null : (medMap.get(i + 1) ?? null),
    })),
  };
  if (groupBy) {
    const by: Record<string, number[]> = {};
    for (const r of counts as any[]) {
      by[r.grp] ??= steps.map(() => 0);
      by[r.grp]![Number(r.step) - 1] = num(r.n);
    }
    result.by_group = by;
  }
  return result;
}

// ───────────────────────── journeys ─────────────────────────

export async function payingVisitors(sql: Sql, projectId: string, range: Range, limit = 50) {
  const rows = await sql.query(
    `select pay.visitor_id::text, sum(pay.usd_gross)::float8 as revenue, count(*)::int as payments,
            min(pay.occurred_at) as first_payment, i.first_channel, i.first_source, i.first_landing, i.first_seen, i.platform, i.country
     from payments pay join identities i on i.project_id = pay.project_id and i.visitor_id = pay.visitor_id
     where pay.project_id = $1 and pay.occurred_at >= $2::timestamptz and pay.occurred_at < $3::timestamptz and pay.environment = 'production'
     group by pay.visitor_id, i.first_channel, i.first_source, i.first_landing, i.first_seen, i.platform, i.country
     order by min(pay.occurred_at) desc limit ${Math.min(200, limit)}`,
    [projectId, range.from, range.to],
  );
  return rows.map((r: any) => ({ ...r, revenue: num(r.revenue), first_payment: iso(r.first_payment), first_seen: iso(r.first_seen) }));
}

export async function journey(sql: Sql, projectId: string, visitorId: string, limit = 500) {
  const [identity] = await sql.query<Record<string, any>>(
    `select visitor_id::text, platform, first_seen, last_seen, user_id, first_channel, first_source, first_referrer,
            first_medium, first_campaign, first_landing, last_channel, last_source, last_campaign, country, device, ads_attribution
     from identities where project_id = $1 and visitor_id = $2::bigint`,
    [projectId, visitorId],
  );
  const events = await sql.query(
    `select ts, name, path, session_id::text, is_entry, channel, source, referrer, platform, country, device, browser, os, app_version, duration_ms, props
     from events where project_id = $1 and visitor_id = $2::bigint and name <> '$crawl' order by ts asc limit ${Math.min(5000, limit)}`,
    [projectId, visitorId],
  );
  const payments = await sql.query(
    `select occurred_at as ts, provider, kind, product_id, usd_gross::float8, currency, gross::float8, environment
     from payments where project_id = $1 and visitor_id = $2::bigint order by occurred_at asc`,
    [projectId, visitorId],
  );
  type Item = { ts: string; type: "event" | "payment"; [k: string]: unknown };
  const items: Item[] = [
    ...events.map((e: any) => ({ ...e, ts: iso(e.ts), type: "event" as const })),
    ...payments.map((pm: any) => ({ ...pm, ts: iso(pm.ts), type: "payment" as const })),
  ].sort((a, b) => a.ts.localeCompare(b.ts));
  return {
    identity: identity ? ({ ...identity, first_seen: iso(identity.first_seen), last_seen: iso(identity.last_seen) } as Record<string, any>) : null,
    timeline: items,
  };
}

/** The most common page/screen paths taken by visitors who later paid. */
export async function payingPaths(sql: Sql, projectId: string, range: Range, depth = 5, limit = 20) {
  const rows = await sql.query(
    `with payers as (
       select distinct visitor_id, min(occurred_at) over (partition by visitor_id) as paid_at
       from payments where project_id = $1 and occurred_at >= $2::timestamptz and occurred_at < $3::timestamptz
         and environment = 'production' and usd_gross > 0 and visitor_id is not null),
     steps as (
       select e.visitor_id, e.path, row_number() over (partition by e.visitor_id order by e.ts) as n
       from events e join (select distinct visitor_id, paid_at from payers) p on p.visitor_id = e.visitor_id
       where e.project_id = $1 and e.name in ${PAGE} and e.ts <= p.paid_at and e.ts >= p.paid_at - interval '90 days'),
     paths as (
       select visitor_id, string_agg(path, ' → ' order by n) as route from steps where n <= ${Math.max(2, Math.min(10, depth))} group by visitor_id)
     select route, count(*)::int as visitors from paths group by route order by visitors desc limit ${Math.min(100, limit)}`,
    [projectId, range.from, range.to],
  );
  return rows.map((r: any) => ({ route: r.route, visitors: num(r.visitors) }));
}

// ───────────────────────── retention ─────────────────────────

export async function retention(
  sql: Sql,
  projectId: string,
  range: Range,
  opts: { platform?: string; weeks?: number; by?: "channel" | "source" | null } = {},
) {
  const weeks = Math.max(1, Math.min(26, opts.weeks ?? 8));
  const p = new Params();
  p.add(projectId);
  p.add(range.from);
  p.add(range.to);
  const tz = p.add(range.tz);
  const plat = opts.platform ? ` and i.platform = ${p.add(opts.platform)}` : "";
  const grp = opts.by === "channel" ? "i.first_channel" : opts.by === "source" ? "i.first_source" : "''";
  const rows = await sql.query(
    `with c as (
       select i.visitor_id, ${grp} as grp, date_trunc('week', i.first_seen at time zone ${tz}) as cw
       from identities i where i.project_id = $1 and i.first_seen >= $2::timestamptz and i.first_seen < $3::timestamptz${plat}),
     sizes as (select cw, grp, count(*)::int as n from c group by cw, grp),
     act as (
       select distinct c.cw, c.grp, c.visitor_id,
              floor(extract(epoch from (e.ts at time zone ${tz}) - c.cw) / 604800)::int as wk
       from c join events e on e.project_id = $1 and e.visitor_id = c.visitor_id
       where e.ts >= $2::timestamptz and e.name not in ${NOT_ACTIVITY}),
     rev as (
       select c.cw, c.grp, floor(extract(epoch from (pay.occurred_at at time zone ${tz}) - c.cw) / 604800)::int as wk,
              sum(pay.usd_gross)::float8 as revenue
       from c join payments pay on pay.project_id = $1 and pay.visitor_id = c.visitor_id and pay.environment = 'production'
       group by 1, 2, 3)
     select to_char(s.cw, 'YYYY-MM-DD') as cohort, s.grp, s.n as size, a.wk, count(distinct a.visitor_id)::int as active,
            coalesce((select sum(r.revenue) from rev r where r.cw = s.cw and r.grp = s.grp and r.wk = a.wk), 0)::float8 as revenue
     from sizes s left join act a on a.cw = s.cw and a.grp = s.grp and a.wk between 0 and ${weeks}
     group by s.cw, s.grp, s.n, a.wk order by s.cw, s.grp, a.wk`,
    p.values,
  );
  const map = new Map<string, { cohort: string; group: string; size: number; active: number[]; revenue: number[] }>();
  for (const r of rows as any[]) {
    const key = `${r.cohort}|${r.grp}`;
    let c = map.get(key);
    if (!c) {
      c = { cohort: r.cohort, group: r.grp, size: num(r.size), active: Array(weeks + 1).fill(0), revenue: Array(weeks + 1).fill(0) };
      map.set(key, c);
    }
    if (r.wk !== null && r.wk !== undefined && r.wk >= 0 && r.wk <= weeks) {
      c.active[r.wk] = num(r.active);
      c.revenue[r.wk] = num(r.revenue);
    }
  }
  return [...map.values()];
}

// ───────────────────────── health ─────────────────────────

export async function errorGroups(sql: Sql, projectId: string, range: Range, f: Filters = {}, limit = 50) {
  const p = new Params();
  const w = eventWhere(projectId, range, f, p);
  const rows = await sql.query(
    `select coalesce(props ->> 'fingerprint', props ->> 'message', 'unknown') as fingerprint,
            max(props ->> 'message') as message,
            max(props ->> 'source') as source,
            count(*)::int as occurrences,
            count(distinct visitor_id)::int as visitors,
            min(ts) as first_seen, max(ts) as last_seen,
            mode() within group (order by path) as top_path,
            mode() within group (order by browser) as top_browser,
            mode() within group (order by platform) as platform
     from events where ${w} and name in ('$error', '$crash')
     group by 1 order by occurrences desc limit ${Math.min(200, limit)}`,
    p.values,
  );
  return rows.map((r: any) => ({ ...r, first_seen: iso(r.first_seen), last_seen: iso(r.last_seen) }));
}

/** Web vitals at the 75th percentile, overall and per page/device. */
export async function vitals(sql: Sql, projectId: string, range: Range, groupBy: "none" | "page" | "device" = "none", f: Filters = {}) {
  const p = new Params();
  const w = eventWhere(projectId, range, f, p);
  const g = groupBy === "page" ? "path" : groupBy === "device" ? "device" : "''";
  const rows = await sql.query(
    `select ${g} as value, props ->> 'metric' as metric,
            percentile_cont(0.75) within group (order by (props ->> 'value')::float8)::float8 as p75,
            count(*)::int as samples,
            avg(case when props ->> 'rating' = 'good' then 1.0 else 0.0 end)::float8 as good,
            avg(case when props ->> 'rating' = 'needs-improvement' then 1.0 else 0.0 end)::float8 as needs_improvement,
            avg(case when props ->> 'rating' = 'poor' then 1.0 else 0.0 end)::float8 as poor
     from events where ${w} and name = '$vital' and props ? 'metric' and props ? 'value'
     group by 1, 2 order by samples desc limit 300`,
    p.values,
  );
  return rows.map((r: any) => ({ value: r.value, metric: r.metric, p75: num(r.p75), samples: num(r.samples), good: num(r.good), needs_improvement: num(r.needs_improvement), poor: num(r.poor) }));
}

export async function aiTraffic(sql: Sql, projectId: string, range: Range, f: Filters = {}) {
  const assistants = await breakdown(sql, projectId, range, "source", { ...f, channel: "ai" });
  const p = new Params();
  const w = eventWhere(projectId, range, { property_id: f.property_id }, p);
  const crawlers = await sql.query(
    `select coalesce(props ->> 'bot', 'unknown') as bot, count(*)::int as hits, count(distinct path)::int as pages,
            max(ts) as last_seen
     from events where ${w} and name = '$crawl' group by 1 order by hits desc limit 50`,
    p.values,
  );
  const q = new Params();
  const w2 = eventWhere(projectId, range, { property_id: f.property_id }, q);
  const crawledPages = await sql.query(
    `select path, count(*)::int as hits from events where ${w2} and name = '$crawl' group by 1 order by hits desc limit 30`,
    q.values,
  );
  const total = await overview(sql, projectId, range, f);
  const ai = await overview(sql, projectId, range, { ...f, channel: "ai" });
  return {
    share_of_visitors: total.visitors > 0 ? ai.visitors / total.visitors : 0,
    visitors: ai.visitors,
    revenue: ai.revenue,
    assistants,
    crawlers: crawlers.map((r: any) => ({ bot: r.bot, hits: num(r.hits), pages: num(r.pages), last_seen: iso(r.last_seen) })),
    crawled_pages: crawledPages.map((r: any) => ({ path: r.path, hits: num(r.hits) })),
  };
}

export async function uptimeSummary(sql: Sql, projectId: string, range: Range) {
  const monitors = await sql.query(
    `select m.id, m.name, m.url, m.paused,
            coalesce(sum(u.checks), 0)::int as checks, coalesce(sum(u.failures), 0)::int as failures,
            case when sum(u.checks) > 0 then (sum(u.avg_ms * u.checks) / sum(u.checks))::int else null end as avg_ms
     from monitors m left join uptime_hourly u on u.monitor_id = m.id and u.hour >= $2::timestamptz and u.hour < $3::timestamptz
     where m.project_id = $1 group by m.id order by m.created_at`,
    [projectId, range.from, range.to],
  );
  const incidents = await sql.query(
    `select i.id, i.monitor_id, i.started_at, i.resolved_at, i.cause
     from incidents i join monitors m on m.id = i.monitor_id
     where m.project_id = $1 and (i.resolved_at is null or i.resolved_at >= $2::timestamptz) and i.started_at < $3::timestamptz
     order by i.started_at desc limit 100`,
    [projectId, range.from, range.to],
  );
  const hourly = await sql.query(
    `select u.monitor_id, u.hour, u.checks, u.failures, u.avg_ms
     from uptime_hourly u join monitors m on m.id = u.monitor_id
     where m.project_id = $1 and u.hour >= $2::timestamptz and u.hour < $3::timestamptz order by u.hour`,
    [projectId, range.from, range.to],
  );
  return {
    monitors: monitors.map((m: any) => ({
      ...m,
      checks: num(m.checks),
      failures: num(m.failures),
      uptime: num(m.checks) > 0 ? 1 - num(m.failures) / num(m.checks) : null,
    })),
    incidents: incidents.map((i: any) => ({ ...i, started_at: iso(i.started_at), resolved_at: i.resolved_at ? iso(i.resolved_at) : null })),
    hourly: hourly.map((h: any) => ({ ...h, hour: iso(h.hour) })),
  };
}

export async function storeReport(sql: Sql, projectId: string, range: Range, propertyId?: string) {
  const p = new Params();
  p.add(projectId);
  const fromDay = p.add(range.from.slice(0, 10));
  const toDay = p.add(range.to.slice(0, 10));
  const prop = propertyId ? ` and property_id = ${p.add(propertyId)}` : "";
  const campaigns = await sql.query(
    `select campaign, source_type, sum(downloads)::int as downloads, sum(redownloads)::int as redownloads
     from store_daily where project_id = $1 and metric_set = 'downloads' and day >= ${fromDay}::date and day < ${toDay}::date${prop}
     group by 1, 2 order by downloads desc`,
    p.values,
  );
  const daily = await sql.query(
    `select to_char(day, 'YYYY-MM-DD') as day,
            sum(downloads) filter (where metric_set = 'sales')::int as downloads,
            sum(proceeds_usd) filter (where metric_set = 'sales')::float8 as proceeds
     from store_daily where project_id = $1 and day >= ${fromDay}::date and day < ${toDay}::date${prop}
     group by 1 order by 1`,
    p.values,
  );
  const territories = await sql.query(
    `select territory, sum(downloads)::int as downloads, sum(proceeds_usd)::float8 as proceeds
     from store_daily where project_id = $1 and metric_set = 'sales' and day >= ${fromDay}::date and day < ${toDay}::date${prop}
     group by 1 order by downloads desc limit 50`,
    p.values,
  );
  // Web pages that link to the App Store with ct=web-<page>: line up clicks with downloads
  const clicks = await sql.query(
    `select props ->> 'ct' as campaign, count(*)::int as clicks, count(distinct visitor_id)::int as visitors
     from events where project_id = $1 and name = '$outbound' and props ? 'ct' and ts >= $2::timestamptz and ts < $3::timestamptz
     group by 1`,
    [projectId, range.from, range.to],
  );
  const clickMap = new Map(clicks.map((c: any) => [c.campaign, c]));
  return {
    campaigns: campaigns.map((c: any) => ({
      campaign: c.campaign,
      source_type: c.source_type,
      downloads: num(c.downloads),
      redownloads: num(c.redownloads),
      web_clicks: num((clickMap.get(c.campaign) as any)?.clicks),
    })),
    web_clicks: clicks.map((c: any) => ({ campaign: c.campaign, clicks: num(c.clicks), visitors: num(c.visitors) })),
    daily: daily.map((d: any) => ({ day: d.day, downloads: num(d.downloads), proceeds: num(d.proceeds) })),
    territories: territories.map((t: any) => ({ territory: t.territory, downloads: num(t.downloads), proceeds: num(t.proceeds) })),
  };
}

// ───────────────────────── portfolio and usage ─────────────────────────

export async function portfolio(sql: Sql, workspaceId: string, now = new Date()) {
  const to = now.toISOString();
  const from = new Date(now.getTime() - 30 * 86400_000).toISOString();
  const prevFrom = new Date(now.getTime() - 60 * 86400_000).toISOString();
  const projects = await sql.query<{ id: string; name: string; timezone: string; currency: string }>(
    `select id, name, timezone, currency from projects where workspace_id = $1 order by created_at`,
    [workspaceId],
  );
  const out = [];
  for (const pr of projects) {
    const [t] = await sql.query(
      `select count(distinct visitor_id) filter (where ts >= $2::timestamptz)::int as visitors,
              count(distinct visitor_id) filter (where ts < $2::timestamptz)::int as prev_visitors
       from events where project_id = $1 and ts >= $3::timestamptz and ts < $4::timestamptz and name not in ${NOT_ACTIVITY}`,
      [pr.id, from, prevFrom, to],
    );
    const [m] = await sql.query(
      `select coalesce(sum(usd_gross) filter (where occurred_at >= $2::timestamptz and usd_gross > 0), 0)::float8 as revenue,
              coalesce(sum(usd_gross) filter (where occurred_at < $2::timestamptz and usd_gross > 0), 0)::float8 as prev_revenue,
              coalesce(sum(usd_gross) filter (where occurred_at >= date_trunc('day', $4::timestamptz at time zone $5) at time zone $5 and usd_gross > 0), 0)::float8 as today
       from payments where project_id = $1 and occurred_at >= $3::timestamptz and occurred_at < $4::timestamptz and environment = 'production'`,
      [pr.id, from, prevFrom, to, pr.timezone],
    );
    const [s] = await sql.query(
      `select coalesce(sum(mrr_usd) filter (where status in ('active', 'past_due')), 0)::float8 as mrr
       from subscriptions where project_id = $1 and environment = 'production'`,
      [pr.id],
    );
    const spark = await sql.query(
      `select to_char(d, 'YYYY-MM-DD') as day,
              (select count(distinct visitor_id) from events e where e.project_id = $1 and e.name not in ${NOT_ACTIVITY}
                 and e.ts >= d at time zone $2 and e.ts < (d + interval '1 day') at time zone $2)::int as visitors,
              (select coalesce(sum(usd_gross), 0) from payments pay where pay.project_id = $1 and pay.environment = 'production'
                 and pay.occurred_at >= d at time zone $2 and pay.occurred_at < (d + interval '1 day') at time zone $2)::float8 as revenue
       from generate_series(date_trunc('day', $3::timestamptz at time zone $2), date_trunc('day', $4::timestamptz at time zone $2), interval '1 day') d`,
      [pr.id, pr.timezone, from, to],
    );
    const incidents = await sql.query(
      `select count(*)::int as open from incidents i join monitors m on m.id = i.monitor_id where m.project_id = $1 and i.resolved_at is null`,
      [pr.id],
    );
    const errors = await sql.query(
      `select count(*)::int as n from events where project_id = $1 and name in ('$error', '$crash') and ts >= $2::timestamptz`,
      [pr.id, new Date(now.getTime() - 86400_000).toISOString()],
    );
    out.push({
      project: pr,
      visitors: num(t?.visitors),
      prev_visitors: num(t?.prev_visitors),
      revenue: num(m?.revenue),
      prev_revenue: num(m?.prev_revenue),
      revenue_today: num(m?.today),
      mrr: num(s?.mrr),
      open_incidents: num(incidents[0]?.open),
      errors_24h: num(errors[0]?.n),
      spark: spark.map((d: any) => ({ day: d.day, visitors: num(d.visitors), revenue: num(d.revenue) })),
    });
  }
  return out;
}

export async function storageUsage(sql: Sql) {
  const [db] = await sql.query(`select pg_database_size(current_database())::float8 as bytes`);
  const tables = await sql.query(
    `select relname as table, pg_total_relation_size(c.oid)::float8 as bytes
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p') order by bytes desc limit 20`,
  );
  return { bytes: num(db?.bytes), tables: tables.map((t: any) => ({ table: t.table, bytes: num(t.bytes) })) };
}

export function iso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return new Date(v.includes("T") || v.includes("+") ? v : v + "Z").toISOString();
  return String(v);
}
