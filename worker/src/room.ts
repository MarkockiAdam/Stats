import { DurableObject } from "cloudflare:workers";
import {
  appVisitorId,
  dayInZone,
  hash64,
  isBot,
  aiCrawler,
  cleanUrl,
  cleanEventName,
  msUntilNextMidnight,
  parseVisitorToken,
  randomHex,
  visitorToken,
  type AppPayload,
  type MonitorConfig,
  type RoomConfig,
  type StoredEvent,
  type TrafficSource,
  type WebPayload,
} from "@stats/core";
import { writeBatch, linkWebVisitor } from "@stats/db";
import type { Env } from "./env.js";
import { openDb } from "./db.js";
import { buildRoomConfig } from "./config.js";
import { dispatch, money } from "./alerts.js";
import {
  DIRECT,
  appEvent,
  appTraffic,
  checkWebPayload,
  errorFingerprint,
  nextSession,
  validInstallId,
  webEvent,
  webTraffic,
  type Geo,
  type SessionState,
} from "./enrich.js";

const SALT_GRACE_MS = 35 * 60 * 1000;
const SESSION_SAVE_EVERY_MS = 5 * 60 * 1000;
const MAX_BUFFER_BEFORE_EARLY_FLUSH = 5000;
const FLUSH_RETRY_MS = 5 * 60 * 1000;
const LIVE_FEED_SIZE = 100;

interface MonitorState {
  fails: number;
  down: boolean;
  incident_id: string | null;
  last_check: number;
  last_ok: boolean | null;
  last_ms: number | null;
  last_error: string | null;
  hour: string;
  checks: number;
  failures: number;
  sum_ms: number;
  max_ms: number;
}

interface PendingUptime {
  monitor_id: string;
  hour: string;
  checks: number;
  failures: number;
  avg_ms: number;
  max_ms: number;
}

export interface LiveEvent {
  ts: number;
  name: string;
  path: string;
  platform: string;
  source: string;
  channel: string;
  country: string | null;
  device: string | null;
  visitor: string;
}

/**
 * One per project. Holds new events until the hourly write to Postgres, knows who is
 * online, pushes live updates to open dashboards, runs uptime checks and sends alerts.
 *
 * Storage (SQLite inside the Durable Object):
 *   buffer(id, data)          events waiting to be written to Postgres
 *   sessions(visitor, data)   current session per visitor (web) or per install (apps)
 *   known_errors(fp)          error fingerprints already seen (for "new error" alerts)
 *   kv via ctx.storage        config, salts, monitor states, pending uptime rows, counters
 */
export class ProjectRoom extends DurableObject<Env> {
  private cfg: RoomConfig | null = null;
  private sessions = new Map<string, SessionState>();
  private live: LiveEvent[] = [];
  private bufferCount: number | null = null;
  private flushing: Promise<unknown> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec(`create table if not exists buffer (id integer primary key autoincrement, data text not null)`);
      sql.exec(`create table if not exists sessions (visitor text primary key, data text not null, last integer not null)`);
      sql.exec(`create table if not exists known_errors (fp text primary key)`);
      sql.exec(`create index if not exists sessions_last on sessions(last)`);
      this.cfg = (await ctx.storage.get<RoomConfig>("config")) ?? null;
    });
  }

  // ───────────── config ─────────────

  async setConfig(cfg: RoomConfig): Promise<void> {
    this.cfg = cfg;
    await this.ctx.storage.put("config", cfg);
  }

  private missingUntil = 0;

  /**
   * The room's settings. If the room has none (new room, or storage lost), they are loaded
   * from Postgres once. `projectId` comes from the site key of incoming events, so a room
   * can recover even if nobody called init(). Unknown projects are remembered for 10 minutes
   * so stray keys can't keep waking the database.
   */
  private async config(projectId?: string): Promise<RoomConfig | null> {
    if (this.cfg) return this.cfg;
    if (Date.now() < this.missingUntil) return null;
    let id = await this.ctx.storage.get<string>("project_id");
    if (!id && projectId) id = projectId;
    if (!id) return null;
    const sql = await openDb(this.env);
    try {
      const cfg = await buildRoomConfig(sql, this.env, id);
      if (cfg) {
        await this.init(id);
        await this.setConfig(cfg);
      } else {
        this.missingUntil = Date.now() + 10 * 60_000;
      }
      return cfg;
    } finally {
      await sql.close();
    }
  }

  async init(projectId: string): Promise<void> {
    if ((await this.ctx.storage.get("project_id")) !== projectId) await this.ctx.storage.put("project_id", projectId);
  }

  // ───────────── salts ─────────────

  /** Today's salt in the project's time zone, plus yesterday's for 35 minutes after midnight. */
  private async salts(now: number, tz: string): Promise<{ today: string; previous: string | null }> {
    const day = dayInZone(new Date(now), tz);
    let salts = (await this.ctx.storage.get<Record<string, string>>("salts")) ?? {};
    let changed = false;
    if (!salts[day]) {
      salts[day] = randomHex(32);
      changed = true;
    }
    const yesterday = dayInZone(new Date(now - 24 * 3600_000), tz);
    const sinceMidnight = 24 * 3600_000 - msUntilNextMidnight(new Date(now), tz);
    const keep = new Set([day]);
    if (sinceMidnight < SALT_GRACE_MS) keep.add(yesterday);
    for (const d of Object.keys(salts)) {
      if (!keep.has(d)) {
        delete salts[d];
        changed = true;
      }
    }
    if (changed) await this.ctx.storage.put("salts", salts);
    return { today: salts[day]!, previous: keep.has(yesterday) ? (salts[yesterday] ?? null) : null };
  }

  // ───────────── sessions ─────────────

  private getSession(visitor: string): SessionState | null {
    const mem = this.sessions.get(visitor);
    if (mem) return mem;
    const row = this.ctx.storage.sql.exec<{ data: string }>(`select data from sessions where visitor = ?`, visitor).toArray()[0];
    if (!row) return null;
    const s = JSON.parse(row.data) as SessionState;
    this.sessions.set(visitor, s);
    return s;
  }

  private putSession(visitor: string, s: SessionState, force: boolean): void {
    this.sessions.set(visitor, s);
    // Saving costs a row write (limited on the free plan), so only on new sessions or every few minutes.
    if (force || s.last - s.saved > SESSION_SAVE_EVERY_MS) {
      s.saved = s.last;
      this.ctx.storage.sql.exec(
        `insert into sessions (visitor, data, last) values (?, ?, ?) on conflict(visitor) do update set data = excluded.data, last = excluded.last`,
        visitor,
        JSON.stringify(s),
        s.last,
      );
    }
  }

  // ───────────── buffer ─────────────

  private async buffer(events: StoredEvent[]): Promise<void> {
    if (events.length === 0) return;
    // One row per request (an app batch is one row), to keep row writes low.
    this.ctx.storage.sql.exec(`insert into buffer (data) values (?)`, JSON.stringify(events));
    this.bufferCount = (this.bufferCount ?? this.countBuffer()) + events.length;
    await this.bumpCounter("events", events.length);
    const alarm = await this.ctx.storage.getAlarm();
    const flushMs = Math.max(1, Number(this.env.FLUSH_MINUTES) || 60) * 60_000;
    if (this.bufferCount >= MAX_BUFFER_BEFORE_EARLY_FLUSH) await this.ctx.storage.setAlarm(Date.now() + 1000);
    else if (alarm === null) await this.ctx.storage.setAlarm(Date.now() + flushMs);
  }

  private countBuffer(): number {
    let n = 0;
    for (const r of this.ctx.storage.sql.exec<{ data: string }>(`select data from buffer`)) n += (JSON.parse(r.data) as unknown[]).length;
    return n;
  }

  private async bumpCounter(key: string, by: number): Promise<void> {
    const day = new Date().toISOString().slice(0, 10);
    const c = (await this.ctx.storage.get<Record<string, number>>(`count:${day}`)) ?? {};
    c[key] = (c[key] ?? 0) + by;
    await this.ctx.storage.put(`count:${day}`, c);
  }

  // ───────────── ingest ─────────────

  async ingestWeb(input: { projectId?: string; propertyId: string; payload: WebPayload; ip: string; ua: string; geo: Geo; lang: string | null }): Promise<{ ok: boolean; visitor?: string; reason?: string }> {
    const cfg = await this.config(input.projectId);
    if (!cfg) return { ok: false, reason: "unknown project" };
    const property = cfg.properties.find((p) => p.id === input.propertyId);
    if (!property || property.kind !== "web") return { ok: false, reason: "unknown site key" };
    if (input.payload.bot || isBot(input.ua)) return { ok: false, reason: "bot" };
    const check = checkWebPayload(input.payload, property);
    if (!check.ok) return { ok: false, reason: check.reason };

    const now = Date.now();
    const { today, previous } = await this.salts(now, cfg.project.timezone);
    const scope = `${cfg.project.id}|${input.ip}|${input.ua}`;
    let visitor = await hash64(`${today}|${scope}`);
    let prev = this.getSession(visitor);
    if (!prev && previous) {
      // a visit that was under way at midnight keeps its id until it ends
      const old = await hash64(`${previous}|${scope}`);
      const s = this.getSession(old);
      if (s && now - s.last < 30 * 60_000) {
        visitor = old;
        prev = s;
      }
    }

    const traffic = webTraffic(input.payload, check.url, property);
    const internal = check.name.startsWith("$") && check.name !== "$outbound" && check.name !== "$download";
    const { state, isNew } = internal && prev
      ? { state: { ...prev, last: Math.max(prev.last, now) }, isNew: false }
      : nextSession(prev, now, traffic, check.url.path, () => randomSessionId());
    this.putSession(visitor, state, isNew);

    let payload = input.payload;
    if (check.name === "$error" && payload.p) {
      const msg = String(payload.p.message ?? "");
      payload = { ...payload, p: { ...payload.p, fingerprint: errorFingerprint(msg, String(payload.p.source ?? "")) } };
    }
    const event = webEvent({
      projectId: cfg.project.id,
      property,
      payload,
      name: check.name,
      url: check.url,
      visitorId: visitor,
      session: state,
      isEntry: isNew && check.name === "pageview",
      now,
      geo: input.geo,
      ua: input.ua,
      lang: input.lang,
    });
    await this.buffer([event]);
    this.pushLive([event]);
    await this.afterEvents([event], cfg);
    return { ok: true, visitor: visitorToken(visitor) };
  }

  async ingestApp(input: { projectId?: string; propertyId: string; payload: AppPayload; geo: Geo }): Promise<{ ok: boolean; accepted?: number; reason?: string }> {
    const cfg = await this.config(input.projectId);
    if (!cfg) return { ok: false, reason: "unknown project" };
    const property = cfg.properties.find((p) => p.id === input.propertyId);
    if (!property || property.kind === "web") return { ok: false, reason: "unknown app key" };
    const p = input.payload;
    if (!validInstallId(p.install_id)) return { ok: false, reason: "invalid install_id" };
    if (!Array.isArray(p.events) || p.events.length === 0) return { ok: true, accepted: 0 };

    const now = Date.now();
    const visitor = await appVisitorId(cfg.project.id, p.install_id);
    const key = `app:${visitor}`; // app rows are kept; web rows are pruned when sessions end
    const known = this.getSession(key);
    const events: StoredEvent[] = [];
    let current = known;
    const sorted = [...p.events].slice(0, 500).sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
    for (const e of sorted) {
      const name = cleanEventName(e.n);
      if (!name || typeof e.sid !== "string") continue;
      const sid = await hash64(`${visitor}|${e.sid}`);
      let isEntry = false;
      let traffic: TrafficSource;
      if (!current) {
        // The very first session of this install: where did it come from?
        const ads = p.adservices_token ? await this.adServices(p.adservices_token) : null;
        traffic = appTraffic(ads);
        if (ads?.attribution) e.p = { ...(e.p ?? {}), $ads: JSON.stringify(ads) };
        current = { session_id: sid, started: e.ts, last: e.ts, traffic, entry_path: e.screen ?? "", saved: 0 };
        isEntry = true;
        this.putSession(key, current, true);
      } else if (current.session_id !== sid) {
        // later sessions: opened from a link with campaign tags, or directly
        const link = e.p && (e.p.utm_source || e.p.utm_campaign)
          ? { source: String(e.p.utm_source ?? ""), campaign: String(e.p.utm_campaign ?? ""), medium: String(e.p.utm_medium ?? "") }
          : null;
        traffic = link ? appTraffic(null, link) : DIRECT;
        current = { session_id: sid, started: e.ts, last: e.ts, traffic, entry_path: e.screen ?? "", saved: 0 };
        isEntry = true;
        this.putSession(key, current, true);
      } else {
        traffic = current.traffic;
        current = { ...current, last: Math.max(current.last, e.ts) };
        this.putSession(key, current, false);
      }
      // a Universal Link from the website can carry the web visitor: join the two histories
      if (e.p && typeof e.p.stats_visitor === "string") {
        const web = parseVisitorToken(e.p.stats_visitor);
        if (web) e.p = { ...e.p, $web_visitor: web };
      }
      events.push(appEvent({ projectId: cfg.project.id, property, payload: p, e, name, visitorId: visitor, sessionId: sid, isEntry, traffic, geo: input.geo, now }));
    }
    await this.buffer(events);
    this.pushLive(events);
    await this.afterEvents(events, cfg);
    return { ok: true, accepted: events.length };
  }

  /** Server-side hit from an AI crawler (sent by a site's middleware). */
  async ingestCrawl(input: { projectId?: string; propertyId: string; ua: string; url: string; geo: Geo }): Promise<{ ok: boolean; reason?: string }> {
    const cfg = await this.config(input.projectId);
    const property = cfg?.properties.find((p) => p.id === input.propertyId);
    if (!cfg || !property) return { ok: false, reason: "unknown site key" };
    const bot = aiCrawler(input.ua);
    if (!bot) return { ok: false, reason: "not an AI crawler" };
    const url = cleanUrl(input.url);
    if (!url) return { ok: false, reason: "invalid url" };
    const e: StoredEvent = {
      project_id: cfg.project.id, property_id: property.id, platform: property.kind, ts: Date.now(), name: "$crawl",
      visitor_id: "0", session_id: "0", is_entry: false, user_id: null, path: url.path, channel: "direct", source: "Direct",
      referrer: null, medium: null, campaign: null, content: null, term: null, country: input.geo.country, region: null, city: null,
      browser: null, os: null, os_version: null, device: null, app_version: null, locale: null, duration_ms: null, scroll_pct: null,
      props: { bot },
    };
    await this.buffer([e]);
    return { ok: true };
  }

  private async adServices(token: string): Promise<any | null> {
    try {
      const res = await fetch(this.env.ADSERVICES_URL ?? "https://api-adservices.apple.com/api/v1/", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: token.slice(0, 4096),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  // ───────────── live view ─────────────

  private pushLive(events: StoredEvent[]): void {
    const items: LiveEvent[] = events
      .filter((e) => e.name !== "$vital" && e.name !== "$crawl")
      .map((e) => ({ ts: e.ts, name: e.name, path: e.path, platform: e.platform, source: e.source, channel: e.channel, country: e.country, device: e.device, visitor: e.visitor_id.slice(-6) }));
    if (items.length === 0) return;
    this.live.push(...items);
    if (this.live.length > LIVE_FEED_SIZE) this.live.splice(0, this.live.length - LIVE_FEED_SIZE);
    this.broadcast({ type: "events", events: items, online: this.online() });
  }

  private broadcast(msg: unknown): void {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        /* closed */
      }
    }
  }

  /** Visitors seen in the last 5 minutes. */
  online(): number {
    const since = Date.now() - 5 * 60_000;
    const seen = new Set<string>();
    for (const [v, s] of this.sessions) if (s.last >= since) seen.add(v);
    // sessions not in memory (room restarted) are in storage
    for (const r of this.ctx.storage.sql.exec<{ visitor: string }>(`select visitor from sessions where last >= ?`, since)) seen.add(r.visitor);
    return seen.size;
  }

  async realtime(): Promise<{ online: number; events: LiveEvent[]; by_path: { path: string; visitors: number }[]; by_source: { source: string; visitors: number }[]; buffered: number }> {
    const since = Date.now() - 5 * 60_000;
    const recent = this.live.filter((e) => e.ts >= since);
    const count = (key: (e: LiveEvent) => string) => {
      const m = new Map<string, Set<string>>();
      for (const e of recent) {
        const k = key(e);
        if (!m.has(k)) m.set(k, new Set());
        m.get(k)!.add(e.visitor);
      }
      return [...m.entries()].map(([k, v]) => ({ k, n: v.size })).sort((a, b) => b.n - a.n).slice(0, 10);
    };
    return {
      online: this.online(),
      events: [...this.live].reverse().slice(0, 50),
      by_path: count((e) => e.path).map((x) => ({ path: x.k, visitors: x.n })),
      by_source: count((e) => e.source).map((x) => ({ source: x.k, visitors: x.n })),
      buffered: this.bufferCount ?? this.countBuffer(),
    };
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify({ type: "hello", online: this.online(), events: [...this.live].reverse().slice(0, 50) }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    if (msg === "ping") ws.send(JSON.stringify({ type: "pong", online: this.online() }));
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code, "bye");
    } catch {
      /* already closed */
    }
  }

  // ───────────── payments (called by the webhook handler) ─────────────

  async notifyPayment(p: { usd: number; kind: string; product: string | null; source: string | null; country: string | null; platform: string | null; provider: string }): Promise<void> {
    this.broadcast({ type: "payment", ...p, ts: Date.now() });
    const cfg = await this.config();
    if (!cfg) return;
    const verb = p.usd < 0 ? "Refund" : "Payment received";
    const where = [p.platform, p.country].filter(Boolean).join(", ");
    await dispatch(cfg, "payment", `${verb}: ${money(Math.abs(p.usd))}${p.product ? ` (${p.product})` : ""} via ${p.provider}${where ? `, ${where}` : ""}. Came from: ${p.source ?? "unknown"}.`, (r) => Math.abs(p.usd) >= Number(r.params.min_usd ?? 0));
  }

  // ───────────── alerts that watch the event stream ─────────────

  private async afterEvents(events: StoredEvent[], cfg: RoomConfig): Promise<void> {
    if (cfg.rules.length === 0) return;
    // New error groups
    if (cfg.rules.some((r) => r.kind === "new_error")) {
      for (const e of events) {
        if (e.name !== "$error" && e.name !== "$crash") continue;
        const fp = String(e.props?.fingerprint ?? e.props?.message ?? "unknown").slice(0, 400);
        const seen = this.ctx.storage.sql.exec(`select 1 from known_errors where fp = ?`, fp).toArray().length > 0;
        if (seen) continue;
        this.ctx.storage.sql.exec(`insert or ignore into known_errors (fp) values (?)`, fp);
        this.ctx.waitUntil(dispatch(cfg, "new_error", `New error on ${e.path || e.platform}: ${String(e.props?.message ?? fp).slice(0, 300)} (${[e.browser, e.os].filter(Boolean).join(", ")})`));
      }
    }
    // Traffic spikes: new sessions in the last 30 min vs the same half hour on previous days
    const entries = events.filter((e) => e.is_entry).length;
    if (entries > 0 && cfg.rules.some((r) => r.kind === "spike")) await this.trackSpike(entries, cfg);
  }

  private async trackSpike(entries: number, cfg: RoomConfig): Promise<void> {
    const now = Date.now();
    const slot = Math.floor(now / (30 * 60_000)); // half-hour slots
    const counts = (await this.ctx.storage.get<Record<string, number>>("slots")) ?? {};
    counts[slot] = (counts[slot] ?? 0) + entries;
    for (const k of Object.keys(counts)) if (Number(k) < slot - 8 * 48) delete counts[k];
    await this.ctx.storage.put("slots", counts);
    const history = [1, 2, 3, 4, 5, 6, 7].map((d) => counts[slot - d * 48] ?? 0);
    const avg = history.reduce((a, b) => a + b, 0) / history.length;
    const current = counts[slot]!;
    const lastAlert = (await this.ctx.storage.get<number>("spike_alert_at")) ?? 0;
    if (now - lastAlert < 6 * 3600_000) return;
    for (const rule of cfg.rules.filter((r) => r.kind === "spike")) {
      const factor = Number(rule.params.factor ?? 3);
      const min = Number(rule.params.min_visits ?? 20);
      if (current >= min && current >= Math.max(1, avg) * factor) {
        await this.ctx.storage.put("spike_alert_at", now);
        const top = this.live.filter((e) => e.ts >= now - 30 * 60_000);
        const sources = new Map<string, number>();
        for (const e of top) sources.set(e.source, (sources.get(e.source) ?? 0) + 1);
        const best = [...sources.entries()].sort((a, b) => b[1] - a[1])[0];
        this.ctx.waitUntil(dispatch(cfg, "spike", `Traffic spike: ${current} visits in the last 30 minutes (usual: ${avg.toFixed(1)})${best ? `, mostly from ${best[0]}` : ""}.`, (r) => r.id === rule.id));
        return;
      }
    }
  }

  // ───────────── flushing to Postgres ─────────────

  /** Writes everything buffered to Postgres. Called hourly by the alarm, and before the dashboard reads. */
  async flush(): Promise<{ written: number }> {
    if (this.flushing) {
      await this.flushing;
    }
    const run = this.doFlush();
    this.flushing = run;
    try {
      return await run;
    } finally {
      this.flushing = null;
    }
  }

  private async doFlush(): Promise<{ written: number }> {
    const rows = this.ctx.storage.sql.exec<{ id: number; data: string }>(`select id, data from buffer order by id limit 2000`).toArray();
    const pendingUptime = (await this.ctx.storage.get<PendingUptime[]>("pending_uptime")) ?? [];
    const counters = await this.ctx.storage.list<Record<string, number>>({ prefix: "count:" });
    if (rows.length === 0 && pendingUptime.length === 0) return { written: 0 };

    const events: StoredEvent[] = rows.flatMap((r) => JSON.parse(r.data) as StoredEvent[]);
    const sql = await openDb(this.env);
    try {
      await writeBatch(sql, events);
      // App installs opened from a website link: the install inherits the web visit's source.
      for (const e of events) {
        const web = e.props?.$web_visitor;
        if (typeof web === "string" && e.platform !== "web") await linkWebVisitor(sql, e.project_id, e.visitor_id, web);
      }
      for (const u of pendingUptime) {
        await sql.query(
          `insert into uptime_hourly (monitor_id, hour, checks, failures, avg_ms, max_ms) values ($1, $2, $3, $4, $5, $6)
           on conflict (monitor_id, hour) do update set
             avg_ms = ((uptime_hourly.avg_ms * uptime_hourly.checks) + (excluded.avg_ms * excluded.checks)) / greatest(1, uptime_hourly.checks + excluded.checks),
             checks = uptime_hourly.checks + excluded.checks,
             failures = uptime_hourly.failures + excluded.failures,
             max_ms = greatest(uptime_hourly.max_ms, excluded.max_ms)`,
          [u.monitor_id, u.hour, u.checks, u.failures, u.avg_ms, u.max_ms],
        ).catch(() => {}); // monitor deleted meanwhile
      }
      const projectId = this.cfg?.project.id ?? (await this.ctx.storage.get<string>("project_id"));
      if (projectId) {
        for (const [key, c] of counters) {
          const day = key.slice("count:".length);
          await sql.query(
            `insert into usage_daily (day, project_id, events, requests) values ($1, $2, $3, $4)
             on conflict (day, project_id) do update set events = excluded.events, requests = excluded.requests`,
            [day, projectId, c.events ?? 0, c.requests ?? 0],
          );
        }
      }
    } catch (e) {
      await sql.close();
      // Postgres asleep, paused or unreachable: keep everything and try again later.
      await this.ctx.storage.setAlarm(Date.now() + FLUSH_RETRY_MS);
      throw e;
    }
    await sql.close();

    if (rows.length > 0) {
      const maxId = rows[rows.length - 1]!.id;
      this.ctx.storage.sql.exec(`delete from buffer where id <= ?`, maxId);
    }
    if (pendingUptime.length > 0) await this.ctx.storage.delete("pending_uptime");
    const today = new Date().toISOString().slice(0, 10);
    for (const [key] of counters) if (key !== `count:${today}`) await this.ctx.storage.delete(key);
    // forget web sessions that ended (app installs stay: they tell first launch from later ones)
    this.ctx.storage.sql.exec(`delete from sessions where last < ? and visitor not like 'app:%'`, Date.now() - 31 * 60_000);
    for (const [v, s] of this.sessions) if (Date.now() - s.last > 31 * 60_000) this.sessions.delete(v);

    this.bufferCount = this.countBuffer();
    if (this.bufferCount > 0) await this.ctx.storage.setAlarm(Date.now() + 1000);
    return { written: events.length };
  }

  async alarm(): Promise<void> {
    try {
      await this.flush();
    } catch (e) {
      console.error("flush failed, will retry", e);
    }
  }

  // ───────────── uptime ─────────────

  /** Called every minute by the scheduler (only for projects with monitors). */
  async tick(): Promise<{ checked: number }> {
    const cfg = await this.config();
    if (!cfg || cfg.monitors.length === 0) return { checked: 0 };
    const now = Date.now();
    const states = (await this.ctx.storage.get<Record<string, MonitorState>>("monitors")) ?? {};
    let checked = 0;
    const due = cfg.monitors.filter((m) => now - (states[m.id]?.last_check ?? 0) >= m.interval_min * 60_000 - 5000);
    const results = await Promise.all(due.map((m) => this.check(m)));
    const pending = (await this.ctx.storage.get<PendingUptime[]>("pending_uptime")) ?? [];
    for (let i = 0; i < due.length; i++) {
      const m = due[i]!;
      const r = results[i]!;
      checked++;
      const hour = new Date(Math.floor(now / 3600_000) * 3600_000).toISOString();
      let s = states[m.id] ?? { fails: 0, down: false, incident_id: null, last_check: 0, last_ok: null, last_ms: null, last_error: null, hour, checks: 0, failures: 0, sum_ms: 0, max_ms: 0 };
      if (s.hour !== hour && s.checks > 0) {
        pending.push({ monitor_id: m.id, hour: s.hour, checks: s.checks, failures: s.failures, avg_ms: Math.round(s.sum_ms / s.checks), max_ms: s.max_ms });
        s = { ...s, hour, checks: 0, failures: 0, sum_ms: 0, max_ms: 0 };
      }
      s.hour = hour;
      s.last_check = now;
      s.last_ok = r.ok;
      s.last_ms = r.ms;
      s.last_error = r.error;
      s.checks++;
      s.sum_ms += r.ms;
      s.max_ms = Math.max(s.max_ms, r.ms);
      if (r.ok) {
        if (s.down) {
          s.down = false;
          await this.resolveIncident(m, s, cfg);
        }
        s.fails = 0;
      } else {
        s.failures++;
        s.fails++;
        if (!s.down && s.fails >= 2) {
          s.down = true;
          await this.openIncident(m, s, r.error ?? "failed", cfg);
        }
      }
      states[m.id] = s;
    }
    for (const id of Object.keys(states)) if (!cfg.monitors.some((m) => m.id === id)) delete states[id];
    await this.ctx.storage.put("monitors", states);
    if (pending.length > 0) {
      await this.ctx.storage.put("pending_uptime", pending);
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 60 * 60_000);
    }
    return { checked };
  }

  private async check(m: MonitorConfig): Promise<{ ok: boolean; ms: number; status: number | null; error: string | null }> {
    const start = Date.now();
    try {
      const res = await fetch(m.url, {
        method: m.method,
        redirect: "follow",
        headers: { "user-agent": "Stats-Uptime/1 (+monitor)" },
        signal: AbortSignal.timeout(m.timeout_ms),
        cf: { cacheTtl: 0 },
      } as RequestInit);
      const ms = Date.now() - start;
      const statusOk = m.expect_status ? res.status === m.expect_status : res.status < 400;
      if (!statusOk) return { ok: false, ms, status: res.status, error: `HTTP ${res.status}` };
      if (m.keyword && m.method === "GET") {
        const body = await res.text();
        if (!body.includes(m.keyword)) return { ok: false, ms, status: res.status, error: `keyword "${m.keyword}" missing` };
      } else {
        await res.body?.cancel();
      }
      return { ok: true, ms, status: res.status, error: null };
    } catch (e) {
      return { ok: false, ms: Date.now() - start, status: null, error: e instanceof Error ? (e.name === "TimeoutError" ? "timed out" : e.message) : "failed" };
    }
  }

  private async openIncident(m: MonitorConfig, s: MonitorState, cause: string, cfg: RoomConfig): Promise<void> {
    const id = randomHex(6);
    s.incident_id = id;
    this.broadcast({ type: "incident", monitor: m.name, state: "down", cause });
    try {
      const sql = await openDb(this.env);
      try {
        await sql.query(`insert into incidents (id, monitor_id, started_at, cause) values ($1, $2, now(), $3)`, [id, m.id, cause]);
      } finally {
        await sql.close();
      }
    } catch (e) {
      console.error("could not record incident", e);
    }
    this.ctx.waitUntil(dispatch(cfg, "monitor", `${m.name} is DOWN: ${cause} (${m.url})`));
  }

  private async resolveIncident(m: MonitorConfig, s: MonitorState, cfg: RoomConfig): Promise<void> {
    const id = s.incident_id;
    s.incident_id = null;
    this.broadcast({ type: "incident", monitor: m.name, state: "up" });
    if (id) {
      try {
        const sql = await openDb(this.env);
        try {
          await sql.query(`update incidents set resolved_at = now() where id = $1`, [id]);
        } finally {
          await sql.close();
        }
      } catch (e) {
        console.error("could not resolve incident", e);
      }
    }
    this.ctx.waitUntil(dispatch(cfg, "monitor", `${m.name} is back UP (${m.url})`));
  }

  async monitorStates(): Promise<Record<string, MonitorState>> {
    return (await this.ctx.storage.get<Record<string, MonitorState>>("monitors")) ?? {};
  }

  async usage(): Promise<Record<string, Record<string, number>>> {
    const out: Record<string, Record<string, number>> = {};
    for (const [k, v] of await this.ctx.storage.list<Record<string, number>>({ prefix: "count:" })) out[k.slice(6)] = v;
    return out;
  }

  async countRequest(): Promise<void> {
    await this.bumpCounter("requests", 1);
  }

  /** Sends any configured alert through every channel; used by the "send test alert" button. */
  async testAlert(channelId: string): Promise<string | null> {
    const cfg = await this.config();
    const ch = cfg?.channels.find((c) => c.id === channelId);
    if (!ch) return "channel not found";
    const { sendToChannel } = await import("./alerts.js");
    return sendToChannel(ch, `${cfg!.project.name}: test alert from Stats ✓`);
  }

  async sendDigest(text: string): Promise<void> {
    const cfg = await this.config();
    if (cfg) await dispatch(cfg, "daily_digest", text);
  }

  async sendUsageWarning(text: string): Promise<void> {
    const cfg = await this.config();
    if (cfg) await dispatch(cfg, "usage", text);
  }
}

function randomSessionId(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return new DataView(b.buffer).getBigInt64(0).toString();
}
