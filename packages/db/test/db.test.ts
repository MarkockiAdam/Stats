import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appVisitorId, type NormalizedPayment, type StoredEvent } from "@stats/core";
import {
  attribution,
  breakdown,
  funnel,
  journey,
  overview,
  paymentsFeed,
  payingPaths,
  recordPayment,
  retention,
  revenueSummary,
  saveFxRates,
  timeseries,
  upsertSubscription,
  writeBatch,
  errorGroups,
  vitals,
  aiTraffic,
  storageUsage,
  type Range,
  type Sql,
} from "../src/index.js";
import { migrate, pgliteSql } from "../src/node.js";

let sql: Sql;
const P = "proj00000001";
const WEB = "propweb00001";
const IOS = "propios00001";

const range: Range = { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z", tz: "UTC" };

function ev(o: Partial<StoredEvent>): StoredEvent {
  return {
    project_id: P,
    property_id: WEB,
    platform: "web",
    ts: Date.parse("2026-11-10T10:00:00Z"),
    name: "pageview",
    visitor_id: "1",
    session_id: "1",
    is_entry: false,
    user_id: null,
    path: "/",
    channel: "direct",
    source: "Direct",
    referrer: null,
    medium: null,
    campaign: null,
    content: null,
    term: null,
    country: "PL",
    region: null,
    city: null,
    browser: "Safari",
    os: "iOS",
    os_version: "18.2",
    device: "mobile",
    app_version: null,
    locale: null,
    duration_ms: null,
    scroll_pct: null,
    props: null,
    ...o,
  };
}

function pay(o: Partial<NormalizedPayment>): NormalizedPayment {
  return {
    provider: "stripe",
    provider_txn_id: "pi_1",
    original_txn_id: null,
    provider_customer_id: null,
    kind: "one_time",
    product_id: "pro",
    plan_interval: null,
    gross: 10,
    fees: null,
    net: null,
    currency: "USD",
    usd_gross: null,
    usd_net: null,
    country: "PL",
    platform: "web",
    store: null,
    environment: "production",
    occurred_at: Date.parse("2026-11-10T12:00:00Z"),
    visitor_id: null,
    user_id: null,
    install_id: null,
    raw_type: "test",
    ...o,
  };
}

beforeAll(async () => {
  sql = await pgliteSql();
  await sql.query(`insert into workspaces (id, name) values ('ws0000000001', 'Me')`).catch(() => {});
  await migrate(sql);
  await sql.query(`insert into workspaces (id, name) values ('ws0000000001', 'Me') on conflict do nothing`);
  await sql.query(`insert into projects (id, workspace_id, name, timezone) values ($1, 'ws0000000001', 'BookWorm', 'UTC')`, [P]);
  await sql.query(`insert into properties (id, project_id, kind, name, site_key, domains) values ($1, $2, 'web', 'Site', 'pk_a', '{ilovebookworm.com}')`, [WEB, P]);
  await sql.query(`insert into properties (id, project_id, kind, name, site_key) values ($1, $2, 'ios', 'App', 'pk_b')`, [IOS, P]);

  const t = (d: string) => Date.parse(d);
  const events: StoredEvent[] = [
    // Visitor 1: Hacker News → /pricing → signup, pays $10
    ev({ visitor_id: "1", session_id: "11", is_entry: true, path: "/", channel: "social", source: "Hacker News", referrer: "news.ycombinator.com", ts: t("2026-11-10T10:00:00Z") }),
    ev({ visitor_id: "1", session_id: "11", path: "/pricing", ts: t("2026-11-10T10:01:00Z"), channel: "social", source: "Hacker News" }),
    ev({ visitor_id: "1", session_id: "11", name: "signup", path: "/pricing", ts: t("2026-11-10T10:02:00Z"), channel: "social", source: "Hacker News" }),
    // Visitor 2: Google, bounces
    ev({ visitor_id: "2", session_id: "21", is_entry: true, path: "/guides/read-more", channel: "search", source: "Google", referrer: "google.com", ts: t("2026-11-11T09:00:00Z"), device: "desktop", browser: "Chrome" }),
    // Visitor 3: ChatGPT → pricing, no signup; one error and one vital
    ev({ visitor_id: "3", session_id: "31", is_entry: true, path: "/", channel: "ai", source: "ChatGPT", referrer: "chatgpt.com", ts: t("2026-11-12T09:00:00Z") }),
    ev({ visitor_id: "3", session_id: "31", path: "/pricing", ts: t("2026-11-12T09:05:00Z"), channel: "ai", source: "ChatGPT" }),
    ev({ visitor_id: "3", session_id: "31", name: "$error", path: "/pricing", ts: t("2026-11-12T09:05:01Z"), channel: "ai", source: "ChatGPT", props: { message: "TypeError: x is undefined", fingerprint: "abc" } }),
    ev({ visitor_id: "3", session_id: "31", name: "$vital", path: "/pricing", ts: t("2026-11-12T09:05:02Z"), channel: "ai", source: "ChatGPT", props: { metric: "LCP", value: 2400, rating: "good" } }),
    // A crawler hit: never a visitor
    ev({ visitor_id: "0", session_id: "0", name: "$crawl", path: "/", ts: t("2026-11-12T09:00:00Z"), props: { bot: "GPTBot (OpenAI)" } }),
  ];
  // App install: search ads, then a tip
  const installVisitor = await appVisitorId(P, "11111111-2222-3333-4444-555555555555");
  events.push(
    ev({ property_id: IOS, platform: "ios", visitor_id: installVisitor, session_id: "91", is_entry: true, name: "screen", path: "Library", channel: "search_ads", source: "Apple Search Ads", ts: t("2026-11-15T08:00:00Z"), app_version: "2.1" }),
    ev({ property_id: IOS, platform: "ios", visitor_id: installVisitor, session_id: "91", name: "tipJarOpened", path: "TipJar", channel: "search_ads", source: "Apple Search Ads", ts: t("2026-11-15T08:01:00Z"), app_version: "2.1" }),
    ev({ property_id: IOS, platform: "ios", visitor_id: installVisitor, session_id: "92", name: "screen", path: "Library", channel: "search_ads", source: "Apple Search Ads", ts: t("2026-11-23T08:00:00Z"), app_version: "2.1" }),
  );
  const n = await writeBatch(sql, events);
  expect(n).toBe(events.length);

  await saveFxRates(sql, "2026-11-01", { EUR: 0.9, PLN: 4 });
  // Stripe checkout from visitor 1 (visitor id passed through checkout)
  await recordPayment(sql, P, null, pay({ provider_txn_id: "pi_1", visitor_id: "1", provider_customer_id: "cus_1", gross: 10, currency: "USD" }));
  // A renewal from the same Stripe customer, no visitor hint: resolved through the customer
  await recordPayment(sql, P, null, pay({ provider_txn_id: "pi_2", provider_customer_id: "cus_1", kind: "renewal", gross: 9, currency: "EUR", occurred_at: Date.parse("2026-11-20T12:00:00Z") }));
  // RevenueCat tip from the app install, USD known
  await recordPayment(sql, P, null, pay({ provider: "revenuecat", provider_txn_id: "rc_1", install_id: "11111111-2222-3333-4444-555555555555", gross: 12, currency: "PLN", usd_gross: 2.99, usd_net: 2.54, platform: "ios", occurred_at: Date.parse("2026-11-15T08:02:00Z") }));
  // Sandbox payment: never counted
  await recordPayment(sql, P, null, pay({ provider_txn_id: "pi_sbx", environment: "sandbox", gross: 100 }));
  // Refund of pi_1 (partial): attributed through the original payment
  await recordPayment(sql, P, null, pay({ provider_txn_id: "re_1", original_txn_id: "pi_1", kind: "refund", gross: -4, occurred_at: Date.parse("2026-11-21T12:00:00Z") }));
});

afterAll(async () => {
  await sql?.close();
});

describe("writes", () => {
  it("is idempotent for payments", async () => {
    const again = await recordPayment(sql, P, null, pay({ provider_txn_id: "pi_1", visitor_id: "1", provider_customer_id: "cus_1" }));
    expect(again.inserted).toBe(false);
    const [c] = await sql.query(`select count(*)::int as n from payments where provider_txn_id = 'pi_1'`);
    expect(c!.n).toBe(1);
  });
  it("converts currencies and resolves customers and refunds", async () => {
    const rows = await sql.query(`select provider_txn_id, usd_gross::float8 as usd, visitor_id::text from payments order by id`);
    const by = Object.fromEntries(rows.map((r: any) => [r.provider_txn_id, r]));
    expect(by.pi_2.usd).toBeCloseTo(10, 4); // 9 EUR at 0.9 per USD
    expect(by.pi_2.visitor_id).toBe("1");
    expect(by.re_1.visitor_id).toBe("1");
    expect(by.rc_1.usd).toBeCloseTo(2.99, 4);
    expect(by.rc_1.visitor_id).toBe(await appVisitorId(P, "11111111-2222-3333-4444-555555555555"));
  });
  it("creates identities with first touch", async () => {
    const [i] = await sql.query(`select first_channel, first_source, first_landing from identities where visitor_id = 1`);
    expect(i).toMatchObject({ first_channel: "social", first_source: "Hacker News", first_landing: "/" });
  });
  it("puts events into monthly partitions", async () => {
    const parts = await sql.query(`select tableoid::regclass::text as part, count(*)::int as n from events group by 1`);
    expect(parts.map((p: any) => p.part)).toContain("events_2026_11");
  });
});

describe("reports", () => {
  it("overview", async () => {
    const o = await overview(sql, P, range);
    expect(o.visitors).toBe(4); // 3 web + 1 install, crawler excluded
    expect(o.pageviews).toBe(7);
    expect(o.revenue).toBeCloseTo(10 + 10 + 2.99, 2);
    expect(o.refunds).toBeCloseTo(4, 2);
    expect(o.payers).toBe(2);
    expect(o.bounce_rate).toBeGreaterThan(0);
  });
  it("filters overview revenue by channel", async () => {
    const o = await overview(sql, P, range, { channel: "social" });
    expect(o.visitors).toBe(1);
    expect(o.revenue).toBeCloseTo(20, 2);
  });
  it("timeseries fills every day", async () => {
    const s = await timeseries(sql, P, range, "day");
    expect(s).toHaveLength(30);
    expect(s.find((x) => x.t.startsWith("2026-11-10"))!.revenue).toBeCloseTo(10, 2);
  });
  it("breakdown by source credits revenue to first touch", async () => {
    const rows = await breakdown(sql, P, range, "source");
    const hn = rows.find((r) => r.value === "Hacker News")!;
    expect(hn.visitors).toBe(1);
    expect(hn.revenue).toBeCloseTo(20, 2);
    expect(rows.find((r) => r.value === "Apple Search Ads")!.revenue).toBeCloseTo(2.99, 2);
  });
  it("breakdown by page credits assisted revenue", async () => {
    const rows = await breakdown(sql, P, range, "page");
    expect(rows.find((r) => r.value === "/pricing")!.revenue).toBeCloseTo(20, 2);
    const exits = await breakdown(sql, P, range, "exit_page");
    expect(exits.length).toBeGreaterThan(0);
  });
  it("attribution by channel, first and last touch", async () => {
    const rows = await attribution(sql, P, range, "channel", "first");
    const social = rows.find((r) => r.value === "social")!;
    expect(social).toMatchObject({ visitors: 1, payers: 1 });
    expect(social.revenue).toBeCloseTo(20, 2);
    expect(social.ltv_per_payer).toBeCloseTo(16, 2); // 10 + 10 - 4 refund
    expect(rows.find((r) => r.value === "ai")).toMatchObject({ visitors: 1, payers: 0 });
    const last = await attribution(sql, P, range, "source", "last");
    expect(last.find((r) => r.value === "Hacker News")).toBeTruthy();
  });
  it("funnel with a payment step", async () => {
    const f = await funnel(sql, P, range, [{ kind: "page", path: "/" }, { kind: "page", path: "/pricing" }, { kind: "event", name: "signup" }, { kind: "payment" }], 24, {}, "channel");
    expect(f.steps.map((s) => s.visitors)).toEqual([2, 2, 1, 1]);
    expect(f.by_group!.social).toEqual([1, 1, 1, 1]);
    expect(f.steps[1]!.median_seconds_from_previous).toBeGreaterThan(0);
  });
  it("journeys and paying paths", async () => {
    const j = await journey(sql, P, "1");
    expect(j.identity?.first_source).toBe("Hacker News");
    expect(j.timeline.filter((x) => x.type === "payment")).toHaveLength(3);
    const paths = await payingPaths(sql, P, range);
    expect(paths[0]!.route).toContain("/pricing");
  });
  it("retention for app installs", async () => {
    const r = await retention(sql, P, range, { platform: "ios", weeks: 4 });
    expect(r).toHaveLength(1);
    expect(r[0]!.size).toBe(1);
    expect(r[0]!.active[0]).toBe(1);
    expect(r[0]!.active[1]).toBe(0); // cohort week starts Mon Nov 9; Nov 23 is week 2
    expect(r[0]!.active[2]).toBe(1);
  });
  it("revenue summary excludes sandbox and shows refunds", async () => {
    const s = await revenueSummary(sql, P, range);
    expect(s.gross).toBeCloseTo(22.99, 2);
    expect(s.refunds).toBeCloseTo(4, 2);
    expect(s.by_platform.find((x) => x.value === "ios")!.revenue).toBeCloseTo(2.99, 2);
    const feed = await paymentsFeed(sql, P, range);
    expect(feed[0]!.first_source).toBeTruthy();
    expect(feed.find((x) => x.environment === "sandbox")).toBeUndefined();
  });
  it("subscriptions give MRR", async () => {
    await upsertSubscription(sql, P, {
      provider: "stripe", provider_subscription_id: "sub_1", provider_customer_id: "cus_1", product_id: "pro", status: "active",
      mrr_usd: 10, currency: "USD", amount: 10, interval: "month", started_at: Date.parse("2026-11-10T12:00:00Z"),
      current_period_end: Date.parse("2026-12-10T12:00:00Z"), canceled_at: null, will_renew: true, environment: "production", visitor_id: null, user_id: null,
    });
    const s = await revenueSummary(sql, P, range);
    expect(s.mrr).toBe(10);
    const [sub] = await sql.query(`select visitor_id::text from subscriptions`);
    expect(sub!.visitor_id).toBe("1");
  });
  it("errors, vitals, AI traffic, storage", async () => {
    const e = await errorGroups(sql, P, range);
    expect(e[0]).toMatchObject({ fingerprint: "abc", occurrences: 1 });
    const v = await vitals(sql, P, range);
    expect(v[0]).toMatchObject({ metric: "LCP", p75: 2400 });
    const ai = await aiTraffic(sql, P, range);
    expect(ai.visitors).toBe(1);
    expect(ai.crawlers[0]).toMatchObject({ bot: "GPTBot (OpenAI)", hits: 1 });
    const u = await storageUsage(sql);
    expect(u.bytes).toBeGreaterThan(0);
  });
});
