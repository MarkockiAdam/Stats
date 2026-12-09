// Fills a "Demo" project with 30 days of realistic traffic and revenue, so the dashboard
// has something to show in local development. Never run it against production.
//
//   pnpm seed            (uses DATABASE_URL from worker/.dev.vars)
//   pnpm seed --email you@example.com   owner of the demo workspace (default: dev@local)

import { hash64, makeSiteKey, newId, type StoredEvent, type NormalizedPayment, type Channel } from "@stats/core";
import { recordPayment, upsertSubscription, writeBatch } from "@stats/db";
import { connect } from "./connect.js";
import { loadEnv, requireDatabaseUrl } from "./env.js";

const env = loadEnv();
if (env.ENVIRONMENT === "production" && !process.argv.includes("--force")) {
  console.error("Refusing to seed a production database (pass --force if you really mean it).");
  process.exit(1);
}
const emailArg = process.argv.indexOf("--email");
const email = emailArg > 0 ? process.argv[emailArg + 1]! : "dev@local";

const sql = await connect(requireDatabaseUrl());

// deterministic randomness, so runs are comparable
let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
const weighted = <T>(xs: readonly [T, number][]) => {
  const total = xs.reduce((s, [, w]) => s + w, 0);
  let r = rnd() * total;
  for (const [x, w] of xs) if ((r -= w) <= 0) return x;
  return xs[0]![0];
};

try {
  // user + workspace (the dev login uses uid "dev:<email>")
  let [u] = await sql.query<{ id: string; workspace_id: string }>(
    `select u.id, m.workspace_id from users u join members m on m.user_id = u.id where u.firebase_uid = $1`,
    [`dev:${email}`],
  );
  if (!u) {
    const userId = newId();
    const ws = newId();
    await sql.query(`insert into users (id, firebase_uid, email, name) values ($1, $2, $3, $3)`, [userId, `dev:${email}`, email]);
    await sql.query(`insert into workspaces (id, name) values ($1, 'My projects')`, [ws]);
    await sql.query(`insert into members (workspace_id, user_id, role) values ($1, $2, 'owner')`, [ws, userId]);
    u = { id: userId, workspace_id: ws };
  }
  const [existing] = await sql.query<{ id: string }>(`select id from projects where workspace_id = $1 and name = 'Demo'`, [u.workspace_id]);
  if (existing) {
    console.log(`Demo project already exists (${existing.id}). Delete it in the dashboard to re-seed.`);
    process.exit(0);
  }
  const projectId = newId();
  const webId = newId();
  const iosId = newId();
  await sql.query(`insert into projects (id, workspace_id, name, timezone, currency) values ($1, $2, 'Demo', 'Europe/Warsaw', 'USD')`, [projectId, u.workspace_id]);
  await sql.query(`insert into properties (id, project_id, kind, name, site_key, domains) values ($1, $2, 'web', 'demo.test', $3, '{demo.test}')`, [webId, projectId, makeSiteKey(projectId, webId)]);
  await sql.query(`insert into properties (id, project_id, kind, name, site_key, bundle_id, app_store_id) values ($1, $2, 'ios', 'Demo iOS', $3, 'test.demo.app', '1234567890')`, [iosId, projectId, makeSiteKey(projectId, iosId)]);

  const SOURCES: [{ channel: Channel; source: string; referrer: string | null; campaign: string | null; medium: string | null }, number][] = [
    [{ channel: "direct", source: "Direct", referrer: null, campaign: null, medium: null }, 30],
    [{ channel: "search", source: "Google", referrer: "google.com", campaign: null, medium: "organic" }, 25],
    [{ channel: "social", source: "Reddit", referrer: "reddit.com", campaign: null, medium: null }, 10],
    [{ channel: "referral", source: "Hacker News", referrer: "news.ycombinator.com", campaign: null, medium: null }, 8],
    [{ channel: "ai", source: "ChatGPT", referrer: "chatgpt.com", campaign: null, medium: null }, 7],
    [{ channel: "email", source: "Newsletter", referrer: null, campaign: "december", medium: "email" }, 5],
    [{ channel: "social", source: "X", referrer: "x.com", campaign: null, medium: null }, 5],
  ];
  const PAGES = ["/", "/pricing", "/features", "/blog/reading-habits", "/blog/best-book-apps", "/download"];
  const COUNTRIES: [string, number][] = [["US", 35], ["PL", 15], ["DE", 10], ["GB", 10], ["CA", 5], ["FR", 5], ["IN", 8], ["BR", 4]];
  const now = Date.now();
  const events: StoredEvent[] = [];
  const payments: NormalizedPayment[] = [];
  let visitors = 0;

  for (let day = 29; day >= 0; day--) {
    const base = now - day * 86400_000;
    const n = Math.round(40 + rnd() * 30 + (29 - day) * 1.5);
    for (let i = 0; i < n; i++) {
      visitors++;
      const t0 = base - Math.floor(rnd() * 86400_000 * 0.95);
      if (t0 > now) continue;
      const src = weighted(SOURCES);
      const country = weighted(COUNTRIES);
      const mobile = rnd() < 0.55;
      const visitor = (await hash64(`seed|${visitors}`)).toString();
      const session = (await hash64(`seed-s|${visitors}`)).toString();
      const pages = 1 + Math.floor(rnd() * 4);
      let t = t0;
      const landing = src.channel === "search" || src.channel === "ai" ? pick(PAGES.slice(2, 5)) : pick(PAGES.slice(0, 3));
      const base_ev = {
        project_id: projectId, property_id: webId, platform: "web" as const, visitor_id: visitor, session_id: session, user_id: null,
        channel: src.channel, source: src.source, referrer: src.referrer, medium: src.medium, campaign: src.campaign, content: null, term: null,
        country, region: null, city: null, browser: mobile ? "Safari" : pick(["Chrome", "Safari", "Firefox", "Edge"]), os: mobile ? "iOS" : pick(["macOS", "Windows"]),
        os_version: null, device: mobile ? "mobile" : "desktop", app_version: null, locale: "en-US", scroll_pct: null,
      };
      for (let pg = 0; pg < pages; pg++) {
        const path = pg === 0 ? landing : pick(PAGES);
        events.push({ ...base_ev, ts: t, name: "pageview", path, is_entry: pg === 0, duration_ms: null, props: null });
        const stay = 5000 + Math.floor(rnd() * 90000);
        events.push({ ...base_ev, ts: t + stay, name: "$leave", path, is_entry: false, duration_ms: stay, scroll_pct: Math.floor(rnd() * 100), props: null });
        t += stay + 1000;
      }
      if (rnd() < 0.08) {
        events.push({ ...base_ev, ts: t, name: "$outbound", path: "/download", is_entry: false, duration_ms: null, props: { url: "apps.apple.com/app/id1234567890", ct: "site-download" } });
      }
      if (rnd() < 0.03) {
        events.push({ ...base_ev, ts: t, name: "$error", path: "/pricing", is_entry: false, duration_ms: null, props: { message: "TypeError: Cannot read properties of undefined (reading 'price')", source: "/assets/app.js", fingerprint: "pricing-undefined" } });
      }
      // ~3% buy (more from HN and newsletter)
      const buyChance = src.source === "Hacker News" || src.source === "Newsletter" ? 0.09 : src.channel === "ai" ? 0.06 : 0.025;
      if (rnd() < buyChance) {
        const yearly = rnd() < 0.3;
        const amount = yearly ? 39 : 4.99;
        const when = t + 60_000;
        if (when > now) continue;
        events.push({ ...base_ev, ts: when - 30_000, name: "checkout_started", path: "/pricing", is_entry: false, duration_ms: null, props: { plan: yearly ? "yearly" : "monthly" } });
        const sub = `sub_seed_${visitors}`;
        payments.push({
          provider: "stripe", provider_txn_id: `inv:seed_${visitors}`, original_txn_id: null, provider_customer_id: `cus_seed_${visitors}`,
          kind: "new", product_id: yearly ? "pro_yearly" : "pro_monthly", plan_interval: yearly ? "year" : "month",
          gross: amount, fees: Math.round(amount * 0.029 * 100) / 100 + 0.3, net: null, currency: "USD", usd_gross: amount, usd_net: null,
          country, platform: "web", store: "stripe", environment: "production", occurred_at: when,
          visitor_id: visitor, user_id: null, install_id: null, raw_type: "invoice.paid",
        });
        await upsertSubscription(sql, projectId, {
          provider: "stripe", provider_subscription_id: sub, provider_customer_id: `cus_seed_${visitors}`, product_id: yearly ? "pro_yearly" : "pro_monthly",
          status: rnd() < 0.1 ? "canceled" : "active", mrr_usd: yearly ? 39 / 12 : 4.99, currency: "USD", amount, interval: yearly ? "year" : "month",
          started_at: when, current_period_end: when + (yearly ? 365 : 30) * 86400_000, canceled_at: null, will_renew: true, environment: "production",
          visitor_id: visitor, user_id: null,
        } as any);
      }
    }
  }

  // a few app installs with in-app purchases (RevenueCat-shaped)
  for (let i = 0; i < 60; i++) {
    const installId = `seed-install-${i}`;
    const visitor = (await hash64(`app:${projectId}:${installId}`)).toString();
    const t = now - Math.floor(rnd() * 25 * 86400_000);
    const ads = rnd() < 0.3;
    const ev = {
      project_id: projectId, property_id: iosId, platform: "ios" as const, visitor_id: visitor, session_id: (await hash64(`s|${installId}`)).toString(),
      user_id: null, channel: (ads ? "search_ads" : "app_store") as Channel, source: ads ? "Apple Search Ads" : "App Store", referrer: null, medium: ads ? "cpc" : null,
      campaign: ads ? "1001" : null, content: null, term: null, country: weighted(COUNTRIES), region: null, city: null, browser: null, os: "iOS", os_version: "26.1",
      device: "mobile", app_version: "2.3", locale: "en_US", scroll_pct: null, duration_ms: null,
    };
    events.push({ ...ev, ts: t, name: "$open", path: "", is_entry: true, props: null });
    events.push({ ...ev, ts: t + 5000, name: "screen", path: "Library", is_entry: false, props: null });
    if (rnd() < 0.4) events.push({ ...ev, ts: t + 20000, name: "bookAdded", path: "Library", is_entry: false, props: { source: pick(["scan", "search"]) } });
    if (rnd() < 0.12) {
      payments.push({
        provider: "revenuecat", provider_txn_id: `rc_seed_${i}`, original_txn_id: `rc_seed_${i}`, provider_customer_id: `$RCAnonymousID:${i}`,
        kind: "new", product_id: "bookworm_pro_monthly", plan_interval: "month", gross: 2.99, fees: null, net: 2.54, currency: "USD", usd_gross: 2.99, usd_net: 2.54,
        country: ev.country, platform: "ios", store: "app_store", environment: "production", occurred_at: t + 60_000,
        visitor_id: null, user_id: null, install_id: installId, raw_type: "INITIAL_PURCHASE",
      });
    }
  }

  events.sort((a, b) => a.ts - b.ts);
  for (let i = 0; i < events.length; i += 1000) await writeBatch(sql, events.slice(i, i + 1000));
  for (const p of payments) await recordPayment(sql, projectId, null, p);
  console.log(`Demo project ${projectId}: ${events.length} events, ${payments.length} payments, owner ${email}`);
  console.log(`Sign in locally with the dev header x-dev-user: ${email}`);
} finally {
  await sql.close();
}
