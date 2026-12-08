import { describe, expect, it } from "vitest";
import { hmacSha256Hex, visitorToken } from "@stats/core";
import {
  appStoreToken,
  parseDownloadsReport,
  parseEcbXml,
  parseRevenueCat,
  parseSalesReport,
  parseStripe,
  rowsForApp,
  verifyRevenueCat,
  verifyStripe,
  WebhookAuthError,
  gunzip,
  fromMinor,
  intervalFromDays,
} from "../src/index.js";
import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";

const INSTALL = "8C2D1A44-0F4E-4B8B-9C3D-1D2E3F4A5B6C";

function rc(event: object) {
  return {
    api_version: "1.0",
    event: {
      id: "evt-1",
      app_user_id: "$RCAnonymousID:abc",
      original_app_user_id: "$RCAnonymousID:abc",
      environment: "PRODUCTION",
      store: "APP_STORE",
      currency: "PLN",
      price: 2.99,
      price_in_purchased_currency: 12.99,
      takehome_percentage: 0.85,
      country_code: "PL",
      purchased_at_ms: Date.parse("2026-12-01T10:00:00Z"),
      transaction_id: "2000000111",
      original_transaction_id: "2000000111",
      product_id: "com.markockidev.bookworm.tip.small",
      subscriber_attributes: { stats_install_id: { value: INSTALL, updated_at_ms: 1 } },
      ...event,
    },
  };
}

describe("RevenueCat", () => {
  it("checks the authorization header", () => {
    expect(() => verifyRevenueCat("Bearer secret", { webhook_auth: "secret" })).not.toThrow();
    expect(() => verifyRevenueCat("secret", { webhook_auth: "secret" })).not.toThrow();
    expect(() => verifyRevenueCat("nope", { webhook_auth: "secret" })).toThrow(WebhookAuthError);
    expect(() => verifyRevenueCat(null, { webhook_auth: "secret" })).toThrow(WebhookAuthError);
  });
  it("turns a tip (consumable) into a one-time payment tied to the install", () => {
    const r = parseRevenueCat(rc({ type: "NON_RENEWING_PURCHASE" }));
    expect(r.payments).toHaveLength(1);
    expect(r.payments[0]).toMatchObject({
      provider: "revenuecat",
      kind: "one_time",
      provider_txn_id: "2000000111",
      gross: 12.99,
      currency: "PLN",
      usd_gross: 2.99,
      usd_net: 2.5415,
      install_id: INSTALL,
      platform: "ios",
      environment: "production",
      user_id: null,
    });
    expect(r.subscriptions).toHaveLength(0);
  });
  it("handles subscriptions, trials, renewals and refunds", () => {
    const month = { expiration_at_ms: Date.parse("2026-12-31T10:00:00Z"), product_id: "pro.monthly", currency: "USD", price: 4.99, price_in_purchased_currency: 4.99 };
    const initial = parseRevenueCat(rc({ type: "INITIAL_PURCHASE", ...month }));
    expect(initial.payments[0]!.kind).toBe("new");
    expect(initial.subscriptions[0]).toMatchObject({ status: "active", interval: "month", mrr_usd: 4.99 });
    const trial = parseRevenueCat(rc({ type: "INITIAL_PURCHASE", period_type: "TRIAL", price: 0, ...{ ...month, price: 0 } }));
    expect(trial.subscriptions[0]!.status).toBe("trialing");
    expect(trial.payments[0]!.kind).toBe("trial_start");
    const renewal = parseRevenueCat(rc({ type: "RENEWAL", is_trial_conversion: true, transaction_id: "2000000222", ...month }));
    expect(renewal.payments[0]).toMatchObject({ kind: "trial_convert", provider_txn_id: "2000000222" });
    const refund = parseRevenueCat(rc({ type: "CANCELLATION", cancel_reason: "CUSTOMER_SUPPORT", ...month, price: -4.99, price_in_purchased_currency: -4.99 }));
    expect(refund.payments[0]).toMatchObject({ kind: "refund", gross: -4.99, original_txn_id: "2000000111" });
    const cancel = parseRevenueCat(rc({ type: "CANCELLATION", cancel_reason: "UNSUBSCRIBE", ...month }));
    expect(cancel.payments).toHaveLength(0);
    expect(cancel.subscriptions[0]!.will_renew).toBe(false);
    const expired = parseRevenueCat(rc({ type: "EXPIRATION", ...month }));
    expect(expired.subscriptions[0]).toMatchObject({ status: "expired", mrr_usd: 0 });
  });
  it("marks sandbox purchases and test webhooks", () => {
    expect(parseRevenueCat(rc({ type: "NON_RENEWING_PURCHASE", environment: "SANDBOX" })).payments[0]!.environment).toBe("sandbox");
    expect(parseRevenueCat({ event: { type: "TEST", id: "t" } }).test).toBe(true);
    expect(parseRevenueCat(rc({ type: "TRANSFER" })).ignored).toBeTruthy();
  });
  it("uses an identified app user id as user id", () => {
    const r = parseRevenueCat(rc({ type: "NON_RENEWING_PURCHASE", app_user_id: "user_42", original_app_user_id: "user_42" }));
    expect(r.payments[0]!.user_id).toBe("user_42");
    expect(r.bindings[0]).toMatchObject({ customerId: "user_42", userId: "user_42" });
  });
});

describe("Stripe", () => {
  const secret = "whsec_test";
  it("verifies signatures", async () => {
    const body = JSON.stringify({ id: "evt_1" });
    const t = 1_800_000_000;
    const sig = await hmacSha256Hex(secret, `${t}.${body}`);
    await expect(verifyStripe(body, `t=${t},v1=${sig}`, secret, t)).resolves.toBeUndefined();
    await expect(verifyStripe(body, `t=${t},v1=${"0".repeat(64)}`, secret, t)).rejects.toThrow(WebhookAuthError);
    await expect(verifyStripe(body, `t=${t},v1=${sig}`, secret, t + 1000)).rejects.toThrow(/too old/);
  });
  it("one-off checkout: payment + customer link from client_reference_id", async () => {
    const token = visitorToken("-1234567890123");
    const r = await parseStripe({
      id: "evt_2",
      type: "checkout.session.completed",
      livemode: true,
      data: { object: { id: "cs_1", mode: "payment", payment_status: "paid", client_reference_id: token, customer: "cus_9", payment_intent: "pi_9", amount_total: 4900, currency: "usd", created: 1_800_000_000, customer_details: { email: "A@B.com", address: { country: "DE" } } } },
    });
    expect(r.payments[0]).toMatchObject({ provider_txn_id: "pi:pi_9", gross: 49, usd_gross: 49, visitor_id: "-1234567890123", country: "DE", kind: "one_time" });
    expect(r.bindings[0]).toMatchObject({ customerId: "cus_9", visitorId: "-1234567890123" });
    expect(r.bindings[0]!.emailHash).toHaveLength(64);
  });
  it("subscription checkout only links; invoice.paid counts the money", async () => {
    const cs = await parseStripe({ type: "checkout.session.completed", livemode: true, data: { object: { mode: "subscription", payment_status: "paid", customer: "cus_1", subscription: "sub_1", invoice: "in_1", amount_total: 900, currency: "eur", metadata: { stats_visitor: visitorToken("42") } } } });
    expect(cs.payments).toHaveLength(0);
    expect(cs.bindings[0]).toMatchObject({ customerId: "cus_1", visitorId: "42" });
    const inv = await parseStripe({ id: "evt_3", type: "invoice.paid", livemode: true, data: { object: { id: "in_1", customer: "cus_1", amount_paid: 900, currency: "eur", billing_reason: "subscription_create", payment_intent: "pi_1", created: 1_800_000_000, lines: { data: [{ price: { product: "prod_1", recurring: { interval: "month" } } }] } } } });
    expect(inv.payments[0]).toMatchObject({ provider_txn_id: "inv:in_1", original_txn_id: "pi:pi_1", kind: "new", gross: 9, currency: "EUR", usd_gross: null, plan_interval: "month", product_id: "prod_1" });
    const newer = await parseStripe({ type: "invoice.paid", livemode: true, data: { object: { id: "in_2", customer: "cus_1", amount_paid: 900, currency: "usd", billing_reason: "subscription_cycle", payments: { data: [{ payment: { payment_intent: "pi_2" } }] } } } });
    expect(newer.payments[0]).toMatchObject({ original_txn_id: "pi:pi_2", kind: "renewal", usd_gross: 9 });
    expect((await parseStripe({ type: "invoice.payment_succeeded", data: { object: {} } })).payments).toHaveLength(0);
  });
  it("refunds, disputes, test mode", async () => {
    const r = await parseStripe({ type: "charge.refunded", livemode: false, data: { object: { id: "ch_1", amount_refunded: 1000, currency: "usd", payment_intent: "pi_9", customer: "cus_9" } } });
    expect(r.payments[0]).toMatchObject({ kind: "refund", gross: -10, original_txn_id: "pi:pi_9", environment: "sandbox", provider_txn_id: "refund:ch_1" });
    const d = await parseStripe({ type: "charge.dispute.created", livemode: true, data: { object: { id: "dp_1", amount: 4900, currency: "usd", payment_intent: "pi_9" } } });
    expect(d.payments[0]).toMatchObject({ kind: "chargeback", gross: -49 });
  });
  it("subscription state and MRR", async () => {
    const r = await parseStripe({
      type: "customer.subscription.updated",
      livemode: true,
      data: { object: { id: "sub_1", customer: "cus_1", status: "active", cancel_at_period_end: true, start_date: 1_800_000_000, items: { data: [{ quantity: 1, current_period_end: 1_802_000_000, price: { unit_amount: 9900, currency: "usd", product: "prod_1", recurring: { interval: "year", interval_count: 1 } } }] } } },
    });
    expect(r.subscriptions[0]).toMatchObject({ status: "active", mrr_usd: 8.25, will_renew: false, interval: "year", current_period_end: 1_802_000_000_000 });
  });
  it("currency minor units", () => {
    expect(fromMinor(500, "JPY")).toBe(500);
    expect(fromMinor(1234, "KWD")).toBe(1.234);
    expect(fromMinor(1234, "eur")).toBe(12.34);
    expect(intervalFromDays(30)).toEqual({ interval: "month", count: 1 });
    expect(intervalFromDays(365)).toEqual({ interval: "year", count: 1 });
  });
});

describe("App Store Connect", () => {
  it("signs an ES256 token Apple accepts the shape of", async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
    const pem = await exportPKCS8(privateKey);
    const token = await appStoreToken({ issuer_id: "iss-1", key_id: "KEY123", private_key: pem }, 1_800_000_000);
    const { payload, protectedHeader } = await jwtVerify(token, publicKey, { audience: "appstoreconnect-v1", issuer: "iss-1", currentDate: new Date(1_800_000_100_000) });
    expect(protectedHeader).toMatchObject({ alg: "ES256", kid: "KEY123" });
    expect(payload.exp! - payload.iat!).toBe(900);
  });
  it("parses a sales report", () => {
    const tsv = [
      "Provider\tProvider Country\tSKU\tDeveloper\tTitle\tVersion\tProduct Type Identifier\tUnits\tDeveloper Proceeds\tBegin Date\tEnd Date\tCustomer Currency\tCountry Code\tCurrency of Proceeds\tApple Identifier\tCustomer Price\tPromo Code\tParent Identifier",
      "APPLE\tUS\tbookworm\tAdam\tBookWorm\t2.1\t1F\t12\t0\t12/01/2026\t12/01/2026\tUSD\tUS\tUSD\t6761390761\t0\t\t",
      "APPLE\tUS\tbookworm\tAdam\tBookWorm\t2.1\t3F\t3\t0\t12/01/2026\t12/01/2026\tPLN\tPL\tPLN\t6761390761\t0\t\t",
      "APPLE\tUS\ttip.small\tAdam\tSmall tip\t\tIA1\t2\t2.54\t12/01/2026\t12/01/2026\tUSD\tUS\tUSD\t6761390999\t2.99\t\tbookworm",
      "APPLE\tUS\tother\tAdam\tOther app\t1.0\t1\t5\t0\t12/01/2026\t12/01/2026\tUSD\tUS\tUSD\t111\t0\t\t",
    ].join("\n");
    const rows = parseSalesReport(tsv);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ downloads: 12, territory: "US" });
    expect(rows[1]).toMatchObject({ redownloads: 3 });
    expect(rows[2]).toMatchObject({ is_purchase: true, units: 2, proceeds: 2.54 });
    const mine = rowsForApp(rows, { apple_id: "6761390761", sku: "bookworm" }, false);
    expect(mine).toHaveLength(3);
  });
  it("parses the downloads-by-campaign report", () => {
    const tsv = [
      "Date\tApp Name\tApp Apple Identifier\tDownload Type\tApp Version\tDevice\tPlatform Version\tSource Type\tSource Info\tCampaign\tPage Type\tPage Title\tPre-Order\tTerritory\tCounts",
      "2026-12-01\tBookWorm\t6761390761\tFirst-time download\t2.1\tiPhone\tiOS 18\tWeb referrer\tilovebookworm.com\tweb-goodreads-alternative\tProduct page\tDefault\tNo\tUS\t4",
      "2026-12-01\tBookWorm\t6761390761\tFirst-time download\t2.1\tiPad\tiOS 18\tWeb referrer\tilovebookworm.com\tweb-goodreads-alternative\tProduct page\tDefault\tNo\tUS\t1",
      "2026-12-01\tBookWorm\t6761390761\tRedownload\t2.1\tiPhone\tiOS 18\tApp Store search\t\t\tProduct page\tDefault\tNo\tPL\t2",
      "2026-12-01\tBookWorm\t6761390761\tAuto-update\t2.1\tiPhone\tiOS 18\tApp Store search\t\t\tProduct page\tDefault\tNo\tPL\t50",
    ].join("\n");
    const rows = parseDownloadsReport(tsv);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.campaign === "web-goodreads-alternative")).toMatchObject({ downloads: 5, territory: "US" });
    expect(rows.find((r) => r.territory === "PL")).toMatchObject({ redownloads: 2, downloads: 0 });
  });
  it("gunzip passes plain text through and inflates gzip", async () => {
    expect(await gunzip(new TextEncoder().encode("a\tb"))).toBe("a\tb");
    const gz = new Uint8Array(await new Response(new Blob(["hello"]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
    expect(await gunzip(gz)).toBe("hello");
  });
});

describe("ECB rates", () => {
  it("converts EUR-based rates to per-USD", () => {
    const xml = `<gesmes:Envelope><Cube><Cube time='2026-12-07'><Cube currency='USD' rate='1.08'/><Cube currency='PLN' rate='4.32'/><Cube currency='JPY' rate='162'/></Cube></Cube></gesmes:Envelope>`;
    const r = parseEcbXml(xml)["2026-12-07"]!;
    expect(r.USD).toBe(1);
    expect(r.PLN).toBeCloseTo(4, 6);
    expect(r.EUR).toBeCloseTo(1 / 1.08, 6);
    expect(r.JPY).toBeCloseTo(150, 6);
  });
});
