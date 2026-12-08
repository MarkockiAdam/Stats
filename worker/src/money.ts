// Shared by webhooks, backfills and nightly reconciles: turns connector output into rows.

import { decryptJson } from "@stats/core";
import {
  WebhookAuthError,
  fetchEcbRates,
  parseRevenueCat,
  parseStripe,
  stripeFees,
  verifyRevenueCat,
  verifyStripe,
  type RevenueCatSecrets,
  type StripeSecrets,
  type WebhookResult,
} from "@stats/connectors";
import { bindCustomer, recordPayment, saveFxRates, upsertSubscription, usdPerUnit, type Sql } from "@stats/db";
import type { Env } from "./env.js";
import { roomFor } from "./env.js";

export interface ConnectionRow {
  id: string;
  project_id: string;
  provider: string;
  name: string;
  secrets: string;
  settings: any;
  status: string;
}

export async function loadConnection(sql: Sql, id: string): Promise<ConnectionRow | null> {
  const [row] = await sql.query<ConnectionRow>(`select id, project_id, provider, name, secrets, settings, status from connections where id = $1`, [id]);
  return row ?? null;
}

export function connectionSecrets<T>(env: Env, c: ConnectionRow): Promise<T> {
  return decryptJson<T>(env.ENCRYPTION_KEY, c.secrets);
}

/** Makes sure there is an exchange rate for `currency` around `day`; fetches ECB rates if not. */
export async function ensureFx(sql: Sql, currency: string, day: string): Promise<void> {
  if (currency.toUpperCase() === "USD") return;
  if ((await usdPerUnit(sql, currency, day)) !== null) {
    const [near] = await sql.query(`select 1 from fx_rates where currency = $1 and day between ($2::date - 5) and $2::date limit 1`, [currency.toUpperCase(), day]);
    if (near) return;
  }
  try {
    const [any] = await sql.query(`select count(*)::int as n from fx_rates`);
    const rates = await fetchEcbRates(Number(any?.n ?? 0) === 0 || day < new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10));
    for (const [d, perUsd] of Object.entries(rates)) await saveFxRates(sql, d, perUsd);
  } catch (e) {
    console.error("exchange rates unavailable", e);
  }
}

/** Writes a connector's result: customer links, subscriptions, payments. Notifies the room of new money. */
export async function applyResult(
  sql: Sql,
  env: Env,
  conn: ConnectionRow,
  result: WebhookResult,
  opts: { notify?: boolean; stripeApiKey?: string } = {},
): Promise<{ inserted: number }> {
  for (const b of result.bindings) {
    await bindCustomer(sql, conn.project_id, conn.provider, b.customerId, { visitorId: b.visitorId, userId: b.userId, emailHash: b.emailHash });
  }
  for (const s of result.subscriptions) {
    let mrr = s.mrr_usd;
    if (s.currency && s.currency !== "USD" && s.mrr_local > 0 && conn.provider !== "revenuecat") {
      const day = new Date().toISOString().slice(0, 10);
      await ensureFx(sql, s.currency, day);
      const rate = await usdPerUnit(sql, s.currency, day);
      mrr = rate === null ? s.mrr_local : Math.round(s.mrr_local * rate * 10000) / 10000;
    }
    const { mrr_local: _, ...state } = s;
    await upsertSubscription(sql, conn.project_id, { ...state, mrr_usd: mrr });
  }
  let inserted = 0;
  for (const p of result.payments) {
    const day = new Date(p.occurred_at).toISOString().slice(0, 10);
    if (p.usd_gross === null) await ensureFx(sql, p.currency, day);
    // Stripe fees: one API call per new payment, only when a read key was given.
    if (opts.stripeApiKey && p.provider === "stripe" && p.kind !== "refund" && p.kind !== "chargeback" && p.original_txn_id?.startsWith("pi:")) {
      try {
        const f = await stripeFees(opts.stripeApiKey, p.original_txn_id.slice(3));
        if (f) {
          if (f.currency === p.currency) {
            p.fees = f.fee;
            p.net = f.net;
          }
          await ensureFx(sql, f.currency, day);
          const rate = await usdPerUnit(sql, f.currency, day);
          if (rate !== null) p.usd_net = Math.round(f.net * rate * 10000) / 10000;
        }
      } catch (e) {
        console.error("stripe fees", e);
      }
    }
    const r = await recordPayment(sql, conn.project_id, conn.id, p);
    if (r.inserted) {
      inserted++;
      if (opts.notify && p.environment === "production" && p.kind !== "trial_start") {
        const [src] = r.visitorId
          ? await sql.query<{ first_source: string }>(`select first_source from identities where project_id = $1 and visitor_id = $2::bigint`, [conn.project_id, r.visitorId])
          : [];
        try {
          await roomFor(env, conn.project_id).notifyPayment({
            usd: r.usdGross,
            kind: p.kind,
            product: p.product_id,
            source: src?.first_source ?? (r.visitorId ? "not yet known" : "unattributed"),
            country: p.country,
            platform: p.platform,
            provider: p.provider,
          });
        } catch (e) {
          console.error("room notify failed", e);
        }
      }
    }
  }
  return { inserted };
}

/** Handles POST /hooks/:provider/:connectionId. */
export async function handleWebhook(sql: Sql, env: Env, provider: string, connectionId: string, request: Request): Promise<Response> {
  const conn = await loadConnection(sql, connectionId);
  if (!conn || conn.provider !== provider) return json({ error: "unknown connection" }, 404);
  const raw = await request.text();
  if (raw.length > 1_000_000) return json({ error: "too large" }, 413);

  let result: WebhookResult;
  let stripeKey: string | undefined;
  try {
    if (provider === "stripe") {
      const secrets = await connectionSecrets<StripeSecrets>(env, conn);
      await verifyStripe(raw, request.headers.get("stripe-signature"), secrets.webhook_secret);
      stripeKey = secrets.api_key;
      result = await parseStripe(JSON.parse(raw));
    } else if (provider === "revenuecat") {
      const secrets = await connectionSecrets<RevenueCatSecrets>(env, conn);
      verifyRevenueCat(request.headers.get("authorization"), secrets);
      result = parseRevenueCat(JSON.parse(raw));
    } else {
      return json({ error: `webhooks are not used for ${provider}` }, 400);
    }
  } catch (e) {
    if (e instanceof WebhookAuthError) return json({ error: e.message }, 401);
    return json({ error: "could not read webhook" }, 400);
  }

  // Log first (raw body kept 90 days), so nothing is lost if processing fails.
  const [log] = await sql.query<{ id: string; status: string }>(
    `insert into webhook_log (connection_id, event_type, event_id, body) values ($1, $2, $3, $4::jsonb)
     on conflict (connection_id, event_id) where event_id is not null do update set received_at = now()
     returning id::text, status`,
    [conn.id, result.eventType, result.eventId, raw],
  );
  if (log?.status === "processed" || log?.status === "ignored") return json({ ok: true, duplicate: true });

  try {
    if (result.test) {
      await sql.query(`update webhook_log set status = 'processed' where id = $1::bigint`, [log!.id]);
      await sql.query(`update connections set status = 'active', last_error = null, last_sync_at = now() where id = $1`, [conn.id]);
      return json({ ok: true, test: true });
    }
    const { inserted } = await applyResult(sql, env, conn, result, { notify: true, stripeApiKey: stripeKey });
    await sql.query(`update webhook_log set status = $2, error = $3 where id = $1::bigint`, [log!.id, result.ignored ? "ignored" : "processed", result.ignored ?? null]);
    await sql.query(`update connections set status = 'active', last_error = null, last_sync_at = now() where id = $1`, [conn.id]);
    return json({ ok: true, payments: result.payments.length, inserted });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await sql.query(`update webhook_log set status = 'failed', error = $2 where id = $1::bigint`, [log!.id, msg]).catch(() => {});
    await sql.query(`update connections set status = 'error', last_error = $2 where id = $1`, [conn.id, msg]).catch(() => {});
    console.error("webhook failed", e);
    // 500 makes the provider retry later
    return json({ error: "processing failed, will retry" }, 500);
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}
