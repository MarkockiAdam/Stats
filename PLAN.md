# Stats: one dashboard for every project, built around revenue

Working name: **Stats**. Personal tool first, product later.

## The one question it answers

> Across all my projects, what made me money, where did that money come from, and what is leaking it?

Everything on the screen should help answer that. Visitors, funnels, journeys, uptime and errors all matter because of how they affect revenue.

## Decisions so far (2026-12-08)

| Decision | Choice | Why |
|---|---|---|
| Payment providers, first | **Stripe** (web) and **RevenueCat** (mobile apps) | What you use today; Stripe is also the most common for the public |
| More providers later | Every provider is a plug-in **connector** behind one interface (section 3) | Adding Lemon Squeezy, Paddle, Polar, App Store direct etc. is one new file, not a redesign |
| Hosting | **$0 a month, no custom domain**: one Cloudflare Worker on the **free** plan at `stats.<you>.workers.dev` (ingest, webhooks, cron, API, project rooms, dashboard as a React single-page app) + **Neon** free Postgres + **Firebase Auth** free (login only). No credit card anywhere; every limit is a hard cap, never a bill | Passion project: it should cost nothing until it's worth paying for |
| Event storage | **Postgres (Neon) now**, written **once an hour** in batches from each project room so the database sleeps; raw events kept 13 months, rollups forever; monthly backups to your Mac. **ClickHouse only if it goes public** | Fits Neon's free 1 GB and 100 compute-hours |
| First test project | **BookWorm**: iOS app (`/Volumes/T9/BookWorm Project/BookWorm `) + website ilovebookworm.com (`/Volumes/T9/BookWorm Project/BookWorm-Website`) | Real traffic, real App Store campaigns and real RevenueCat purchases (see "First test project" below) |
| Stripe test | A later project that sells through Stripe | BookWorm has no Stripe; until then, Stripe is tested with Stripe test mode |
| Stats sign-in | The Stats dashboard itself **has accounts**: **Firebase Authentication** with Google, Sign in with Apple (required by Apple next to Google in the Apple apps) and email link. Firebase is used for login only, not Firestore: the server checks the Firebase ID token and keeps users in Postgres, keyed by Firebase uid. Each account owns a workspace; teammates and roles come in Phase 7. The macOS menu bar app and iOS widget sign in with the same account. | It's a management tool with private revenue data, and it will be multi-user when public |
| App identity (tracked apps) | Your tracked apps have **no sign-in** today. The **install** is the person: a Stats install id, linked to RevenueCat's anonymous app user id | Works now; `identify()` slots in unchanged if you add sign-in later |

### First test project: BookWorm (what's already there)

| | Today | What Stats does with it |
|---|---|---|
| App | iOS only (iPhone), SwiftUI, free; RevenueCat **tip jar** with **consumable** tips (no subscriptions, no entitlements); no sign-in | Revenue = tips. Per install via RevenueCat webhooks + `stats_install_id`. MRR and churn don't apply; tip revenue, tippers, revenue per install by source do |
| App analytics | PostHog, behind `AnalyticsService` / `AnalyticsEvent` (typed events) | Add Stats as a second sink in `AnalyticsService` so both run side by side until Stats is trusted |
| Website | ilovebookworm.com: static HTML built by `build.py`, GitHub Pages, 25 languages, guides and SEO pages; PostHog snippet in `src/layout.html` | Add the Stats script tag next to PostHog in `src/layout.html`; one rebuild covers every page and language |
| Web → App Store | Every App Store link already has `pt=128353732&ct=web-<page>` | Already done. Stats pulls App Store Connect campaign reports and shows downloads and proceeds per page next to that page's web traffic, so you see **which guide or SEO page earns installs and tips** |

This makes BookWorm a good first test of the main idea: page → App Store campaign → install → tip.

---

## 1. Shape of the product

### Hierarchy

```
Workspace (you)
└── Project            e.g. "Quillbook" (one business: shared revenue, one P&L)
    ├── Properties     the places users show up
    │   ├── Website        (web script)
    │   ├── iOS app        (Swift package)
    │   ├── macOS app      (same Swift package)
    │   ├── Android app    (Kotlin SDK)
    │   └── API / backend  (server SDK or HTTP)
    ├── Revenue sources  Stripe account, RevenueCat project, App Store app, Play app, Lemon Squeezy…
    └── Monitors         uptime checks for site, API, status page
```

A **project** is the unit you think in: "how is Quillbook doing", not "how is quillbook.com doing". Revenue belongs to the project. Usage belongs to a property. Every report can be filtered by platform.

### Screens

| Screen | What it shows | Answers |
|---|---|---|
| **Portfolio** (home) | One row per project: revenue today/30d, MRR, change, active users, visitors, conversion, uptime dot, new errors, sparkline. Totals at the top. | "How is everything doing?" |
| **Project overview** | Visitors/active users and revenue on one chart; top sources, pages/screens, countries, devices, **each with its revenue column** | "What happened this period?" |
| **Revenue** | MRR, new / renewal / expansion / churn / refunds, net vs gross (after Apple/Google/Stripe fees), by platform, product, country | "How is the money moving?" |
| **Attribution** | Source → visitors → signups → payers → revenue → LTV, per channel / campaign / referrer / landing page, first-touch or last-touch | "Which link paid me?" |
| **Realtime** | Who is online now per project, live event feed, **live payment feed with the source behind each payment** | "What is happening right now?" |
| **Funnels** | Step conversion, ending in a payment step, split by source and platform | "Where do people drop off before paying?" |
| **Journeys** | One person's timeline: first referrer → pages/screens → signup → payments → renewals | "What path does a paying user take?" |
| **Retention** | Cohorts by first-touch source and platform; revenue retention, not just user retention | "Which channels bring users who stay and keep paying?" |
| **Health** | Uptime, incidents, errors grouped, web vitals, app crashes | "What is costing me money?" |
| **Alerts** | Payment received, revenue drop, traffic spike, site down, new error | "Tell me without me looking" |

---

## 2. The core: identity and attribution

Attribution is a join between two worlds: **events** (anonymous, high volume) and **payments** (identified, low volume). The hard part is the bridge between them.

### The identity graph

```
anon id (web visitor / app install)
      │  identify(userId) at signup/login            ← the main bridge
      ▼
user id (your app's account)
      │  customer id stored by the payment provider  ← metadata / appUserID / appAccountToken
      ▼
payment (Stripe charge, RevenueCat transaction, App Store transaction…)
```

Tables (conceptually):

- `identities`: project, anon_id, user_id, first_seen, **first_touch** (source, medium, campaign, referrer, landing page, platform), **last_touch_before_signup**
- `customers`: project, provider, provider_customer_id, user_id or anon_id
- `payments`: one row per money movement (see section 3)

Resolution for every payment: `payment → provider customer → user_id → identities.first_touch`. If there is no user, fall back to the anon id passed in checkout metadata, then to "unattributed". Show unattributed revenue openly. Hiding it makes the numbers look better than they are.

### Why accounts are the bridge (important design decision)

Cookieless web tracking uses a visitor hash that **changes every day**. If someone arrives from Hacker News on Monday and pays on Wednesday, the hashes do not match, so first-touch is lost.

Three ways around that, used together:

1. **Capture at signup.** When a user signs up, `identify(userId)` binds the *current* session's source to the user permanently. This is first-party data about your own customer, held in your own system. It survives across days, devices and platforms.
2. **Capture at checkout.** Pass the visitor id and session source into checkout metadata (Stripe `client_reference_id` / `metadata`, Lemon Squeezy custom data). This covers purchases with no account.
3. **Optional persistent mode per property.** A first-party id in localStorage for multi-day web attribution without an account. Off by default, since in the EU it needs consent. It is your site, so it is your call.

### Apps

| Platform | Per-user attribution | Aggregated attribution |
|---|---|---|
| iOS / macOS | Keychain install id (stable). Login → `identify` links web visitor to app user. **AdServices token** gives Apple Search Ads attribution per install, no ATT prompt. RevenueCat `appUserID` or StoreKit `appAccountToken` = your user id, so every renewal maps back. | **App Store Connect campaign links** (`pt` / `ct`): downloads, sessions and proceeds per campaign, pulled via the App Store Connect Analytics Reports API. Put `ct=web-<source>` on every App Store link on your sites. |
| Android | **Play Install Referrer API** returns the referrer string per install, so UTM tags from your site survive the install. This is deterministic. | Play Console reports |

Honest limit: on iOS, a *fresh* install from a website cannot be tied to that web visitor without an account or fingerprinting (no fingerprinting). Accounts cover it per user. Campaign links cover it in aggregate. Show both, and label which is which.

### Apps without sign-in (your case today)

The **install** stands in for the person:

1. The Swift SDK creates a random **install id** on first launch and keeps it in the Keychain (it survives app updates and, on iOS, usually a reinstall).
2. RevenueCat keeps its own **anonymous app user id** (`$RCAnonymousID:…`). Leave it alone; changing RevenueCat's id without accounts makes restores messy.
3. One line links the two: the SDK sets a RevenueCat subscriber attribute `stats_install_id`, and sends RevenueCat's `appUserID` to Stats. RevenueCat webhooks carry both, so every purchase, renewal, refund and cancellation lands on the right install.
4. The install's **first touch** is recorded on first launch: Apple Search Ads campaign (AdServices token) if there is one, otherwise "App Store (organic or campaign)". App Store Connect `ct` campaign reports add the aggregated split by source.

What you get: revenue, MRR, renewals, churn and LTV per app, per country, per app version, per Search Ads campaign, and per App Store campaign (aggregated); funnels and retention inside the app; paths of paying installs.

What you don't get yet: "this person read the blog post on the web, then subscribed in the app". That needs sign-in, or the app being opened from a link on your site (a Universal Link can carry the web visitor id when the app is already installed). When you add sign-in, `identify(userId)` merges the install into the user and the web history joins up, with no change to the rest of the design.

### Attribution models

- **First touch** (default): what brought them in the first time.
- **Last non-direct touch before signup or first payment**: what convinced them.
- Toggle between the two. Skip multi-touch models: with indie data volumes they are noise.

### The metrics that make it worth building

- Revenue, payers, conversion rate **per source** (e.g. Hacker News: 5,888 visitors, 41 payers, $1,240)
- **LTV per source**: subscriptions renew, so "X brought users worth $40 each over 6 months" matters more than first checkout
- Revenue per visitor per source, which lets you compare channels of very different sizes
- Time to first payment per source
- Refund and churn rate per source (some channels bring tire-kickers)

---

## 3. Revenue data

### One normalized `payments` table

```
project_id, provider, provider_txn_id (unique), provider_customer_id,
user_id?, anon_id?, kind (new | renewal | upgrade | downgrade | one_time | refund | chargeback | trial_start | trial_convert),
product_id, plan_interval, gross, fees, net, currency, usd_gross, usd_net, fx_rate,
country, platform (web | ios | macos | android), occurred_at, raw (json)
```

Plus a `subscriptions` table (status, current price, period end) for MRR and churn.

### Connector interface (so any provider can be added later)

Every payment provider implements the same small contract, and nothing else in the app knows provider details:

```ts
interface RevenueConnector {
  id: "stripe" | "revenuecat" | "lemonsqueezy" | "paddle" | "appstore" | ...;
  connect(credentials): Promise<ConnectionCheck>;          // validate key, register webhook if the API allows
  verifyWebhook(request): Promise<boolean>;                // signature check
  parseWebhook(body): NormalizedPayment[];                 // → rows of the payments table
  backfill(since: Date): AsyncIterable<NormalizedPayment>; // import history on connect
  reconcile(days: number): AsyncIterable<NormalizedPayment>; // nightly re-read, fixes drift
  identityHints(payment): { userId?, anonId?, customerId } // how to find who paid
}
```

A shared test kit replays recorded webhook fixtures through each connector and checks the normalized output, so a new connector is "done" when its fixtures pass.

### Connectors, in priority order

1. **Stripe**: webhooks for live data plus a backfill through the API. Read `client_reference_id` / `metadata` for ids.
2. **RevenueCat**: one integration covers App Store and Play subscriptions, with `appUserID` = your user id. If an app does not use RevenueCat, use **App Store Server Notifications V2 + App Store Server API** directly.
3. **App Store Connect API**: sales, proceeds, downloads, campaign reports (aggregated, daily).
4. Lemon Squeezy / Paddle / Polar, whichever you actually use.
5. **Manual API**: `stats.revenue({ amount, currency, userId })` for anything else.

### Trust rules (money numbers have to be right)

- Dedupe on `provider_txn_id`; webhooks retry and arrive out of order.
- A nightly reconcile job re-reads the last 7 days from each provider and fixes drift.
- Daily FX rates (ECB) stored per payment, so history never changes when rates move.
- Show **net** (after Apple's 15/30%, Google's cut, Stripe fees) next to gross.
- Refunds are negative rows linked to the original payment, attributed to the same source.

---

## 4. Usage data

### Events

```
project_id, property_id, platform, ts, name (pageview | screen | custom…), anon_id, session_id, user_id?,
path_or_screen, referrer_domain, utm_source/medium/campaign/content/term, ai_source?,
country, region, city, browser, os, os_version, device_type, app_version, locale,
props Map(String,String), duration_ms?, scroll_pct?
```

- **Web script** (~2–3 KB): pageviews incl. SPA route changes, outbound links, downloads, custom events, `identify`, optional vitals and errors. Deferred, sent with `sendBeacon`.
- **Swift package** (iOS, macOS, later watchOS, visionOS): sessions from foreground/background, screen views (SwiftUI modifier `.trackScreen("Paywall")`), events, `identify`, AdServices token, MetricKit crash and hang reports. Batched, persisted offline, sent on background.
- **Kotlin SDK**: the same, plus Play Install Referrer.
- **Server SDK / HTTP**: events from your backend (signup completed, etc.), which ad blockers cannot drop.

### Derived usage metrics

Visitors, sessions, bounce, time on page (web); DAU/WAU/MAU, sessions per user, version adoption (apps); retention cohorts (both).

### AI traffic

- Referrals from ChatGPT, Perplexity, Claude, Gemini, Copilot: classified from referrer and `utm_source`.
- **AI crawlers do not run JavaScript**, so the script never sees them. Count them with a tiny middleware / Cloudflare Worker snippet that reports crawler user agents server-side.

---

## 5. Health: the leaks

- **Uptime**: HTTP checks every 1–5 min from Cloudflare cron (add a second region later), incidents, response time, public status page per project.
- **Errors (web)**: `window.onerror` + `unhandledrejection`, grouped by normalized message + top frame, with page, browser, count, first/last seen. Source maps later.
- **Crashes (apps)**: MetricKit (`MXCrashDiagnostic`, hangs) gives daily crash reports for free. Full symbolication is a product of its own, so keep Crashlytics/Sentry if you already use them and only show counts here.
- **Web vitals**: LCP, INP, CLS at p75 by page and device.
- **Revenue link**: show errors and downtime next to the revenue line, e.g. "checkout page error rate up, conversion down 30%". This is where "leaks" stops being a slogan.

---

## 6. Architecture

Moved to **[ARCHITECTURE.md](ARCHITECTURE.md)**: every service, every data flow (visit, App Store click, in-app event, tip/payment, dashboard, uptime), database tables, code layout, environments, and the accounts you need to create.

Short version, all free: one Cloudflare Worker on `workers.dev` runs everything (ingest, webhooks, cron, API, a project room per project that buffers events and powers the live view, and the dashboard). Neon is the Postgres database, written to once an hour. Firebase Auth handles sign-in.

---

## 7. Phases (revenue first)

Each phase ends with something you use on your real projects.

### Phase 0: Foundations (week 1)
- Repo layout: `ingest/` (Worker), `app/` (dashboard + API), `sdk/web`, `sdk/swift`, `sdk/kotlin`, `infra/` (compose)
- `git init`; monorepo layout from ARCHITECTURE.md section 11
- Neon Postgres schemas (events behind the `EventStore` interface, monthly partitions); workspace → project → property model
- Firebase sign-in on a bare dashboard shell
- Project room (Durable Object): event buffer, hourly flush to Postgres, online now, daily salt
- Seed tool with fake traffic, so screens can be built before real data arrives
- Ingest Worker: validation, geo, UA parse, bot filter, daily-salt visitor hash, `identify`
- Web script: pageviews, SPA routes, UTM capture, custom events, `identify`, `getVisitorId()` for checkout
- **Done when:** ilovebookworm.com sends pageviews (once you add the script tag) and a basic page shows visitors, sources, pages and who is online now.

### Phase 1: Money meets traffic (week 2), the core
- Stripe connector: webhooks + backfill + nightly reconcile, FX, net vs gross, refunds
- Checkout helper: `client_reference_id` / `metadata` = visitor id + session source
- Identity graph: `identify` → `identities.first_touch`; payment resolution chain
- Screens: **Revenue by source** table (first / last touch), payments feed with the source of each payment, revenue line on the overview chart, unattributed share shown openly
- **Done when:** for a real Stripe payment you can see the referrer and landing page that led to it.

### Phase 2: Apps (weeks 3–4)
- Swift package for iOS + macOS: sessions, screens, events, identify, offline queue, AdServices token
- Kotlin SDK: same + Play Install Referrer
- RevenueCat connector (or App Store Server Notifications V2 for apps without RevenueCat), linked to installs through the `stats_install_id` subscriber attribute
- Universal Link helper: links from your site to the app carry the web visitor id, so already-installed users join up
- App Store Connect API: daily downloads, proceeds, campaign (`ct`) reports
- `ct=` campaign tagging helper for App Store links on your sites
- App metrics: DAU/WAU/MAU, sessions, versions
- **Done when:** an in-app subscription renewal shows up with its first-touch source, and App Store campaign proceeds show next to web sources.

### Phase 3: The portfolio dashboard (week 5)
- Portfolio home across all projects, totals, sparklines, sort by revenue
- Project overview with platform filter (web / iOS / macOS / Android), date ranges, comparison period, filters on any dimension
- Revenue screen: MRR, new / renewal / churn / refunds, net vs gross, by platform and product
- Realtime: online now per project, live events, **live payments with their source**
- **Done when:** this is the first tab you open every morning.

### Phase 4: Why money moves (weeks 6–7)
- Goals (event or page) and funnels with a "paid" step, split by source and platform
- Journeys: timeline per user / visitor from first referrer to payments and renewals; "paths of paying users"
- Retention cohorts by first-touch source, user retention and **revenue retention**
- LTV per source, time to first payment, refund/churn per source
- **Done when:** you can say which channel brings the best customers, not just the most.

### Phase 5: Leaks (weeks 8–9)
- Uptime monitors, incidents, status page per project
- Web errors (grouped), MetricKit crash/hang counts, web vitals
- AI traffic: referrals + crawler middleware
- Alerts: payment received, revenue below normal, traffic spike, down/up, new error group, to Telegram / Discord / Slack webhook (all free); email later, since it needs a domain
- Health next to revenue on the overview chart (incidents as markers)
- **Done when:** you hear about an outage or broken checkout before a user emails.

### Phase 6: Ask it, and see it everywhere (week 10)
- Query API → **MCP server** (Claude, Cursor), so you ask Claude with your existing subscription. In-app Ask AI only later, since its AI calls would cost money
- **macOS menu bar app**: online now and today's revenue across projects, payment notifications
- **iOS widget**: today's revenue and MRR
- Public share links for a project dashboard
- **Done when:** "which source made the most money last month across all apps?" gets a correct answer from Claude.

### Phase 7: Productize (later, only if you decide to sell)
- Multi-tenant hardening, roles, API keys, rate limits, quotas
- Billing (Stripe) for your own customers, eaten by your own attribution
- More connectors (Paddle, Lemon Squeezy, Polar, Shopify), Plausible import
- Proxy docs, privacy policy, DPA, subprocessors, EU data region
- Landing page, docs, onboarding that shows the first event and the first attributed payment live
- Move to paid tiers as needed: Workers Paid, Queues, R2 archive, ClickHouse for events

Estimated: **~10 weeks** of focused work for phases 0–6 with Claude doing most of the typing; phase 7 another 1–2 months.

---

## 8. Risks and decisions

| Risk | Mitigation |
|---|---|
| Wrong money numbers kill trust | Dedupe, reconcile nightly, show net/gross, show unattributed |
| Multi-day web attribution lost by daily hash | Capture at signup and checkout; optional persistent mode |
| iOS web → install can't be linked per user | Accounts + ASA token per user; `ct` campaigns in aggregate; label clearly |
| Ad blockers hide 10–30% of web visitors | First-party proxy; server-side key events |
| Scope creep (crash symbolication, session replay, heatmaps) | Out of scope. Link out to Sentry/Crashlytics |
| App Store privacy labels | Declare usage data + identifiers as "not linked to identity, not used for tracking" unless you `identify` with account ids, then "linked" |

## 9. Open questions

1. ~~Payment providers~~ → Stripe + RevenueCat, connector interface for the rest.
2. ~~First test project~~ → BookWorm (app + ilovebookworm.com).
3. ~~Sign-in~~ → no sign-in today; installs are the unit, linked to RevenueCat anonymous ids.
4. ~~Hosting~~ → $0: Cloudflare Workers Free on workers.dev + Neon Free + Firebase Auth Spark. No domain.
