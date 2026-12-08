import { hmacSha256Hex, parseVisitorToken, safeEqual, type NormalizedPayment, type SubscriptionState } from "@stats/core";
import { empty, WebhookAuthError, type WebhookResult } from "./types.js";
import { emailHash, fromMinor, monthlyAmount } from "./util.js";

/**
 * Stripe (https://docs.stripe.com/webhooks). Sources of truth, chosen so nothing counts twice:
 *  - invoice.paid                 → every subscription and invoiced payment   (txn "inv:<invoice id>")
 *  - checkout.session.completed   → one-off Checkout / Payment Link payments  (txn "pi:<payment intent>")
 *                                   and the visitor ↔ customer link for everything later
 *  - charge.refunded              → refunds, cumulative per charge             (txn "refund:<charge id>")
 *  - charge.dispute.created       → chargebacks                                (txn "dp:<dispute id>")
 *  - customer.subscription.*      → subscription state, for MRR and churn
 *
 * The visitor id reaches Stripe as client_reference_id ("stv_…", set by the Stats script on
 * Payment Links) or as metadata.stats_visitor on a Checkout Session you create.
 *
 * Secrets: { api_key: "rk_…" (restricted, read-only), webhook_secret: "whsec_…" }
 */
export interface StripeSecrets {
  api_key?: string;
  webhook_secret: string;
}

const TOLERANCE_S = 300;

export async function verifyStripe(rawBody: string, header: string | null, secret: string, nowS = Math.floor(Date.now() / 1000)): Promise<void> {
  if (!header || !secret) throw new WebhookAuthError("missing Stripe-Signature or webhook secret");
  const parts = header.split(",").map((p) => p.split("=") as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || sigs.length === 0) throw new WebhookAuthError("malformed Stripe-Signature");
  if (Math.abs(nowS - Number(t)) > TOLERANCE_S) throw new WebhookAuthError("Stripe signature timestamp too old");
  const expected = await hmacSha256Hex(secret, `${t}.${rawBody}`);
  if (!sigs.some((s) => safeEqual(s, expected))) throw new WebhookAuthError("Stripe signature does not match");
}

function visitorFrom(obj: any): string | null {
  return parseVisitorToken(obj?.client_reference_id) ?? parseVisitorToken(obj?.metadata?.stats_visitor) ?? parseVisitorToken(obj?.metadata?.stats_visitor_id);
}

function idOf(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof (v as any).id === "string") return (v as any).id;
  return null;
}

/** The PaymentIntent behind an invoice, across Stripe API versions. */
function invoicePaymentIntent(inv: any): string | null {
  return idOf(inv.payment_intent) ?? idOf(inv.payments?.data?.[0]?.payment?.payment_intent) ?? null;
}

function invoiceKind(inv: any): NormalizedPayment["kind"] {
  switch (inv.billing_reason) {
    case "subscription_create":
      return "new";
    case "subscription_cycle":
      return "renewal";
    case "subscription_update":
      return "upgrade";
    default:
      return "one_time";
  }
}

function invoiceInterval(inv: any): string | null {
  const line = inv.lines?.data?.find((l: any) => l?.price?.recurring || l?.pricing?.price_details || l?.plan);
  return line?.price?.recurring?.interval ?? line?.plan?.interval ?? null;
}

function invoiceProduct(inv: any): string | null {
  const line = inv.lines?.data?.[0];
  return idOf(line?.price?.product) ?? line?.pricing?.price_details?.product ?? idOf(line?.plan?.product) ?? line?.description ?? null;
}

export async function parseStripe(event: any): Promise<WebhookResult> {
  const type: string = event?.type ?? "unknown";
  const eventId: string | null = event?.id ?? null;
  const obj = event?.data?.object ?? {};
  const environment = event?.livemode === false ? "sandbox" : "production";
  const result = empty(eventId, type);
  const at = (s: number | undefined | null) => (typeof s === "number" ? s * 1000 : Date.now());

  switch (type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const visitor = visitorFrom(obj);
      const customer = idOf(obj.customer);
      const pi = idOf(obj.payment_intent);
      const eh = await emailHash(obj.customer_details?.email);
      if (customer) result.bindings.push({ customerId: customer, visitorId: visitor, emailHash: eh });
      // Guest checkout has no customer: bind the payment intent so a later refund finds the visitor.
      if (!customer && pi) result.bindings.push({ customerId: `pi:${pi}`, visitorId: visitor, emailHash: eh });
      // Invoice-based sessions (subscriptions, invoice_creation) are counted by invoice.paid.
      if (obj.mode === "payment" && obj.payment_status === "paid" && !obj.invoice && pi && typeof obj.amount_total === "number") {
        const currency = String(obj.currency ?? "usd").toUpperCase();
        result.payments.push({
          provider: "stripe",
          provider_txn_id: `pi:${pi}`,
          original_txn_id: `pi:${pi}`,
          provider_customer_id: customer ?? `pi:${pi}`,
          kind: "one_time",
          product_id: obj.metadata?.product ?? null,
          plan_interval: null,
          gross: fromMinor(obj.amount_total, currency),
          fees: null,
          net: null,
          currency,
          usd_gross: currency === "USD" ? fromMinor(obj.amount_total, currency) : null,
          usd_net: null,
          country: obj.customer_details?.address?.country ?? null,
          platform: "web",
          store: "stripe",
          environment,
          occurred_at: at(obj.created),
          visitor_id: visitor,
          user_id: obj.metadata?.stats_user ?? null,
          install_id: null,
          raw_type: type,
        });
      }
      return result;
    }
    case "invoice.paid":
    case "invoice.payment_succeeded": {
      if (type === "invoice.payment_succeeded") {
        // Stripe sends both for the same invoice; count only invoice.paid.
        result.ignored = "counted from invoice.paid";
        return result;
      }
      const amount = Number(obj.amount_paid ?? 0);
      if (amount <= 0) {
        result.ignored = "zero-amount invoice";
        return result;
      }
      const currency = String(obj.currency ?? "usd").toUpperCase();
      const pi = invoicePaymentIntent(obj);
      const gross = fromMinor(amount, currency);
      result.payments.push({
        provider: "stripe",
        provider_txn_id: `inv:${obj.id}`,
        original_txn_id: pi ? `pi:${pi}` : null,
        provider_customer_id: idOf(obj.customer),
        kind: invoiceKind(obj),
        product_id: invoiceProduct(obj),
        plan_interval: invoiceInterval(obj),
        gross,
        fees: null,
        net: null,
        currency,
        usd_gross: currency === "USD" ? gross : null,
        usd_net: null,
        country: obj.customer_address?.country ?? null,
        platform: "web",
        store: "stripe",
        environment,
        occurred_at: at(obj.status_transitions?.paid_at ?? obj.created),
        visitor_id: parseVisitorToken(obj.metadata?.stats_visitor) ?? parseVisitorToken(obj.subscription_details?.metadata?.stats_visitor),
        user_id: null,
        install_id: null,
        raw_type: type,
      });
      return result;
    }
    case "charge.refunded": {
      const currency = String(obj.currency ?? "usd").toUpperCase();
      const refunded = Number(obj.amount_refunded ?? 0);
      if (refunded <= 0) return { ...result, ignored: "nothing refunded" };
      const pi = idOf(obj.payment_intent);
      const gross = -fromMinor(refunded, currency);
      result.payments.push({
        provider: "stripe",
        provider_txn_id: `refund:${obj.id}`,
        original_txn_id: pi ? `pi:${pi}` : null,
        provider_customer_id: idOf(obj.customer) ?? (pi ? `pi:${pi}` : null),
        kind: "refund",
        product_id: null,
        plan_interval: null,
        gross,
        fees: null,
        net: null,
        currency,
        usd_gross: currency === "USD" ? gross : null,
        usd_net: null,
        country: obj.billing_details?.address?.country ?? null,
        platform: "web",
        store: "stripe",
        environment,
        occurred_at: at(event.created ?? obj.created),
        visitor_id: null,
        user_id: null,
        install_id: null,
        raw_type: type,
      });
      return result;
    }
    case "charge.dispute.created": {
      const currency = String(obj.currency ?? "usd").toUpperCase();
      const gross = -fromMinor(Number(obj.amount ?? 0), currency);
      const pi = idOf(obj.payment_intent);
      result.payments.push({
        provider: "stripe",
        provider_txn_id: `dp:${obj.id}`,
        original_txn_id: pi ? `pi:${pi}` : null,
        provider_customer_id: pi ? `pi:${pi}` : null,
        kind: "chargeback",
        product_id: null,
        plan_interval: null,
        gross,
        fees: null,
        net: null,
        currency,
        usd_gross: currency === "USD" ? gross : null,
        usd_net: null,
        country: null,
        platform: "web",
        store: "stripe",
        environment,
        occurred_at: at(obj.created),
        visitor_id: null,
        user_id: null,
        install_id: null,
        raw_type: type,
      });
      return result;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      result.subscriptions.push(subscriptionState(obj, environment));
      const visitor = parseVisitorToken(obj.metadata?.stats_visitor);
      const customer = idOf(obj.customer);
      if (visitor && customer) result.bindings.push({ customerId: customer, visitorId: visitor });
      return result;
    }
    default:
      return { ...result, ignored: `event type ${type} not used` };
  }
}

export function subscriptionState(sub: any, environment: "production" | "sandbox"): SubscriptionState & { mrr_local: number } {
  const items: any[] = sub.items?.data ?? [];
  let monthlyLocal = 0;
  let interval: string | null = null;
  let amount = 0;
  let currency: string | null = sub.currency ? String(sub.currency).toUpperCase() : null;
  let periodEnd: number | null = sub.current_period_end ?? null;
  for (const it of items) {
    const price = it.price ?? it.plan ?? {};
    const cur = String(price.currency ?? sub.currency ?? "usd").toUpperCase();
    currency ??= cur;
    const unit = fromMinor(Number(price.unit_amount ?? price.amount ?? 0), cur) * Number(it.quantity ?? 1);
    const iv = price.recurring?.interval ?? price.interval ?? null;
    const cnt = Number(price.recurring?.interval_count ?? price.interval_count ?? 1);
    interval ??= iv;
    amount += unit;
    monthlyLocal += monthlyAmount(unit, iv, cnt);
    periodEnd ??= it.current_period_end ?? null;
  }
  const statusMap: Record<string, SubscriptionState["status"]> = {
    trialing: "trialing",
    active: "active",
    past_due: "past_due",
    unpaid: "past_due",
    canceled: "canceled",
    incomplete_expired: "expired",
    incomplete: "past_due",
    paused: "paused",
  };
  const status = statusMap[sub.status] ?? "active";
  const counts = status === "active" || status === "past_due";
  return {
    provider: "stripe",
    provider_subscription_id: sub.id,
    provider_customer_id: idOf(sub.customer),
    product_id: idOf(items[0]?.price?.product) ?? null,
    status,
    mrr_usd: counts && currency === "USD" ? round(monthlyLocal) : 0,
    mrr_local: counts ? monthlyLocal : 0,
    currency,
    amount,
    interval,
    started_at: sub.start_date ? sub.start_date * 1000 : null,
    current_period_end: periodEnd ? periodEnd * 1000 : null,
    canceled_at: sub.canceled_at ? sub.canceled_at * 1000 : sub.ended_at ? sub.ended_at * 1000 : null,
    will_renew: !sub.cancel_at_period_end && status !== "canceled",
    environment,
    visitor_id: parseVisitorToken(sub.metadata?.stats_visitor),
    user_id: null,
  };
}

// ───────────── REST API (backfill, fees, connection check) ─────────────

async function stripeGet(apiKey: string, path: string, fetchFn: typeof fetch): Promise<any> {
  const res = await fetchFn(`https://api.stripe.com${path}`, {
    headers: { authorization: `Bearer ${apiKey}`, "stripe-version": "2024-06-20" },
    signal: AbortSignal.timeout(15000),
  });
  const body = (await res.json()) as any;
  if (!res.ok) throw new Error(`Stripe ${res.status}: ${body?.error?.message ?? "request failed"}`);
  return body;
}

export async function checkStripe(secrets: StripeSecrets, fetchFn: typeof fetch = fetch): Promise<string | null> {
  if (!secrets.api_key) return null;
  try {
    await stripeGet(secrets.api_key, "/v1/balance_transactions?limit=1", fetchFn);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Fee and net for a payment intent, in the settlement currency. */
export async function stripeFees(apiKey: string, paymentIntent: string, fetchFn: typeof fetch = fetch): Promise<{ fee: number; net: number; currency: string } | null> {
  const pi = await stripeGet(apiKey, `/v1/payment_intents/${encodeURIComponent(paymentIntent)}?expand[]=latest_charge.balance_transaction`, fetchFn);
  const bt = pi?.latest_charge?.balance_transaction;
  if (!bt || typeof bt !== "object") return null;
  const currency = String(bt.currency).toUpperCase();
  return { fee: fromMinor(bt.fee, currency), net: fromMinor(bt.net, currency), currency };
}

/**
 * Imports history as if the webhooks had arrived: paid invoices, completed one-off checkouts,
 * subscriptions and refunded charges since `since`. One page per call: returns a cursor.
 */
export async function backfillStripePage(
  secrets: StripeSecrets,
  kind: "invoices" | "checkouts" | "subscriptions" | "refunds",
  sinceS: number,
  cursor: string | null,
  fetchFn: typeof fetch = fetch,
): Promise<{ results: WebhookResult[]; next: string | null }> {
  if (!secrets.api_key) return { results: [], next: null };
  const after = cursor ? `&starting_after=${encodeURIComponent(cursor)}` : "";
  const path = {
    invoices: `/v1/invoices?status=paid&limit=100&created[gte]=${sinceS}&expand[]=data.payment_intent${after}`,
    checkouts: `/v1/checkout/sessions?status=complete&limit=100&created[gte]=${sinceS}${after}`,
    subscriptions: `/v1/subscriptions?status=all&limit=100&created[gte]=${sinceS}${after}`,
    refunds: `/v1/charges?limit=100&created[gte]=${sinceS}${after}`,
  }[kind];
  const page = await stripeGet(secrets.api_key, path, fetchFn);
  const results: WebhookResult[] = [];
  for (const obj of page.data ?? []) {
    const type = {
      invoices: "invoice.paid",
      checkouts: "checkout.session.completed",
      subscriptions: "customer.subscription.updated",
      refunds: "charge.refunded",
    }[kind];
    if (kind === "refunds" && !(obj.amount_refunded > 0)) continue;
    results.push(await parseStripe({ id: null, type, livemode: obj.livemode, created: obj.created, data: { object: obj } }));
  }
  const last = page.data?.[page.data.length - 1]?.id ?? null;
  return { results, next: page.has_more ? last : null };
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}
