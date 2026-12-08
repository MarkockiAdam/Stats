import { Hono } from "hono";
import type { Env } from "./env.js";
import { api } from "./api/routes.js";
import { ingestApp, ingestCrawl, ingestWeb, preflight } from "./ingest.js";
import { handleWebhook, json } from "./money.js";
import { handleMcp } from "./mcp.js";
import { withDb } from "./db.js";
import { scheduled } from "./cron.js";

export { ProjectRoom } from "./room.js";
export { Scheduler } from "./scheduler.js";

const app = new Hono<{ Bindings: Env }>();

// Ingest: hot path, no database.
app.options("/e", () => preflight());
app.options("/e/app", () => preflight());
app.options("/c", () => preflight());
app.post("/e", (c) => ingestWeb(c.req.raw, c.env));
app.post("/e/app", (c) => ingestApp(c.req.raw, c.env));
app.post("/c", (c) => ingestCrawl(c.req.raw, c.env));

// Payment provider webhooks.
app.post("/hooks/:provider/:connection", async (c) => {
  const provider = c.req.param("provider");
  const id = c.req.param("connection");
  if (!/^[a-z]+$/.test(provider) || !/^[\w-]{6,64}$/.test(id)) return json({ error: "not found" }, 404);
  try {
    return await withDb(c.env, (sql) => handleWebhook(sql, c.env, provider, id, c.req.raw));
  } catch (e) {
    console.error("webhook", e);
    return json({ error: "temporarily unavailable" }, 503);
  }
});

app.all("/mcp", (c) => handleMcp(c.req.raw, c.env));

/** Cheap liveness check; ?db=1 also checks the database (wakes it). */
app.get("/health", async (c) => {
  if (c.req.query("db") !== "1") return c.json({ ok: true });
  try {
    await withDb(c.env, (sql) => sql.query("select 1"));
    return c.json({ ok: true, db: true });
  } catch (e) {
    return c.json({ ok: false, db: false, error: e instanceof Error ? e.message : String(e) }, 503);
  }
});

app.route("/api", api);

app.notFound((c) => (c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.json({ error: "not found" }, 404)));

export default {
  fetch: app.fetch,
  scheduled,
} satisfies ExportedHandler<Env>;
