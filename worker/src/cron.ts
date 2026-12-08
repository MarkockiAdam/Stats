// Scheduled work. Every minute: uptime checks (no database). Once a night: housekeeping.

import { addDays } from "@stats/core";
import { saveFxRates, storageUsage, type Sql } from "@stats/db";
import { fetchEcbRates } from "@stats/connectors";
import type { Env } from "./env.js";
import { roomFor, scheduler } from "./env.js";
import { withDb } from "./db.js";
import { money } from "./alerts.js";
import { syncAppStore } from "./sync.js";
import type { ConnectionRow } from "./money.js";

/**
 * Keeps count of outgoing calls. The free plan allows 50 subrequests per invocation; the
 * database connection and each Durable Object call count, so stop well before that.
 */
class Budget {
  used = 1; // the database connection
  constructor(private max = 45) {}
  take(n = 1): boolean {
    if (this.used + n > this.max) return false;
    this.used += n;
    return true;
  }
}

export async function scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
  if (controller.cron === "* * * * *") {
    ctx.waitUntil(scheduler(env).tick().then(() => undefined));
    return;
  }
  ctx.waitUntil(nightly(env));
}

export async function nightly(env: Env, now = new Date()): Promise<Record<string, unknown>> {
  const report: Record<string, unknown> = {};
  const budget = new Budget();
  await withDb(env, async (sql) => {
    await step(report, "partitions", () => partitions(sql, now));
    await step(report, "prune", () => prune(sql, now));
    if (budget.take()) await step(report, "fx", () => fx(sql));
    await step(report, "appstore", () => appStore(sql, env, budget));
    await step(report, "digest", () => digests(sql, env, budget, now));
    await step(report, "usage", () => usageWarnings(sql, env, budget, now));
  });
  report.subrequests = budget.used;
  console.log("nightly", JSON.stringify(report));
  return report;
}

async function step(report: Record<string, unknown>, name: string, fn: () => Promise<unknown>) {
  try {
    report[name] = await fn();
  } catch (e) {
    console.error(`nightly ${name} failed`, e);
    report[name] = { error: e instanceof Error ? e.message : String(e) };
  }
}

/** Creates this month's and next month's event partitions ahead of time. */
async function partitions(sql: Sql, now: Date) {
  const today = now.toISOString().slice(0, 10);
  const next = addDays(today.slice(0, 8) + "01", 32);
  const out = [];
  for (const d of [today, next]) {
    const [r] = await sql.query<{ name: string }>(`select ensure_events_partition($1::date) as name`, [d]);
    out.push(r?.name);
  }
  return out;
}

/**
 * Keeps 13 months of raw events (old monthly partitions are dropped whole, which is instant
 * and frees the space), 90 days of webhook bodies and alert history, and 2 years of uptime.
 * Payments, subscriptions and identities are kept forever: they are small and they are the point.
 */
async function prune(sql: Sql, now: Date) {
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 13, 1));
  const parts = await sql.query<{ name: string }>(
    `select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid join pg_class p on p.oid = i.inhparent
     where p.relname = 'events' and c.relname ~ '^events_\\d{4}_\\d{2}$'`,
  );
  const dropped: string[] = [];
  for (const { name } of parts) {
    const [, y, m] = name.match(/^events_(\d{4})_(\d{2})$/) ?? [];
    if (!y || !m) continue;
    if (Date.UTC(Number(y), Number(m) - 1, 1) < cutoff.getTime()) {
      await sql.query(`drop table if exists "${name}"`);
      dropped.push(name);
    }
  }
  await sql.query(`delete from events_default where ts < $1`, [cutoff.toISOString()]);
  const [w] = await sql.query(`with d as (delete from webhook_log where received_at < now() - interval '90 days' returning 1) select count(*)::int as n from d`);
  await sql.query(`delete from alert_log where sent_at < now() - interval '90 days'`);
  await sql.query(`delete from uptime_hourly where hour < now() - interval '2 years'`);
  await sql.query(`delete from incidents where resolved_at < now() - interval '2 years'`);
  return { dropped, webhook_log: Number(w?.n ?? 0) };
}

async function fx(sql: Sql) {
  const rates = await fetchEcbRates(false);
  let days = 0;
  for (const [day, perUsd] of Object.entries(rates)) {
    await saveFxRates(sql, day, perUsd);
    days++;
  }
  return { days };
}

async function appStore(sql: Sql, env: Env, budget: Budget) {
  const conns = await sql.query<ConnectionRow>(
    `select id, project_id, provider, name, secrets, settings, status from connections where provider = 'appstore' and status <> 'paused' order by last_sync_at nulls first`,
  );
  const out: Record<string, unknown> = {};
  for (const c of conns) {
    // a sync of 3 days with one app costs about 12 calls
    if (!budget.take(14)) {
      out[c.id] = "deferred to tomorrow";
      continue;
    }
    try {
      out[c.id] = await syncAppStore(sql, env, c, 3);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await sql.query(`update connections set status = 'error', last_error = $2 where id = $1`, [c.id, msg.slice(0, 500)]);
      out[c.id] = { error: msg };
    }
  }
  return out;
}

/** Yesterday in a few lines, for projects with a daily_digest rule. */
async function digests(sql: Sql, env: Env, budget: Budget, now: Date) {
  const projects = await sql.query<{ id: string; name: string }>(
    `select distinct p.id, p.name from projects p join alert_rules r on r.project_id = p.id where r.kind = 'daily_digest' and r.enabled`,
  );
  let sent = 0;
  const since = new Date(now.getTime() - 86400_000).toISOString();
  const before = new Date(now.getTime() - 2 * 86400_000).toISOString();
  for (const p of projects) {
    if (!budget.take()) break;
    const [t] = await sql.query(
      `select count(distinct visitor_id) filter (where ts >= $2)::int as visitors,
              count(distinct visitor_id) filter (where ts < $2)::int as prev
       from events where project_id = $1 and ts >= $3 and name not in ('$leave', '$vitals', '$error', '$crash')`,
      [p.id, since, before],
    );
    const [m] = await sql.query(
      `select coalesce(sum(usd_gross) filter (where occurred_at >= $2), 0)::float8 as revenue,
              coalesce(sum(usd_gross) filter (where occurred_at < $2), 0)::float8 as prev,
              count(*) filter (where occurred_at >= $2 and usd_gross > 0)::int as payments
       from payments where project_id = $1 and occurred_at >= $3 and environment = 'production'`,
      [p.id, since, before],
    );
    const [top] = await sql.query(
      `select coalesce(i.first_source, 'unattributed') as source, sum(pay.usd_gross)::float8 as usd
       from payments pay left join identities i on i.project_id = pay.project_id and i.visitor_id = pay.visitor_id
       where pay.project_id = $1 and pay.occurred_at >= $2 and pay.environment = 'production' and pay.usd_gross > 0
       group by 1 order by 2 desc limit 1`,
      [p.id, since],
    );
    const [err] = await sql.query(`select count(*)::int as n from events where project_id = $1 and ts >= $2 and name in ('$error', '$crash')`, [p.id, since]);
    const pct = (a: number, b: number) => (b > 0 ? ` (${a >= b ? "+" : ""}${Math.round(((a - b) / b) * 100)}%)` : "");
    const visitors = Number(t?.visitors ?? 0);
    const revenue = Number(m?.revenue ?? 0);
    const lines = [
      `📊 ${p.name}, last 24 hours`,
      `Visitors: ${visitors}${pct(visitors, Number(t?.prev ?? 0))}`,
      `Revenue: ${money(revenue)}${pct(revenue, Number(m?.prev ?? 0))} from ${Number(m?.payments ?? 0)} payments`,
    ];
    if (top) lines.push(`Top paying source: ${top.source} (${money(Number(top.usd))})`);
    if (Number(err?.n ?? 0) > 0) lines.push(`Errors: ${err!.n}`);
    try {
      await roomFor(env, p.id).sendDigest(lines.join("\n"));
      sent++;
    } catch (e) {
      console.error("digest", p.id, e);
    }
  }
  return { sent };
}

/** Warns before a free-tier limit bites: database size and daily request volume. */
async function usageWarnings(sql: Sql, env: Env, budget: Budget, now: Date) {
  const storage = await storageUsage(sql);
  const yesterday = addDays(now.toISOString().slice(0, 10), -1);
  const [u] = await sql.query(`select coalesce(sum(requests), 0)::int as requests, coalesce(sum(events), 0)::int as events from usage_daily where day = $1`, [yesterday]);
  const warnings: string[] = [];
  const dbPct = storage.bytes / 1024 ** 3;
  if (dbPct > 0.8) warnings.push(`Database is ${Math.round(dbPct * 100)}% of Neon's free 1 GB.`);
  const reqPct = Number(u?.requests ?? 0) / 100_000;
  if (reqPct > 0.7) warnings.push(`Yesterday used ${Math.round(reqPct * 100)}% of Cloudflare's 100,000 free requests a day.`);
  if (warnings.length === 0) return { warnings };
  const projects = await sql.query<{ id: string }>(`select distinct project_id as id from alert_rules where kind = 'usage' and enabled`);
  for (const p of projects) {
    if (!budget.take()) break;
    await roomFor(env, p.id).sendUsageWarning(`⚠️ Stats free-tier usage\n${warnings.join("\n")}`).catch((e) => console.error("usage warning", e));
  }
  return { warnings };
}
