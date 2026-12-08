import { parseVisitorToken, safeEqual, type NormalizedPayment, type Platform } from "@stats/core";
import { empty, WebhookAuthError, type WebhookResult } from "./types.js";
import { intervalFromDays, monthlyAmount } from "./util.js";

/**
 * RevenueCat webhooks (https://www.revenuecat.com/docs/integrations/webhooks).
 * Covers App Store, Mac App Store, Play Store and RevenueCat Billing purchases, including
 * BookWorm's consumable tips (NON_RENEWING_PURCHASE).
 *
 * Secrets: { webhook_auth: string, api_key?: string (v2 secret key), project_id?: string }
 */
export interface RevenueCatSecrets {
  webhook_auth: string;
  api_key?: string;
  project_id?: string;
}

export function verifyRevenueCat(authorizationHeader: string | null, secrets: RevenueCatSecrets): void {
  const got = (authorizationHeader ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!secrets.webhook_auth || !safeEqual(got, secrets.webhook_auth)) throw new WebhookAuthError("RevenueCat authorization header does not match");
}

const STORE_PLATFORM: Record<string, Platform> = {
  APP_STORE: "ios",
  MAC_APP_STORE: "macos",
  PLAY_STORE: "android",
  AMAZON: "android",
  STRIPE: "web",
  RC_BILLING: "web",
  PADDLE: "web",
};

interface RcEvent {
  id?: string;
  type?: string;
  app_user_id?: string;
  original_app_user_id?: string;
  aliases?: string[];
  product_id?: string;
  new_product_id?: string;
  period_type?: string;
  purchased_at_ms?: number;
  expiration_at_ms?: number | null;
  event_timestamp_ms?: number;
  environment?: string;
  store?: string;
  currency?: string;
  price?: number;
  price_in_purchased_currency?: number;
  takehome_percentage?: number;
  country_code?: string;
  transaction_id?: string;
  original_transaction_id?: string;
  is_trial_conversion?: boolean;
  cancel_reason?: string;
  subscriber_attributes?: Record<string, { value?: string; updated_at_ms?: number }>;
}

function isAnonymous(id: string | undefined): boolean {
  return !id || id.startsWith("$RCAnonymousID:");
}

export function parseRevenueCat(body: unknown): WebhookResult {
  const e = ((body as any)?.event ?? {}) as RcEvent;
  const type = e.type ?? "UNKNOWN";
  const eventId = e.id ?? null;
  if (type === "TEST") return { ...empty(eventId, type), test: true };

  const environment = e.environment === "SANDBOX" ? "sandbox" : "production";
  const platform = STORE_PLATFORM[e.store ?? ""] ?? null;
  const customer = e.original_app_user_id ?? e.app_user_id ?? null;
  const userId = !isAnonymous(e.app_user_id) ? e.app_user_id! : null;
  const installId = e.subscriber_attributes?.stats_install_id?.value ?? null;
  const visitorToken = e.subscriber_attributes?.stats_visitor?.value ?? null;
  const occurred = e.purchased_at_ms ?? e.event_timestamp_ms ?? Date.now();
  const usd = typeof e.price === "number" ? e.price : null;
  const local = typeof e.price_in_purchased_currency === "number" ? e.price_in_purchased_currency : usd;
  const takehome = typeof e.takehome_percentage === "number" ? e.takehome_percentage : null;
  const currency = (e.currency ?? "USD").toUpperCase();
  const days = e.expiration_at_ms && e.purchased_at_ms ? (e.expiration_at_ms - e.purchased_at_ms) / 86400_000 : NaN;
  const period = intervalFromDays(days);

  const result: WebhookResult = empty(eventId, type);
  if (customer && (installId || userId)) result.bindings.push({ customerId: customer, userId, visitorId: null });

  const basePayment = (kind: NormalizedPayment["kind"], txn: string, gross: number, usdGross: number | null): NormalizedPayment => ({
    provider: "revenuecat",
    provider_txn_id: txn,
    original_txn_id: e.original_transaction_id ?? null,
    provider_customer_id: customer,
    kind,
    product_id: e.product_id ?? null,
    plan_interval: period?.interval ?? null,
    gross,
    fees: takehome !== null ? round(gross * (1 - takehome)) : null,
    net: takehome !== null ? round(gross * takehome) : null,
    currency,
    usd_gross: usdGross,
    usd_net: usdGross !== null && takehome !== null ? round(usdGross * takehome) : null,
    country: e.country_code ?? null,
    platform,
    store: e.store ?? null,
    environment,
    occurred_at: occurred,
    visitor_id: null,
    user_id: userId,
    install_id: installId,
    raw_type: type,
  });

  const subscription = (status: "trialing" | "active" | "past_due" | "canceled" | "expired" | "paused", willRenew: boolean) => {
    if (!e.original_transaction_id || !period) return;
    const amountLocal = local ?? 0;
    result.subscriptions.push({
      provider: "revenuecat",
      provider_subscription_id: e.original_transaction_id,
      provider_customer_id: customer,
      product_id: e.new_product_id ?? e.product_id ?? null,
      status,
      mrr_usd: status === "active" || status === "past_due" ? round(monthlyAmount(usd ?? 0, period.interval, period.count)) : 0,
      mrr_local: monthlyAmount(amountLocal, period.interval, period.count),
      currency,
      amount: amountLocal,
      interval: period.interval,
      started_at: e.purchased_at_ms ?? null,
      current_period_end: e.expiration_at_ms ?? null,
      canceled_at: status === "canceled" || status === "expired" ? (e.event_timestamp_ms ?? Date.now()) : null,
      will_renew: willRenew,
      environment,
      visitor_id: null,
      user_id: userId,
    });
  };

  const txn = e.transaction_id ?? (eventId ? `evt:${eventId}` : null);
  switch (type) {
    case "INITIAL_PURCHASE": {
      if (e.period_type === "TRIAL" || (usd ?? 0) === 0) {
        subscription("trialing", true);
        if (txn) result.payments.push(basePayment("trial_start", txn, 0, 0));
      } else {
        subscription("active", true);
        if (txn) result.payments.push(basePayment("new", txn, local ?? 0, usd));
      }
      break;
    }
    case "RENEWAL": {
      subscription("active", true);
      if (txn) result.payments.push(basePayment(e.is_trial_conversion ? "trial_convert" : "renewal", txn, local ?? 0, usd));
      break;
    }
    case "NON_RENEWING_PURCHASE": {
      if (txn && (usd ?? 0) !== 0) result.payments.push(basePayment("one_time", txn, local ?? 0, usd));
      break;
    }
    case "PRODUCT_CHANGE":
      subscription("active", true);
      break;
    case "CANCELLATION": {
      // A refund arrives as a cancellation by customer support with a negative price.
      if (e.cancel_reason === "CUSTOMER_SUPPORT" && (usd ?? 0) < 0 && e.transaction_id) {
        const p = basePayment("refund", `${e.transaction_id}:refund`, local ?? 0, usd);
        p.original_txn_id = e.transaction_id;
        result.payments.push(p);
        subscription("canceled", false);
      } else {
        subscription("active", false);
      }
      break;
    }
    case "UNCANCELLATION":
      subscription("active", true);
      break;
    case "EXPIRATION":
      subscription("expired", false);
      break;
    case "BILLING_ISSUE":
      subscription("past_due", true);
      break;
    case "SUBSCRIPTION_PAUSED":
      subscription("paused", true);
      break;
    case "SUBSCRIPTION_EXTENDED":
    case "TEMPORARY_ENTITLEMENT_GRANT":
    case "TRANSFER":
    case "INVOICE_ISSUANCE":
    case "VIRTUAL_CURRENCY_TRANSACTION":
    default:
      result.ignored = `event type ${type} changes no money`;
  }
  // An app opened from the website can set the web visitor (stats_visitor) as an attribute too.
  const webVisitor = parseVisitorToken(visitorToken);
  if (webVisitor) {
    for (const p of result.payments) if (!p.install_id) p.visitor_id = webVisitor;
    for (const b of result.bindings) if (!installId) b.visitorId = webVisitor;
  }
  return result;
}

/**
 * Re-reads a customer's purchases with RevenueCat's REST API v2, to catch webhooks that
 * never arrived. Returns the raw purchase list; the caller turns new ones into payments.
 */
export async function fetchCustomerPurchases(secrets: RevenueCatSecrets, customerId: string, fetchFn: typeof fetch = fetch): Promise<any[]> {
  if (!secrets.api_key || !secrets.project_id) return [];
  const url = `https://api.revenuecat.com/v2/projects/${encodeURIComponent(secrets.project_id)}/customers/${encodeURIComponent(customerId)}/purchases?limit=100`;
  const res = await fetchFn(url, { headers: { authorization: `Bearer ${secrets.api_key}` }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`RevenueCat API ${res.status}`);
  const body = (await res.json()) as any;
  return Array.isArray(body?.items) ? body.items : [];
}

/** Checks a RevenueCat v2 secret key and project id work. */
export async function checkRevenueCat(secrets: RevenueCatSecrets, fetchFn: typeof fetch = fetch): Promise<string | null> {
  if (!secrets.api_key || !secrets.project_id) return null; // webhook-only setup is fine
  const res = await fetchFn(`https://api.revenuecat.com/v2/projects/${encodeURIComponent(secrets.project_id)}/apps?limit=1`, {
    headers: { authorization: `Bearer ${secrets.api_key}` },
    signal: AbortSignal.timeout(10000),
  });
  return res.ok ? null : `RevenueCat API answered ${res.status}`;
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}
