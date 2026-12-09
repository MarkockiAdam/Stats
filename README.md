# Stats

One dashboard for every project: web and app analytics, with every payment tied to where it came from.

- [PLAN.md](PLAN.md): what it does and the build phases
- [ARCHITECTURE.md](ARCHITECTURE.md): how it works, end to end, on free tiers

## What's in here

| Folder | What it is |
| --- | --- |
| `worker/` | The whole backend: one Cloudflare Worker (ingest, webhooks, API, MCP server, cron) plus the per-project Durable Object "rooms" |
| `dashboard/` | The web app (React + Vite), served by the same Worker |
| `packages/core` | Shared logic: ids, hashing, traffic sources, user agents, encryption |
| `packages/db` | Postgres schema, writes and every report query |
| `packages/connectors` | Stripe, RevenueCat, App Store Connect, exchange rates |
| `packages/sdk-web` | The 2.5 KB website script (`s.js`) |
| `sdk-swift/` | The iOS / macOS SDK |
| `tools/` | Local database, migrations, demo data, backups |

## Run it locally

Needs Node 22+ and pnpm. No accounts needed.

```bash
pnpm install
```

```bash
pnpm dev:db
```

In a second terminal, create `worker/.dev.vars`:

```
DATABASE_URL=postgres://postgres@127.0.0.1:54329/postgres?sslmode=disable
ENCRYPTION_KEY=<32 random bytes, base64: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))">
ENVIRONMENT=development
DEV_AUTH=1
```

```bash
pnpm dev
```

Optional demo data, then the dashboard (signs you in as `dev@local`):

```bash
pnpm seed
```

```bash
echo "VITE_DEV_USER=dev@local" > dashboard/.env.development.local && pnpm --filter @stats/dashboard dev
```

Open http://localhost:5173.

Checks: `pnpm test` (55 tests), `pnpm typecheck`, `cd sdk-swift && swift test`.

## Put it online (free)

You create three free accounts; nothing needs a card.

1. **Neon** (neon.tech): create a project, copy the pooled connection string. Then run migrations against it:
   `DATABASE_URL="postgres://…" pnpm migrate`
2. **Firebase** (console.firebase.google.com): create a project, enable Authentication → Google. Add a Web app and put its config in `dashboard/.env.production.local` (see `dashboard/.env.example`). Under Authentication → Settings → Authorized domains, add `stats.<your-subdomain>.workers.dev`.
3. **Cloudflare** (free plan): `npx wrangler login`, then set the secrets:
   ```bash
   cd worker && npx wrangler secret put DATABASE_URL && npx wrangler secret put ENCRYPTION_KEY && npx wrangler secret put FIREBASE_PROJECT_ID
   ```
   Optionally `ALLOWED_EMAILS` (comma-separated) to let more people sign in. Otherwise only the first account ever created gets in.
4. `pnpm run deploy`. The dashboard, API and tracking script are now at `https://stats.<your-subdomain>.workers.dev`.

Keep `ENCRYPTION_KEY` somewhere safe: it encrypts the Stripe/RevenueCat/App Store keys you connect.

## Backups

`pnpm backup` copies every table to `backups/<time>/<table>.jsonl.gz` (one JSON row per line).
