import { appVisitorId, type NormalizedPayment, type SubscriptionState } from "@stats/core";
import type { Sql } from "./sql.js";

/** Remembers which visitor or user a provider's customer belongs to. First binding wins. */
export async function bindCustomer(
  sql: Sql,
  projectId: string,
  provider: string,
  customerId: string,
  link: { visitorId?: string | null; userId?: string | null; emailHash?: string | null },
): Promise<void> {
  if (!link.visitorId && !link.userId) return;
  await sql.query(
    `insert into customers (project_id, provider, provider_customer_id, visitor_id, user_id, email_hash)
     values ($1, $2, $3, $4::bigint, $5, $6)
     on conflict (project_id, provider, provider_customer_id) do update set
       visitor_id = coalesce(customers.visitor_id, excluded.visitor_id),
       user_id = coalesce(customers.user_id, excluded.user_id),
       email_hash = coalesce(customers.email_hash, excluded.email_hash)`,
    [projectId, provider, customerId, link.visitorId ?? null, link.userId ?? null, link.emailHash ?? null],
  );
  // Payments can arrive before the event that links the customer (e.g. Stripe sends invoice.paid
  // before checkout.session.completed): attribute them now.
  if (link.visitorId) {
    await sql.query(
      `update payments set visitor_id = $4::bigint
       where project_id = $1 and provider = $2 and provider_customer_id = $3 and visitor_id is null`,
      [projectId, provider, customerId, link.visitorId],
    );
    await sql.query(
      `update subscriptions set visitor_id = $4::bigint
       where project_id = $1 and provider = $2 and provider_customer_id = $3 and visitor_id is null`,
      [projectId, provider, customerId, link.visitorId],
    );
  }
}

/** USD value of 1 unit of `currency` on `day`, from the most recent stored rate on or before it. */
export async function usdPerUnit(sql: Sql, currency: string, day: string): Promise<number | null> {
  const c = currency.toUpperCase();
  if (c === "USD") return 1;
  const rows = await sql.query<{ per_usd: string }>(
    `select per_usd::text from fx_rates where currency = $1 and day <= $2::date order by day desc limit 1`,
    [c, day],
  );
  if (rows[0]) return 1 / Number(rows[0].per_usd);
  // fall back to the earliest known rate after the day (history imported later than the payment)
  const later = await sql.query<{ per_usd: string }>(
    `select per_usd::text from fx_rates where currency = $1 order by day asc limit 1`,
    [c],
  );
  return later[0] ? 1 / Number(later[0].per_usd) : null;
}

export async function saveFxRates(sql: Sql, day: string, perUsd: Record<string, number>): Promise<void> {
  const cur = Object.keys(perUsd);
  if (cur.length === 0) return;
  await sql.query(
    `insert into fx_rates (day, currency, per_usd)
     select $1::date, c, r from unnest($2::text[], $3::numeric[]) as t(c, r)
     on conflict (day, currency) do update set per_usd = excluded.per_usd`,
    [day, cur, cur.map((c) => perUsd[c])],
  );
}

export interface RecordResult {
  id: string;
  inserted: boolean;
  visitorId: string | null;
  usdGross: number;
}

/**
 * Stores one payment, idempotently (the same provider transaction never counts twice),
 * and resolves who paid so it can be attributed:
 * visitor hint → install id → known customer → original payment (for refunds).
 */
export async function recordPayment(
  sql: Sql,
  projectId: string,
  connectionId: string | null,
  p: NormalizedPayment,
): Promise<RecordResult> {
  let visitorId = p.visitor_id;
  let userId = p.user_id;
  if (!visitorId && p.install_id) visitorId = await appVisitorId(projectId, p.install_id);

  if (p.provider_customer_id) {
    if (visitorId || userId) {
      await bindCustomer(sql, projectId, p.provider, p.provider_customer_id, { visitorId, userId });
    }
    if (!visitorId || !userId) {
      const c = await sql.query<{ visitor_id: string | null; user_id: string | null }>(
        `select visitor_id::text, user_id from customers where project_id = $1 and provider = $2 and provider_customer_id = $3`,
        [projectId, p.provider, p.provider_customer_id],
      );
      visitorId ??= c[0]?.visitor_id ?? null;
      userId ??= c[0]?.user_id ?? null;
    }
  }
  if (!visitorId && p.original_txn_id) {
    const o = await sql.query<{ visitor_id: string | null; user_id: string | null }>(
      `select visitor_id::text, user_id from payments
       where project_id = $1 and provider = $2 and (provider_txn_id = $3 or original_txn_id = $3) and visitor_id is not null
       order by occurred_at asc limit 1`,
      [projectId, p.provider, p.original_txn_id],
    );
    visitorId = o[0]?.visitor_id ?? null;
    userId ??= o[0]?.user_id ?? null;
  }
  // a known user: use the first visitor that user was seen as
  if (!visitorId && userId) {
    const i = await sql.query<{ visitor_id: string }>(
      `select visitor_id::text from identities where project_id = $1 and user_id = $2 order by first_seen asc limit 1`,
      [projectId, userId],
    );
    visitorId = i[0]?.visitor_id ?? null;
  }

  const day = new Date(p.occurred_at).toISOString().slice(0, 10);
  let fx: number | null = 1;
  let usdGross = p.usd_gross;
  let usdNet = p.usd_net;
  if (usdGross === null) {
    fx = await usdPerUnit(sql, p.currency, day);
    usdGross = fx === null ? p.gross : round4(p.gross * fx);
    if (usdNet === null && p.net !== null) usdNet = fx === null ? p.net : round4(p.net * fx);
  } else if (p.gross !== 0) {
    fx = round8(usdGross / p.gross);
  }

  const rows = await sql.query<{ id: string; inserted: boolean }>(
    `insert into payments (project_id, connection_id, provider, provider_txn_id, original_txn_id, provider_customer_id,
       kind, product_id, plan_interval, gross, fees, net, currency, usd_gross, usd_net, fx_rate, country, platform,
       store, environment, occurred_at, visitor_id, user_id, raw_type)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::bigint,$23,$24)
     on conflict (project_id, provider, provider_txn_id) do update set
       fees = coalesce(excluded.fees, payments.fees),
       net = coalesce(excluded.net, payments.net),
       usd_net = coalesce(excluded.usd_net, payments.usd_net),
       -- Stripe refunds arrive as a running total per charge: the latest total wins.
       gross = case when payments.kind = 'refund' then excluded.gross else payments.gross end,
       usd_gross = case when payments.kind = 'refund' or payments.fx_rate is null then excluded.usd_gross else payments.usd_gross end,
       fx_rate = coalesce(payments.fx_rate, excluded.fx_rate),
       visitor_id = coalesce(payments.visitor_id, excluded.visitor_id),
       user_id = coalesce(payments.user_id, excluded.user_id),
       provider_customer_id = coalesce(payments.provider_customer_id, excluded.provider_customer_id),
       country = coalesce(payments.country, excluded.country)
     returning id::text, (xmax = 0) as inserted`,
    [
      projectId,
      connectionId,
      p.provider,
      p.provider_txn_id,
      p.original_txn_id,
      p.provider_customer_id,
      p.kind,
      p.product_id,
      p.plan_interval,
      p.gross,
      p.fees,
      p.net,
      p.currency.toUpperCase(),
      usdGross,
      usdNet,
      fx,
      p.country,
      p.platform,
      p.store,
      p.environment,
      new Date(p.occurred_at).toISOString(),
      visitorId,
      userId,
      p.raw_type,
    ],
  );
  return { id: rows[0]!.id, inserted: !!rows[0]!.inserted, visitorId, usdGross: usdGross };
}

export async function upsertSubscription(sql: Sql, projectId: string, s: SubscriptionState): Promise<void> {
  let visitorId = s.visitor_id;
  if (!visitorId && s.provider_customer_id) {
    const c = await sql.query<{ visitor_id: string | null }>(
      `select visitor_id::text from customers where project_id = $1 and provider = $2 and provider_customer_id = $3`,
      [projectId, s.provider, s.provider_customer_id],
    );
    visitorId = c[0]?.visitor_id ?? null;
  }
  const ts = (n: number | null) => (n === null ? null : new Date(n).toISOString());
  await sql.query(
    `insert into subscriptions (project_id, provider, provider_subscription_id, provider_customer_id, product_id, status,
       mrr_usd, currency, amount, interval, started_at, current_period_end, canceled_at, will_renew, environment,
       visitor_id, user_id, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::bigint,$17, now())
     on conflict (project_id, provider, provider_subscription_id) do update set
       provider_customer_id = coalesce(excluded.provider_customer_id, subscriptions.provider_customer_id),
       product_id = coalesce(excluded.product_id, subscriptions.product_id),
       status = excluded.status,
       mrr_usd = excluded.mrr_usd,
       currency = coalesce(excluded.currency, subscriptions.currency),
       amount = coalesce(excluded.amount, subscriptions.amount),
       interval = coalesce(excluded.interval, subscriptions.interval),
       started_at = coalesce(subscriptions.started_at, excluded.started_at),
       current_period_end = coalesce(excluded.current_period_end, subscriptions.current_period_end),
       canceled_at = excluded.canceled_at,
       will_renew = excluded.will_renew,
       visitor_id = coalesce(subscriptions.visitor_id, excluded.visitor_id),
       user_id = coalesce(subscriptions.user_id, excluded.user_id),
       updated_at = now()`,
    [
      projectId,
      s.provider,
      s.provider_subscription_id,
      s.provider_customer_id,
      s.product_id,
      s.status,
      s.mrr_usd,
      s.currency,
      s.amount,
      s.interval,
      ts(s.started_at),
      ts(s.current_period_end),
      ts(s.canceled_at),
      s.will_renew,
      s.environment,
      visitorId,
      s.user_id,
    ],
  );
}

/** Monthly-normalized amount, for MRR. */
export function monthly(amount: number, interval: string | null, count = 1): number {
  const n = Math.max(1, count);
  switch (interval) {
    case "day":
      return (amount * 30) / n;
    case "week":
      return (amount * 52) / 12 / n;
    case "month":
      return amount / n;
    case "year":
      return amount / 12 / n;
    default:
      return 0;
  }
}

function round4(n: number) {
  return Math.round(n * 10000) / 10000;
}
function round8(n: number) {
  return Math.round(n * 1e8) / 1e8;
}
