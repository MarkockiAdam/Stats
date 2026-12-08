import { Hono, type Context } from "hono";
import { encryptJson, isValidTimeZone, makeSiteKey, newApiKey, newId, randomHex, sha256Hex, PLATFORMS, type Platform } from "@stats/core";
import {
  aiTraffic,
  attribution,
  breakdown,
  DIMENSIONS,
  errorGroups,
  funnel,
  journey,
  overview,
  payingPaths,
  payingVisitors,
  paymentsFeed,
  portfolio,
  retention,
  revenueSummary,
  storageUsage,
  storeReport,
  timeseries,
  uptimeSummary,
  vitals,
  type AttributionDimension,
  type Dimension,
  type FunnelStep,
  type Sql,
} from "@stats/db";
import { checkAppStore, checkRevenueCat, checkStripe, listApps, type AppStoreSecrets } from "@stats/connectors";
import type { Env } from "../env.js";
import { roomFor, scheduler } from "../env.js";
import { openDb } from "../db.js";
import { authenticate, AuthError, type Principal } from "../auth.js";
import { buildRoomConfig } from "../config.js";
import { filtersFrom, previousRange, resolveRange } from "./period.js";
import { backfillStep, syncAppStore } from "../sync.js";

type Vars = { sql: Sql; who: Principal };
type C = Context<{ Bindings: Env; Variables: Vars }>;

export const api = new Hono<{ Bindings: Env; Variables: Vars }>();

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

api.onError((err, c) => {
  if (err instanceof AuthError) return c.json({ error: err.message }, err.status as any);
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status as any);
  console.error(err);
  return c.json({ error: "Something went wrong", detail: err instanceof Error ? err.message : String(err) }, 500);
});

// One database connection per request, closed at the end.
api.use("*", async (c, next) => {
  const sql = await openDb(c.env);
  c.set("sql", sql);
  try {
    const url = new URL(c.req.url);
    if (!url.pathname.startsWith("/api/share/")) c.set("who", await authenticate(sql, c.env, c.req.raw, url));
    await next();
  } finally {
    c.executionCtx.waitUntil(sql.close());
  }
});

function body<T = any>(c: C): Promise<T> {
  return c.req.json<T>().catch(() => {
    throw new HttpError(400, "body must be JSON");
  });
}

function requireWrite(c: C) {
  if (c.get("who").role === "viewer") throw new HttpError(403, "read-only access");
}

function str(v: unknown, name: string, max = 200): string {
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `${name} is required`);
  return v.trim().slice(0, max);
}

async function project(c: C, id = c.req.param("id")) {
  const [p] = await c.get("sql").query<{ id: string; name: string; timezone: string; currency: string; public_token: string | null; workspace_id: string }>(
    `select id, name, timezone, currency, public_token, workspace_id from projects where id = $1 and workspace_id = $2`,
    [id, c.get("who").workspaceId],
  );
  if (!p) throw new HttpError(404, "project not found");
  return p;
}

/** Pushes fresh settings to the project's room (and tells the scheduler about monitors). */
async function syncRoom(c: C, projectId: string) {
  const cfg = await buildRoomConfig(c.get("sql"), c.env, projectId);
  if (!cfg) return;
  const room = roomFor(c.env, projectId);
  await room.init(projectId);
  await room.setConfig(cfg);
  await scheduler(c.env).setMonitored(projectId, cfg.monitors.length > 0);
}

/** Reports read Postgres; first write whatever the room is still holding. */
async function flushed(c: C, projectId: string) {
  try {
    await roomFor(c.env, projectId).flush();
  } catch (e) {
    console.error("flush before read failed", e);
  }
}

function origin(c: C) {
  return new URL(c.req.url).origin;
}

// ───────────── me, portfolio, usage ─────────────

api.get("/me", async (c) => {
  const who = c.get("who");
  const sql = c.get("sql");
  const [user] = who.userId ? await sql.query(`select id, email, name from users where id = $1`, [who.userId]) : [null];
  const projects = await sql.query(
    `select p.id, p.name, p.timezone, p.currency, p.public_token,
            coalesce(json_agg(json_build_object('id', pr.id, 'kind', pr.kind, 'name', pr.name, 'site_key', pr.site_key, 'domains', pr.domains, 'bundle_id', pr.bundle_id, 'app_store_id', pr.app_store_id) order by pr.created_at) filter (where pr.id is not null), '[]') as properties
     from projects p left join properties pr on pr.project_id = p.id
     where p.workspace_id = $1 group by p.id order by p.created_at`,
    [who.workspaceId],
  );
  return c.json({ user, workspace_id: who.workspaceId, role: who.role, projects, ingest_url: origin(c) });
});

api.get("/portfolio", async (c) => {
  const sql = c.get("sql");
  const ids = await sql.query<{ id: string }>(`select id from projects where workspace_id = $1`, [c.get("who").workspaceId]);
  await Promise.all(ids.map((p) => flushed(c, p.id)));
  return c.json(await portfolio(sql, c.get("who").workspaceId));
});

/** Free-tier meters: what Stats has used today and how big the database is. */
api.get("/usage", async (c) => {
  const sql = c.get("sql");
  const today = new Date().toISOString().slice(0, 10);
  const [u] = await sql.query(`select coalesce(sum(events), 0)::int as events from usage_daily where day = $1`, [today]);
  const storage = await storageUsage(sql);
  const week = await sql.query(`select to_char(day, 'YYYY-MM-DD') as day, sum(events)::int as events from usage_daily where day > now() - interval '14 days' group by 1 order by 1`);
  return c.json({
    today: { events: Number(u?.events ?? 0) },
    limits: { worker_requests_per_day: 100_000, do_row_writes_per_day: 100_000, db_bytes: 1024 ** 3, db_compute_hours_per_month: 100 },
    storage,
    history: week,
    note: "Event counts are written with the hourly flush; requests made since then are not included yet.",
  });
});

// ───────────── projects and properties ─────────────

api.post("/projects", async (c) => {
  requireWrite(c);
  const b = await body(c);
  const name = str(b.name, "name", 80);
  const tz = typeof b.timezone === "string" && isValidTimeZone(b.timezone) ? b.timezone : "UTC";
  const currency = typeof b.currency === "string" && /^[A-Z]{3}$/.test(b.currency) ? b.currency : "USD";
  const id = newId();
  await c.get("sql").query(`insert into projects (id, workspace_id, name, timezone, currency) values ($1, $2, $3, $4, $5)`, [id, c.get("who").workspaceId, name, tz, currency]);
  await syncRoom(c, id);
  return c.json({ id, name, timezone: tz, currency }, 201);
});

api.patch("/projects/:id", async (c) => {
  requireWrite(c);
  const p = await project(c);
  const b = await body(c);
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : p.name;
  const tz = typeof b.timezone === "string" && isValidTimeZone(b.timezone) ? b.timezone : p.timezone;
  const currency = typeof b.currency === "string" && /^[A-Z]{3}$/.test(b.currency) ? b.currency : p.currency;
  let token = p.public_token;
  if (b.public === true && !token) token = randomHex(16);
  if (b.public === false) token = null;
  await c.get("sql").query(`update projects set name = $2, timezone = $3, currency = $4, public_token = $5 where id = $1`, [p.id, name, tz, currency, token]);
  await syncRoom(c, p.id);
  return c.json({ id: p.id, name, timezone: tz, currency, public_token: token });
});

api.delete("/projects/:id", async (c) => {
  requireWrite(c);
  const p = await project(c);
  const sql = c.get("sql");
  await sql.tx(async (q) => {
    await q.query(`delete from events where project_id = $1`, [p.id]);
    await q.query(`delete from identities where project_id = $1`, [p.id]);
    await q.query(`delete from customers where project_id = $1`, [p.id]);
    await q.query(`delete from usage_daily where project_id = $1`, [p.id]);
    await q.query(`delete from projects where id = $1`, [p.id]);
  });
  await scheduler(c.env).setMonitored(p.id, false);
  return c.json({ deleted: p.id });
});

api.post("/projects/:id/properties", async (c) => {
  requireWrite(c);
  const p = await project(c);
  const b = await body(c);
  const kind = b.kind as Platform;
  if (!PLATFORMS.includes(kind)) throw new HttpError(400, `kind must be one of ${PLATFORMS.join(", ")}`);
  const name = str(b.name, "name", 80);
  const domains = Array.isArray(b.domains) ? b.domains.filter((d: unknown) => typeof d === "string" && d.trim()).map((d: string) => d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "")).slice(0, 20) : [];
  const id = newId();
  const siteKey = makeSiteKey(p.id, id);
  await c.get("sql").query(
    `insert into properties (id, project_id, kind, name, site_key, domains, bundle_id, app_store_id) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, p.id, kind, name, siteKey, domains, typeof b.bundle_id === "string" ? b.bundle_id.slice(0, 200) : null, typeof b.app_store_id === "string" ? b.app_store_id.replace(/\D/g, "").slice(0, 20) || null : null],
  );
  await syncRoom(c, p.id);
  return c.json({ id, kind, name, site_key: siteKey, domains }, 201);
});

async function property(c: C) {
  const [row] = await c.get("sql").query<{ id: string; project_id: string; kind: string; site_key: string; name: string }>(
    `select pr.id, pr.project_id, pr.kind, pr.site_key, pr.name from properties pr join projects p on p.id = pr.project_id where pr.id = $1 and p.workspace_id = $2`,
    [c.req.param("pid"), c.get("who").workspaceId],
  );
  if (!row) throw new HttpError(404, "property not found");
  return row;
}

api.patch("/properties/:pid", async (c) => {
  requireWrite(c);
  const pr = await property(c);
  const b = await body(c);
  const sets: string[] = [];
  const vals: unknown[] = [pr.id];
  if (typeof b.name === "string" && b.name.trim()) {
    vals.push(b.name.trim().slice(0, 80));
    sets.push(`name = $${vals.length}`);
  }
  if (Array.isArray(b.domains)) {
    vals.push(b.domains.filter((d: unknown) => typeof d === "string").map((d: string) => d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "")).slice(0, 20));
    sets.push(`domains = $${vals.length}`);
  }
  if (typeof b.app_store_id === "string") {
    vals.push(b.app_store_id.replace(/\D/g, "") || null);
    sets.push(`app_store_id = $${vals.length}`);
  }
  if (typeof b.bundle_id === "string") {
    vals.push(b.bundle_id.slice(0, 200) || null);
    sets.push(`bundle_id = $${vals.length}`);
  }
  if (sets.length) await c.get("sql").query(`update properties set ${sets.join(", ")} where id = $1`, vals);
  await syncRoom(c, pr.project_id);
  return c.json({ ok: true });
});

api.delete("/properties/:pid", async (c) => {
  requireWrite(c);
  const pr = await property(c);
  await c.get("sql").query(`delete from properties where id = $1`, [pr.id]);
  await syncRoom(c, pr.project_id);
  return c.json({ deleted: pr.id });
});

/** Install instructions for one property. */
api.get("/properties/:pid/install", async (c) => {
  const pr = await property(c);
  const base = origin(c);
  if (pr.kind === "web") {
    return c.json({
      kind: "web",
      html: `<script defer data-key="${pr.site_key}" src="${base}/s.js"></script>`,
      notes: [
        "Paste it into the <head> of every page (for a static site: the shared layout).",
        "Stripe Payment Links on the page get the visitor id added automatically (client_reference_id).",
        "For your own Checkout Sessions, pass await stats.visitor() as metadata.stats_visitor.",
      ],
      first_party_proxy: `Optional, against ad blockers: route ${"<your-domain>"}/_s/* to ${base} and add data-api="/_s" to the script tag.`,
    });
  }
  const isApple = pr.kind === "ios" || pr.kind === "macos";
  return c.json({
    kind: pr.kind,
    swift: isApple
      ? `// Package: Stats (sdk-swift). In your App init:\nimport Stats\n\nStats.configure(key: "${pr.site_key}", endpoint: URL(string: "${base}")!)\n\n// RevenueCat: link purchases to this install\nPurchases.shared.attribution.setAttributes(Stats.revenueCatAttributes)\n\n// Events\nStats.track("tipJarOpened", ["source": "settings"])\n// Screens (SwiftUI)\nLibraryView().statsScreen("Library")`
      : null,
    site_key: pr.site_key,
    endpoint: `${base}/e/app`,
  });
});

// ───────────── connections (money) ─────────────

api.get("/projects/:id/connections", async (c) => {
  const p = await project(c);
  const rows = await c.get("sql").query(
    `select id, provider, name, settings, status, last_sync_at, last_error, created_at,
            (select count(*)::int from payments pay where pay.connection_id = connections.id) as payments
     from connections where project_id = $1 order by created_at`,
    [p.id],
  );
  return c.json(rows.map((r: any) => ({ ...r, webhook_url: r.provider === "appstore" ? null : `${origin(c)}/hooks/${r.provider}/${r.id}` })));
});

api.post("/projects/:id/connections", async (c) => {
  requireWrite(c);
  const p = await project(c);
  const b = await body(c);
  const provider = b.provider as string;
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : provider;
  const secrets = (b.secrets ?? {}) as Record<string, string>;
  const settings = (b.settings ?? {}) as Record<string, unknown>;
  let problem: string | null = null;
  let reveal: Record<string, string> = {};
  if (provider === "stripe") {
    if (!secrets.webhook_secret?.startsWith("whsec_")) throw new HttpError(400, "webhook_secret (whsec_…) is required");
    if (secrets.api_key && !/^(rk|sk)_(live|test)_/.test(secrets.api_key)) throw new HttpError(400, "api_key must be a Stripe restricted key (rk_…)");
    problem = await checkStripe({ api_key: secrets.api_key, webhook_secret: secrets.webhook_secret });
  } else if (provider === "revenuecat") {
    secrets.webhook_auth = secrets.webhook_auth || `rc_${randomHex(24)}`;
    reveal = { authorization_header: secrets.webhook_auth };
    problem = await checkRevenueCat({ webhook_auth: secrets.webhook_auth, api_key: secrets.api_key, project_id: secrets.project_id });
  } else if (provider === "appstore") {
    for (const k of ["issuer_id", "key_id", "private_key"]) if (!secrets[k]) throw new HttpError(400, `${k} is required`);
    problem = await checkAppStore(secrets as unknown as AppStoreSecrets);
  } else {
    throw new HttpError(400, "provider must be stripe, revenuecat or appstore");
  }
  if (problem) throw new HttpError(400, `Could not connect: ${problem}`);
  const id = newId();
  await c.get("sql").query(
    `insert into connections (id, project_id, provider, name, secrets, settings) values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [id, p.id, provider, name, await encryptJson(c.env.ENCRYPTION_KEY, secrets), JSON.stringify(settings)],
  );
  return c.json({ id, provider, name, webhook_url: provider === "appstore" ? null : `${origin(c)}/hooks/${provider}/${id}`, ...reveal }, 201);
});

api.patch("/connections/:cid", async (c) => {
  requireWrite(c);
  const conn = await connection(c);
  const b = await body(c);
  if (b.settings && typeof b.settings === "object") await c.get("sql").query(`update connections set settings = $2::jsonb where id = $1`, [conn.id, JSON.stringify(b.settings)]);
  if (b.status === "paused" || b.status === "active") await c.get("sql").query(`update connections set status = $2 where id = $1`, [conn.id, b.status]);
  return c.json({ ok: true });
});

async function connection(c: C) {
  const [row] = await c.get("sql").query<any>(
    `select co.* from connections co join projects p on p.id = co.project_id where co.id = $1 and p.workspace_id = $2`,
    [c.req.param("cid"), c.get("who").workspaceId],
  );
  if (!row) throw new HttpError(404, "connection not found");
  return row;
}

api.delete("/connections/:cid", async (c) => {
  requireWrite(c);
  const conn = await connection(c);
  // payments stay (they are history); only the credentials go
  await c.get("sql").query(`delete from connections where id = $1`, [conn.id]);
  return c.json({ deleted: conn.id });
});

/** Imports history one page at a time; call again with the returned cursor until done. */
api.post("/connections/:cid/backfill", async (c) => {
  requireWrite(c);
  const conn = await connection(c);
  const b = await body(c).catch(() => ({}));
  return c.json(await backfillStep(c.get("sql"), c.env, conn, (b as any).cursor ?? null, Number((b as any).days ?? 365)));
});

/** App Store Connect: pull reports for recent days now, instead of waiting for the nightly job. */
api.post("/connections/:cid/sync", async (c) => {
  requireWrite(c);
  const conn = await connection(c);
  const b = (await body(c).catch(() => ({}))) as any;
  return c.json(await syncAppStore(c.get("sql"), c.env, conn, Math.min(14, Math.max(1, Number(b.days ?? 3)))));
});

api.get("/connections/:cid/apps", async (c) => {
  const conn = await connection(c);
  if (conn.provider !== "appstore") throw new HttpError(400, "only for App Store Connect");
  const { decryptJson } = await import("@stats/core");
  return c.json(await listApps(await decryptJson<AppStoreSecrets>(c.env.ENCRYPTION_KEY, conn.secrets)));
});

api.get("/connections/:cid/webhooks", async (c) => {
  const conn = await connection(c);
  const rows = await c.get("sql").query(
    `select id::text, received_at, event_type, status, error from webhook_log where connection_id = $1 order by received_at desc limit 50`,
    [conn.id],
  );
  return c.json(rows);
});

// ───────────── monitors, alerts ─────────────

api.get("/projects/:id/monitors", async (c) => {
  const p = await project(c);
  const rows = await c.get("sql").query(`select * from monitors where project_id = $1 order by created_at`, [p.id]);
  const live = await roomFor(c.env, p.id).monitorStates();
  return c.json(rows.map((m: any) => ({ ...m, live: live[m.id] ?? null })));
});

api.post("/projects/:id/monitors", async (c) => {
  requireWrite(c);
  const p = await project(c);
  const b = await body(c);
  const url = str(b.url, "url", 500);
  if (!/^https?:\/\//.test(url)) throw new HttpError(400, "url must start with http(s)://");
  const id = newId();
  await c.get("sql").query(
    `insert into monitors (id, project_id, name, url, method, expect_status, keyword, interval_min, timeout_ms) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, p.id, typeof b.name === "string" && b.name ? b.name.slice(0, 80) : new URL(url).host, url, b.method === "HEAD" ? "HEAD" : "GET", Number.isInteger(b.expect_status) ? b.expect_status : null, typeof b.keyword === "string" && b.keyword ? b.keyword.slice(0, 200) : null, Math.min(60, Math.max(1, Number(b.interval_min ?? 1))), Math.min(30000, Math.max(1000, Number(b.timeout_ms ?? 10000)))],
  );
  await syncRoom(c, p.id);
  return c.json({ id }, 201);
});

api.patch("/monitors/:mid", async (c) => {
  requireWrite(c);
  const [m] = await c.get("sql").query<{ id: string; project_id: string }>(
    `select m.id, m.project_id from monitors m join projects p on p.id = m.project_id where m.id = $1 and p.workspace_id = $2`,
    [c.req.param("mid"), c.get("who").workspaceId],
  );
  if (!m) throw new HttpError(404, "monitor not found");
  const b = await body(c);
  if (typeof b.paused === "boolean") await c.get("sql").query(`update monitors set paused = $2 where id = $1`, [m.id, b.paused]);
  if (typeof b.name === "string") await c.get("sql").query(`update monitors set name = $2 where id = $1`, [m.id, b.name.slice(0, 80)]);
  if (typeof b.keyword === "string" || b.keyword === null) await c.get("sql").query(`update monitors set keyword = $2 where id = $1`, [m.id, b.keyword || null]);
  await syncRoom(c, m.project_id);
  return c.json({ ok: true });
});

api.delete("/monitors/:mid", async (c) => {
  requireWrite(c);
  const [m] = await c.get("sql").query<{ id: string; project_id: string }>(
    `delete from monitors m using projects p where p.id = m.project_id and m.id = $1 and p.workspace_id = $2 returning m.id, m.project_id`,
    [c.req.param("mid"), c.get("who").workspaceId],
  );
  if (!m) throw new HttpError(404, "monitor not found");
  await syncRoom(c, m.project_id);
  return c.json({ deleted: m.id });
});

api.get("/projects/:id/alerts", async (c) => {
  const p = await project(c);
  const sql = c.get("sql");
  const channels = await sql.query(`select id, kind, name, created_at from alert_channels where project_id = $1 order by created_at`, [p.id]);
  const rules = await sql.query(`select id, kind, channel_ids, params, enabled from alert_rules where project_id = $1 order by created_at`, [p.id]);
  const log = await sql.query(`select id::text, kind, message, ok, error, sent_at from alert_log where project_id = $1 order by sent_at desc limit 30`, [p.id]);
  return c.json({ channels, rules, log });
});

api.post("/projects/:id/alert-channels", async (c) => {
  requireWrite(c);
  const p = await project(c);
  const b = await body(c);
  const kind = b.kind as string;
  if (!["telegram", "discord", "slack", "webhook"].includes(kind)) throw new HttpError(400, "kind must be telegram, discord, slack or webhook");
  let target = str(b.target, "target", 500);
  if (kind === "telegram" && !/^\d+:[\w-]+\|-?\d+$/.test(target)) throw new HttpError(400, "Telegram target is 'botToken|chatId'");
  if (kind !== "telegram" && !/^https:\/\//.test(target)) throw new HttpError(400, "target must be an https:// webhook URL");
  const id = newId();
  await c.get("sql").query(`insert into alert_channels (id, project_id, kind, name, target) values ($1,$2,$3,$4,$5)`, [id, p.id, kind, typeof b.name === "string" && b.name ? b.name.slice(0, 80) : kind, await encryptJson(c.env.ENCRYPTION_KEY, target)]);
  await syncRoom(c, p.id);
  target = "";
  return c.json({ id }, 201);
});

api.delete("/alert-channels/:aid", async (c) => {
  requireWrite(c);
  const [row] = await c.get("sql").query<{ project_id: string }>(
    `delete from alert_channels a using projects p where p.id = a.project_id and a.id = $1 and p.workspace_id = $2 returning a.project_id`,
    [c.req.param("aid"), c.get("who").workspaceId],
  );
  if (!row) throw new HttpError(404, "channel not found");
  await syncRoom(c, row.project_id);
  return c.json({ ok: true });
});

api.post("/alert-channels/:aid/test", async (c) => {
  const [row] = await c.get("sql").query<{ project_id: string }>(
    `select a.project_id from alert_channels a join projects p on p.id = a.project_id where a.id = $1 and p.workspace_id = $2`,
    [c.req.param("aid"), c.get("who").workspaceId],
  );
  if (!row) throw new HttpError(404, "channel not found");
  const error = await roomFor(c.env, row.project_id).testAlert(c.req.param("aid"));
  return c.json({ ok: !error, error });
});

const RULE_KINDS = ["payment", "monitor", "spike", "new_error", "daily_digest", "usage"];

api.post("/projects/:id/alert-rules", async (c) => {
  requireWrite(c);
  const p = await project(c);
  const b = await body(c);
  if (!RULE_KINDS.includes(b.kind)) throw new HttpError(400, `kind must be one of ${RULE_KINDS.join(", ")}`);
  const channelIds = Array.isArray(b.channel_ids) ? b.channel_ids.filter((x: unknown) => typeof x === "string") : [];
  const id = newId();
  await c.get("sql").query(`insert into alert_rules (id, project_id, kind, channel_ids, params) values ($1,$2,$3,$4,$5::jsonb)`, [id, p.id, b.kind, channelIds, JSON.stringify(b.params ?? {})]);
  await syncRoom(c, p.id);
  return c.json({ id }, 201);
});

api.patch("/alert-rules/:rid", async (c) => {
  requireWrite(c);
  const b = await body(c);
  const [row] = await c.get("sql").query<{ project_id: string }>(
    `update alert_rules r set enabled = coalesce($3, r.enabled), params = coalesce($4::jsonb, r.params), channel_ids = coalesce($5, r.channel_ids)
     from projects p where p.id = r.project_id and r.id = $1 and p.workspace_id = $2 returning r.project_id`,
    [c.req.param("rid"), c.get("who").workspaceId, typeof b.enabled === "boolean" ? b.enabled : null, b.params ? JSON.stringify(b.params) : null, Array.isArray(b.channel_ids) ? b.channel_ids : null],
  );
  if (!row) throw new HttpError(404, "rule not found");
  await syncRoom(c, row.project_id);
  return c.json({ ok: true });
});

api.delete("/alert-rules/:rid", async (c) => {
  requireWrite(c);
  const [row] = await c.get("sql").query<{ project_id: string }>(
    `delete from alert_rules r using projects p where p.id = r.project_id and r.id = $1 and p.workspace_id = $2 returning r.project_id`,
    [c.req.param("rid"), c.get("who").workspaceId],
  );
  if (!row) throw new HttpError(404, "rule not found");
  await syncRoom(c, row.project_id);
  return c.json({ ok: true });
});

// ───────────── funnels, goals, notes, API keys ─────────────

function validSteps(steps: unknown): FunnelStep[] {
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > 10) throw new HttpError(400, "steps: 2 to 10 steps");
  return steps.map((s: any) => {
    if (s?.kind === "page" && typeof s.path === "string") return { kind: "page", path: s.path.slice(0, 300), label: s.label };
    if (s?.kind === "event" && typeof s.name === "string") return { kind: "event", name: s.name.slice(0, 100), label: s.label, prop: s.prop };
    if (s?.kind === "payment") return { kind: "payment", label: s.label };
    throw new HttpError(400, "each step is {kind:'page',path} | {kind:'event',name} | {kind:'payment'}");
  });
}

api.get("/projects/:id/funnels", async (c) => {
  const p = await project(c);
  return c.json(await c.get("sql").query(`select id, name, steps, window_hours from funnels where project_id = $1 order by created_at`, [p.id]));
});

api.post("/projects/:id/funnels", async (c) => {
  requireWrite(c);
  const p = await project(c);
  const b = await body(c);
  const id = newId();
  await c.get("sql").query(`insert into funnels (id, project_id, name, steps, window_hours) values ($1,$2,$3,$4::jsonb,$5)`, [id, p.id, str(b.name, "name", 80), JSON.stringify(validSteps(b.steps)), Math.min(2160, Math.max(1, Number(b.window_hours ?? 24)))]);
  return c.json({ id }, 201);
});

api.delete("/funnels/:fid", async (c) => {
  requireWrite(c);
  await c.get("sql").query(`delete from funnels f using projects p where p.id = f.project_id and f.id = $1 and p.workspace_id = $2`, [c.req.param("fid"), c.get("who").workspaceId]);
  return c.json({ ok: true });
});

api.get("/projects/:id/notes", async (c) => {
  const p = await project(c);
  return c.json(await c.get("sql").query(`select id, to_char(day, 'YYYY-MM-DD') as day, text from notes where project_id = $1 order by day desc limit 200`, [p.id]));
});

api.post("/projects/:id/notes", async (c) => {
  requireWrite(c);
  const p = await project(c);
  const b = await body(c);
  if (typeof b.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.day)) throw new HttpError(400, "day must be YYYY-MM-DD");
  const id = newId();
  await c.get("sql").query(`insert into notes (id, project_id, day, text) values ($1,$2,$3,$4)`, [id, p.id, b.day, str(b.text, "text", 500)]);
  return c.json({ id }, 201);
});

api.delete("/notes/:nid", async (c) => {
  requireWrite(c);
  await c.get("sql").query(`delete from notes n using projects p where p.id = n.project_id and n.id = $1 and p.workspace_id = $2`, [c.req.param("nid"), c.get("who").workspaceId]);
  return c.json({ ok: true });
});

api.get("/keys", async (c) => {
  return c.json(await c.get("sql").query(`select id, name, prefix, created_at, last_used_at, revoked_at from api_keys where workspace_id = $1 order by created_at desc`, [c.get("who").workspaceId]));
});

api.post("/keys", async (c) => {
  requireWrite(c);
  const b = await body(c);
  const key = newApiKey();
  const id = newId();
  await c.get("sql").query(`insert into api_keys (id, workspace_id, name, key_hash, prefix, created_by) values ($1,$2,$3,$4,$5,$6)`, [id, c.get("who").workspaceId, str(b.name, "name", 80), await sha256Hex(key), key.slice(0, 7), c.get("who").userId]);
  return c.json({ id, key, note: "Shown once. Use it as a Bearer token for the API and MCP." }, 201);
});

api.delete("/keys/:kid", async (c) => {
  requireWrite(c);
  await c.get("sql").query(`update api_keys set revoked_at = now() where id = $1 and workspace_id = $2`, [c.req.param("kid"), c.get("who").workspaceId]);
  return c.json({ ok: true });
});

// ───────────── reports ─────────────

async function ctx(c: C) {
  const p = await project(c);
  await flushed(c, p.id);
  const q = new URL(c.req.url).searchParams;
  let resolved;
  try {
    resolved = resolveRange(q, p.timezone);
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : "bad range");
  }
  return { p, q, ...resolved, filters: filtersFrom(q), sql: c.get("sql") };
}

api.get("/projects/:id/overview", async (c) => {
  const { p, range, interval, filters, q, sql } = await ctx(c);
  const current = await overview(sql, p.id, range, filters);
  const previous = q.get("compare") === "0" ? null : await overview(sql, p.id, previousRange(range), filters);
  const series = await timeseries(sql, p.id, range, interval, filters);
  const notes = await sql.query(`select to_char(day, 'YYYY-MM-DD') as day, text from notes where project_id = $1 and day >= $2::date and day < $3::date`, [p.id, range.from.slice(0, 10), range.to.slice(0, 10)]);
  return c.json({ range, interval, current, previous, series, notes });
});

api.get("/projects/:id/timeseries", async (c) => {
  const { p, range, interval, filters, sql } = await ctx(c);
  return c.json({ range, interval, series: await timeseries(sql, p.id, range, interval, filters) });
});

api.get("/projects/:id/breakdown/:dim", async (c) => {
  const { p, range, filters, q, sql } = await ctx(c);
  const dim = c.req.param("dim") as Dimension;
  if (!DIMENSIONS.includes(dim)) throw new HttpError(400, `dimension must be one of ${DIMENSIONS.join(", ")}`);
  return c.json({ range, dimension: dim, rows: await breakdown(sql, p.id, range, dim, filters, Math.min(500, Number(q.get("limit") ?? 50))) });
});

api.get("/projects/:id/revenue", async (c) => {
  const { p, range, filters, sql } = await ctx(c);
  return c.json({ range, ...(await revenueSummary(sql, p.id, range, filters)) });
});

api.get("/projects/:id/payments", async (c) => {
  const { p, range, q, sql } = await ctx(c);
  return c.json(await paymentsFeed(sql, p.id, range, { limit: Number(q.get("limit") ?? 100), before: q.get("before") ?? undefined, sandbox: q.get("sandbox") === "1" }));
});

const ATTR_DIMS: AttributionDimension[] = ["channel", "source", "campaign", "referrer", "landing", "medium"];
api.get("/projects/:id/attribution", async (c) => {
  const { p, range, filters, q, sql } = await ctx(c);
  const dim = (q.get("by") ?? "channel") as AttributionDimension;
  if (!ATTR_DIMS.includes(dim)) throw new HttpError(400, `by must be one of ${ATTR_DIMS.join(", ")}`);
  const model = q.get("model") === "last" ? "last" : "first";
  return c.json({ range, by: dim, model, rows: await attribution(sql, p.id, range, dim, model, filters) });
});

api.post("/projects/:id/funnel", async (c) => {
  const { p, range, filters, sql } = await ctx(c);
  const b = await body(c);
  const group = ["channel", "source", "platform", "device", "country"].includes(b.group_by) ? b.group_by : undefined;
  return c.json({ range, ...(await funnel(sql, p.id, range, validSteps(b.steps), Number(b.window_hours ?? 24), filters, group)) });
});

api.get("/projects/:id/funnels/:fid", async (c) => {
  const { p, range, filters, q, sql } = await ctx(c);
  const [f] = await sql.query<{ name: string; steps: FunnelStep[]; window_hours: number }>(`select name, steps, window_hours from funnels where id = $1 and project_id = $2`, [c.req.param("fid"), p.id]);
  if (!f) throw new HttpError(404, "funnel not found");
  const group = q.get("group_by") as any;
  return c.json({ range, name: f.name, ...(await funnel(sql, p.id, range, f.steps, f.window_hours, filters, ["channel", "source", "platform", "device", "country"].includes(group) ? group : undefined)) });
});

api.get("/projects/:id/journeys", async (c) => {
  const { p, range, sql } = await ctx(c);
  return c.json({ range, payers: await payingVisitors(sql, p.id, range), paths: await payingPaths(sql, p.id, range) });
});

api.get("/projects/:id/journeys/:visitor", async (c) => {
  const p = await project(c);
  await flushed(c, p.id);
  const v = c.req.param("visitor");
  if (!/^-?\d{1,20}$/.test(v)) throw new HttpError(400, "bad visitor id");
  return c.json(await journey(c.get("sql"), p.id, v));
});

api.get("/projects/:id/retention", async (c) => {
  const { p, range, q, sql } = await ctx(c);
  const by = q.get("by") === "channel" ? "channel" : q.get("by") === "source" ? "source" : null;
  return c.json({ range, cohorts: await retention(sql, p.id, range, { platform: q.get("platform") ?? undefined, weeks: Number(q.get("weeks") ?? 8), by }) });
});

api.get("/projects/:id/errors", async (c) => {
  const { p, range, filters, sql } = await ctx(c);
  return c.json({ range, groups: await errorGroups(sql, p.id, range, filters) });
});

api.get("/projects/:id/vitals", async (c) => {
  const { p, range, filters, q, sql } = await ctx(c);
  const by = q.get("by") === "page" ? "page" : q.get("by") === "device" ? "device" : "none";
  return c.json({ range, rows: await vitals(sql, p.id, range, by, filters) });
});

api.get("/projects/:id/ai", async (c) => {
  const { p, range, filters, sql } = await ctx(c);
  return c.json({ range, ...(await aiTraffic(sql, p.id, range, filters)) });
});

api.get("/projects/:id/uptime", async (c) => {
  const { p, range, sql } = await ctx(c);
  const live = await roomFor(c.env, p.id).monitorStates();
  return c.json({ range, ...(await uptimeSummary(sql, p.id, range)), live });
});

api.get("/projects/:id/store", async (c) => {
  const { p, range, q, sql } = await ctx(c);
  return c.json({ range, ...(await storeReport(sql, p.id, range, q.get("property") ?? undefined)) });
});

api.get("/projects/:id/realtime", async (c) => {
  const p = await project(c);
  return c.json(await roomFor(c.env, p.id).realtime());
});

/** WebSocket: live events and payments. Browsers pass the sign-in token as ?token=. */
api.get("/projects/:id/live", async (c) => {
  const p = await project(c);
  if (c.req.header("upgrade") !== "websocket") throw new HttpError(426, "expected a websocket");
  return roomFor(c.env, p.id).fetch(c.req.raw);
});

// ───────────── public share links (read-only, no sign-in) ─────────────

api.get("/share/:token", async (c) => {
  const sql = c.get("sql");
  const token = c.req.param("token");
  if (!/^[0-9a-f]{32}$/.test(token)) throw new HttpError(404, "not found");
  const [p] = await sql.query<{ id: string; name: string; timezone: string }>(`select id, name, timezone from projects where public_token = $1`, [token]);
  if (!p) throw new HttpError(404, "not found");
  await flushed(c, p.id);
  const { range, interval } = resolveRange(new URL(c.req.url).searchParams, p.timezone);
  const o = await overview(sql, p.id, range);
  return c.json({
    project: { name: p.name },
    range,
    current: { visitors: o.visitors, visits: o.visits, pageviews: o.pageviews, bounce_rate: o.bounce_rate, avg_visit_seconds: o.avg_visit_seconds },
    series: (await timeseries(sql, p.id, range, interval)).map(({ t, visitors, pageviews }) => ({ t, visitors, pageviews })),
    sources: (await breakdown(sql, p.id, range, "source", {}, 10)).map(({ value, visitors }) => ({ value, visitors })),
    pages: (await breakdown(sql, p.id, range, "page", {}, 10)).map(({ value, visitors }) => ({ value, visitors })),
    countries: (await breakdown(sql, p.id, range, "country", {}, 10)).map(({ value, visitors }) => ({ value, visitors })),
  });
});
