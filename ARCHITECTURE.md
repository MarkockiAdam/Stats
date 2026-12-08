# Stats: how it works, end to end ($0 edition)

The infrastructure and the path every piece of data takes. Companion to [PLAN.md](PLAN.md) (what to build and in what order).

**Goal: Stats runs for $0 a month, with no custom domain**, for as long as it is a passion project. Every service used has a free tier with a **hard limit**: when a limit is hit, that service pauses until the day or month resets. It never sends a bill. Nothing here needs a credit card.

Updated 2026-12-08. Free-tier numbers were checked against Cloudflare's and Neon's docs that day; they change, so re-check at sign-up.

---

## 1. The whole picture

```
        ┌──────────────────────────── YOUR PROJECTS ─────────────────────────────┐
        │ ilovebookworm.com          BookWorm iOS app          later: Mac, Android│
        │ (Stats web script)         (Stats Swift SDK)                            │
        └───────────┬───────────────────────┬────────────────────────────────────┘
                    │ events                 │ events, batched
                    ▼                        ▼
 ┌────────────── CLOUDFLARE, FREE PLAN: one Worker at stats.<you>.workers.dev ─────────────┐
 │                                                                                          │
 │   /e  ingest ──────────► Project room (Durable Object, one per project)                  │
 │   validate · bot filter    • buffers new events (in its own small SQLite database)       │
 │   geo · visitor hash       • who is online now, live feed over WebSocket                 │
 │                            • today's secret salt, open sessions                          │
 │                            • latest uptime results                                       │
 │                            • every hour: writes the buffer to Postgres in ONE batch      │
 │                                                    │                                     │
 │   /hooks/<provider>  Stripe, RevenueCat webhooks ──┼──► straight into Postgres           │
 │   cron (every minute): uptime checks, hourly flush,│    (payments are rare)              │
 │        nightly reconcile and App Store reports     │                                     │
 │   /api  dashboard API + MCP, checks Firebase token │                                     │
 │   /     dashboard (React app, static files: free, don't count against limits)           │
 └────────────────────────────────────────────────────┼─────────────────────────────────────┘
                                                      ▼
                                         NEON POSTGRES, FREE PLAN
                                         events, rollups, payments, identities, config
                                         (asleep most of the time; wakes for the hourly
                                          write and when you open the dashboard)

   You: browser · Claude via MCP · later the menu bar app and widget
   Login: FIREBASE AUTH, free Spark plan (Google; Apple and email link optional)
```

Three free services, each with one job:

| Service | Job | Free limits that matter |
|---|---|---|
| **Cloudflare Workers (Free)** | Receives data and webhooks, runs scheduled jobs, live view, API, hosts the dashboard | 100,000 requests a day (static dashboard files don't count); 10 ms of CPU per request; Durable Objects with SQLite: 5 GB stored, 100,000 row writes and 5 million row reads a day |
| **Neon Postgres (Free)** | The database | 1 GB storage per project; 100 compute-hours a month per project; sleeps after 5 minutes idle |
| **Firebase Auth (Spark, free)** | Signing in to Stats | Google sign-in free; plenty for one user |

Also free and already yours: RevenueCat (free under its revenue threshold), App Store Connect API, Stripe test mode, GitHub.

---

## 2. What changed to make it free

| Before | Now | Why |
|---|---|---|
| Custom domain (`in.`, `app.`, `hooks.`) | **One free address**: `stats.<your-subdomain>.workers.dev`, with paths `/e`, `/hooks`, `/api`, `/` | No domain to buy |
| Several Workers | **One Worker** doing everything by path | Simpler; one deploy |
| Cloudflare Queues | **Buffer inside the project room** (Durable Object), written to Postgres **once an hour** | Queues' free tier allows only 10,000 operations a day, about 3,000 events. And writing once an hour lets the database **sleep**, which is what keeps Neon inside its free compute hours |
| R2 raw archive | **Dropped** for now. Backups: a `pnpm backup` command you run on your Mac saves a monthly export into `Stats/backups/` | R2 has no hard spending cap and may ask for a card |
| Hyperdrive connection pool | **Neon's serverless driver** (talks to Postgres over HTTPS) | One less moving part; fine at this size |
| Workers Paid ($5/month) | **Workers Free** | Everything above fits in Free |
| In-app "Ask AI" | **MCP only**: you ask Claude, with the subscription you already have, and Claude reads Stats | AI calls from Stats itself would cost money |
| Email alerts | **Telegram or Discord** alerts (free bots/webhooks); email later | Sending email from Workers needs a domain |

---

## 3. Data flow 1: a visit on ilovebookworm.com

1. A reader opens `ilovebookworm.com/goodreads-alternative/`.
2. The Stats script (about 2 KB, `defer`) sends a **pageview** with `sendBeacon` to `stats.<you>.workers.dev/e`: site key, URL, referrer, screen width, time zone, UTM tags. No cookie, nothing stored on the device.
3. The Worker:
   - checks the site key and that the page's domain belongs to that site;
   - drops bots (bot user agents, headless browsers);
   - reads **country, region and city** from Cloudflare's request data (free);
   - turns the user agent into browser, OS and device with a **small** parser (the free plan allows 10 ms of CPU per request, so no heavy libraries);
   - passes the event to the project's **room**.
4. The **room**:
   - computes the **visitor id**: `hash(today's salt + site + IP + user agent)`; IP and user agent are then thrown away;
   - finds or starts the **session** (same visitor within 30 minutes) and, for a new session, records its source: search, social, AI assistant, referral, direct, campaign;
   - pushes the event to any open dashboard **instantly**;
   - adds it to its **buffer**. To save free row writes, the buffer is held in memory and saved to the room's SQLite as one row every 10 seconds, so a restart loses at most a few seconds.
5. **Every hour**, the room writes the whole buffer into Postgres's `events` table in one batch, updates the **rollups** (hourly counts per page, source, country, device) in the same visit, and clears the buffer.
6. The dashboard shows Postgres data plus whatever is still in the buffer, so numbers are always current even though Postgres is updated hourly.

**Ad blockers (optional, still free):** ilovebookworm.com's DNS is already on Cloudflare's free plan, but the site is served straight from GitHub Pages (proxy off). If you switch the proxy on, a free Worker route `ilovebookworm.com/_s/*` can serve the script and collect events from your own domain, which blockers leave alone. That's a setting in your Cloudflare dashboard; nothing in BookWorm's code changes.

---

## 4. Data flow 2: the reader taps "Download on the App Store"

1. The link already carries `ct=web-goodreads-alternative`. The script records an **outbound click** with that campaign, so you see App Store clicks per page.
2. Apple takes over: App Store page → install. Apple doesn't tell the site or the app who installed.
3. Apple counts installs and proceeds **per campaign** in App Store Connect.
4. A **nightly** job pulls App Store Connect reports with your App Store Connect API key (free):
   - **Analytics Reports API**: impressions, page views, downloads and sessions by campaign (`ct`) and source;
   - **Sales and Trends**: units and proceeds per day and country.
5. Stats lines them up: **visitors → App Store clicks → downloads → proceeds**, for each page.

Honest limits: Apple's reports arrive **one to two days late**, and Apple hides very small numbers for privacy. Aggregated only, never per person. Report files are small for one app, so parsing them fits the 10 ms CPU rule; if one ever doesn't, the job splits it across runs.

---

## 5. Data flow 3: inside the BookWorm app

1. First launch: the **Stats Swift SDK** creates a random **install id** and keeps it in the Keychain.
2. It reads the **AdServices token** once; Stats asks Apple whether the install came from an Apple Search Ads campaign (free API).
3. It sets a RevenueCat subscriber attribute: `stats_install_id`.
4. BookWorm already has a typed event list (`AnalyticsEvent`) behind `AnalyticsService`. Stats would be a **second destination** next to PostHog, so both run side by side until you trust Stats.
5. The SDK queues events in a small file and sends them **in batches** (every ~30 s, or when the app goes to the background). One request carries many events, which saves the free daily request budget.
6. Sessions come from foreground and background.
7. Same `/e/batch` path, same room, same tables; `platform = ios`.

The tip funnel comes for free: `tipJarOpened → tipAttempted → tipSucceeded`, split by source, app version and country.

(Every change inside BookWorm is yours to make, or mine only when you ask.)

---

## 6. Data flow 4: someone sends a tip

1. The reader buys a tip. Apple charges them; RevenueCat records it.
2. RevenueCat sends a **webhook** (`NON_RENEWING_PURCHASE`, since tips are consumables) to `stats.<you>.workers.dev/hooks/revenuecat/<connection-id>`, with an authorization header only Stats knows.
3. The Worker checks the header and writes the raw webhook and the normalized **payment** straight into Postgres. Payments are rare, so waking the database for them is fine. If Postgres can't be reached, the Worker answers with an error and **RevenueCat retries later**, so nothing is lost.
4. The **RevenueCat connector**:
   - turns the webhook into a payment row: product, price, currency, store, country, time;
   - skips it if that transaction id already exists;
   - converts to USD with that day's rate (free exchange-rate source, e.g. the European Central Bank's daily file) and estimates **net** after Apple's cut;
   - finds who paid: `stats_install_id` → the install → its **first touch**.
5. The room pushes "Tip received: $2.99, BookWorm, Poland" to any open dashboard and sends a Telegram/Discord alert if you set one up.
6. **Nightly reconcile** re-reads recent transactions from RevenueCat's API and fixes anything a webhook missed.

Stripe follows the same shape: Stripe webhook → signature check → Postgres → Stripe connector, matched through the visitor id passed into checkout. Developed against Stripe **test mode**, which is free.

---

## 7. Data flow 5: you open the dashboard

1. You open `stats.<you>.workers.dev` and press **Continue with Google** (Firebase Auth). The workers.dev address is added to Firebase's list of allowed domains once.
2. Firebase gives the browser an **ID token** (a signed pass that refreshes itself).
3. Every API call sends it. The Worker checks the signature against Google's public keys and loads your workspace.
4. Neon wakes up (about half a second the first time), answers, and goes back to sleep 5 minutes after you stop.
5. Every report queries the `events` table directly (fast enough at this scale; the room flushes its buffer first, so numbers are current). Funnels, journeys and retention read the same table. Revenue reads `payments` joined to `identities`.
6. The **Realtime** tab opens a WebSocket to the project room. Rooms use Cloudflare's "hibernation" mode, so an open but quiet dashboard costs almost nothing.
7. **Claude via MCP** uses the same API with an API key you create in Stats settings.

---

## 8. Data flow 6: uptime and alerts

1. One **cron trigger runs every minute** (the free plan allows a few). It checks each monitor, e.g. `https://ilovebookworm.com`: status code, response time, optional keyword. Waiting for a response doesn't count as CPU time, so this fits the free plan.
2. Results go into the project **room**, not Postgres, and are written to Postgres with the hourly flush (as hourly averages plus every failure). This keeps the database asleep.
3. Two failures in a row open an **incident**; one success closes it.
4. Alerts: site down or back up, tip/payment received, traffic spike, new error type → **Telegram or Discord** (free).

---

## 9. Free-tier budget: how much room there is

| Limit | What uses it | Rough capacity |
|---|---|---|
| Workers: **100,000 requests a day** | 1 per web pageview or event; 1 per app batch; dashboard API calls; webhooks; cron | About **60,000–80,000 web pageviews a day** after everything else. Far above a small app's site |
| Workers: **10 ms CPU per request** | Ingest parsing, hashing | Kept small on purpose; heavy work happens in SQL inside Postgres |
| Durable Objects: **100,000 row writes a day** | Buffer saves (1 row every 10 s per busy room ≈ 8,640 a day), sessions, salt | Comfortable for several projects |
| Neon: **100 compute-hours a month** (per project) | Hourly flush (≈ 6–7 minutes awake each hour, including the 5-minute idle wait) + dashboard use | Roughly **25–40 of 100**, depending on how often you open the dashboard |
| Neon: **1 GB storage** | Events (biggest), rollups, payments | Raw events kept **13 months**, rollups forever. Lean event rows (≈ 150–250 bytes with indexes) → about **4–6 million events** fit. A settings page shows how full it is |

**What happens at a limit (no bill, ever):**
- Worker requests used up: new events are dropped until midnight UTC. The script fails silently; your websites and apps are never affected.
- Neon compute or storage used up: Neon pauses the database until next month. Rooms keep buffering (they have 5 GB) and catch up when it's back; RevenueCat and Stripe keep retrying webhooks for days.
- Stats shows a warning on the dashboard and sends an alert at 80% of any limit.

When Stats outgrows free (more projects, public users), the upgrade path is: Workers Paid ($5) → Queues and R2 → ClickHouse for events.

---

## 10. Database (Neon Postgres)

| Table | What's in it | Size |
|---|---|---|
| `users`, `workspaces` | You (Firebase uid), your workspace | tiny |
| `projects`, `properties` | BookWorm → website + iOS app; site keys | tiny |
| `connections` | RevenueCat / App Store Connect / Stripe credentials, **encrypted** with a key stored as a Cloudflare secret | tiny |
| `events` | Every pageview, screen and custom event; one partition per month; partitions older than 13 months are dropped nightly | the big one |
| `rollup_hourly`, `rollup_daily` | Counts per site, page, source, country, device, platform | medium |
| `identities` | Visitor or install → first touch, last touch, user id (later) | grows with users |
| `payments`, `subscriptions` | Normalized money, one row per transaction | small |
| `webhook_log` | Raw webhooks and whether they were processed | small, kept 90 days |
| `store_reports` | App Store Connect downloads, proceeds, campaigns per day | small |
| `monitors`, `uptime_hourly`, `incidents` | Uptime | small |
| `errors` | Grouped error types with counts | small |
| `alerts`, `alert_log` | Alert rules and what was sent | small |

---

## 11. Privacy, by design

- No cookies on websites; nothing stored on the visitor's device.
- IP address and user agent are used for one calculation and thrown away, never stored or logged.
- The daily salt lives only inside the project room and is deleted 35 minutes after its day ends, so old visitor ids can't be recomputed.
- Query strings are dropped from URLs, except UTM tags.
- In apps: a random install id, not the advertising id; no tracking prompt needed.
- For you at launch time: mention Stats in BookWorm's privacy policy and update the App Store privacy label ("usage data, not linked to you, not used for tracking").

---

## 12. Code layout (inside this Stats folder)

```
Stats/
├── PLAN.md, ARCHITECTURE.md
├── worker/            the one Cloudflare Worker: /e, /hooks, /api, cron, project room (Durable Object)
├── dashboard/         React + Vite single-page app, served by the Worker as static files
├── packages/
│   ├── core/          shared types: Event, NormalizedPayment, source classification, bot list
│   ├── db/            schema and migrations (Drizzle), EventStore interface
│   ├── connectors/    revenuecat/, stripe/, appstoreconnect/ + recorded webhook samples for tests
│   └── sdk-web/       the ~2 KB tracking script
├── sdk-swift/         Swift package (iOS + macOS); its own git repo later, when apps load it from GitHub
├── tools/
│   ├── seed/          fake traffic and payments for a demo project, for building screens
│   └── backup/        `pnpm backup`: monthly export from Neon into backups/
└── backups/           your exports (kept out of git)
```

TypeScript everywhere except the Swift SDK; pnpm workspaces; Wrangler to deploy; Drizzle for the schema; Vitest for tests. Code goes in a **private GitHub repo** (free).

---

## 13. Environments and safety

| Environment | Where | Data |
|---|---|---|
| **Local** | `wrangler dev` on your Mac, a Neon **dev branch** (free, a copy of the database) | Seeded fake data |
| **Production** | Your workers.dev address + Neon main branch | Your real projects |

- RevenueCat **sandbox** purchases and Stripe **test mode** test the payment paths without real money.
- Each connector has recorded webhook samples that the tests replay.
- Secrets (Neon URL, encryption key, Firebase project id) live in Cloudflare's secret store, never in git.
- Initialize git in this folder before the first code, so every step can be undone.

---

## 14. Accounts only you can create (all free, no card)

| What | When | Notes |
|---|---|---|
| Cloudflare account (you already have one for ilovebookworm.com) | Phase 0 | Pick the workers.dev subdomain once; it becomes your Stats address |
| Neon account + one project | Phase 0 | Free plan |
| Firebase project with Google sign-in | Phase 0 | Spark plan; add the workers.dev address as an allowed domain |
| Private GitHub repo | Phase 0 | For the code |
| Telegram or Discord for alerts | Phase 5 | A bot token or a channel webhook |
| RevenueCat webhook + secret API key | Phase 2 | In RevenueCat's dashboard → Integrations |
| App Store Connect API key (Sales and Analytics access) | Phase 2 | App Store Connect → Users and Access → Integrations |
| Stripe account in test mode | Phase 1 | Free; no real payments needed |
| Optional: Cloudflare proxy on ilovebookworm.com | Any time | Only for the ad-blocker workaround |

---

## 15. What could go wrong, and the plan for it

| Risk | Plan |
|---|---|
| A free limit is hit | Hard caps mean no bill; data is buffered or retried; warning at 80% |
| Database asleep or paused | Rooms buffer events; payment providers retry webhooks |
| Webhook missed or sent twice | Raw log, unique transaction ids, nightly reconcile |
| A bug writes wrong data | Fix, delete the affected days, re-import payments from the providers; monthly backups on your Mac |
| A room restarts | At most ~10 seconds of buffered events lost |
| Apple's campaign numbers look low | Expected: delays and privacy thresholds. Labelled in the UI |
| Ad blockers | Optional free route on ilovebookworm.com |
| Free tiers change | Plain Postgres and standard code: moving to another free host is a configuration change |

Sources for the free limits: [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Cloudflare Queues limits](https://developers.cloudflare.com/queues/platform/limits/), [Neon free plan limits](https://neon.com/faqs/free-plan-limits-and-quotas), [Neon plans](https://neon.com/docs/introduction/plans).
