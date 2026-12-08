// A small MCP server (Streamable HTTP, stateless, JSON responses) so Claude or any MCP client
// can ask questions of the data: "which source brought the most revenue last month?".
// Auth: an API key (sk_…) as a Bearer token.

import {
  aiTraffic,
  attribution,
  breakdown,
  DIMENSIONS,
  errorGroups,
  funnel,
  overview,
  paymentsFeed,
  portfolio,
  revenueSummary,
  timeseries,
  uptimeSummary,
  type Sql,
} from "@stats/db";
import type { Env } from "./env.js";
import { roomFor } from "./env.js";
import { openDb } from "./db.js";
import { authenticate, AuthError, type Principal } from "./auth.js";
import { filtersFrom, resolveRange } from "./api/period.js";

const PROTOCOL = "2025-06-18";

const period = {
  type: "string",
  description: "today, yesterday, 24h, 7d, 30d (default), 90d, 12m, mtd, ytd, all, or custom with from/to",
  enum: ["today", "yesterday", "24h", "7d", "30d", "90d", "12m", "mtd", "ytd", "all", "custom"],
};
const projectArg = { type: "string", description: "Project id from list_projects" };
const dateArg = { type: "string", description: "YYYY-MM-DD, only with period=custom" };
const filtersArg = {
  type: "object",
  description: "Optional filters, e.g. {\"channel\":\"ai\",\"country\":\"PL\",\"platform\":\"ios\"}",
  additionalProperties: { type: "string" },
};
const base = { project_id: projectArg, period, from: dateArg, to: dateArg, filters: filtersArg };

const TOOLS = [
  {
    name: "list_projects",
    description: "All projects with their properties (websites and apps) and 30-day headline numbers: visitors, revenue, MRR, open incidents.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "overview",
    description: "Visitors, visits, pageviews, bounce rate, visit length, revenue, payers and conversion for a period, with the previous period for comparison.",
    inputSchema: { type: "object", properties: base, required: ["project_id"] },
  },
  {
    name: "timeseries",
    description: "Visitors, pageviews and revenue over time (hourly, daily, weekly or monthly buckets picked from the period).",
    inputSchema: { type: "object", properties: base, required: ["project_id"] },
  },
  {
    name: "breakdown",
    description: "Top values of one dimension with visitors and the revenue they brought.",
    inputSchema: {
      type: "object",
      properties: { ...base, dimension: { type: "string", enum: DIMENSIONS }, limit: { type: "number" } },
      required: ["project_id", "dimension"],
    },
  },
  {
    name: "revenue_attribution",
    description: "Which channels, sources, campaigns, referrers or landing pages brought paying customers: visitors, payers, revenue, revenue per visitor, LTV, days to pay, refund rate.",
    inputSchema: {
      type: "object",
      properties: {
        ...base,
        by: { type: "string", enum: ["channel", "source", "campaign", "referrer", "landing", "medium"] },
        model: { type: "string", enum: ["first", "last"], description: "first touch (default) or last non-direct touch" },
      },
      required: ["project_id"],
    },
  },
  {
    name: "revenue",
    description: "Revenue summary: gross, refunds, net, MRR, active subscriptions, new vs renewals, by provider and by product.",
    inputSchema: { type: "object", properties: base, required: ["project_id"] },
  },
  {
    name: "payments",
    description: "Recent individual payments with where each customer came from.",
    inputSchema: { type: "object", properties: { ...base, limit: { type: "number" } }, required: ["project_id"] },
  },
  {
    name: "funnel",
    description: "Conversion through ordered steps. Steps: {kind:'page',path} (path may end with *), {kind:'event',name}, {kind:'payment'}.",
    inputSchema: {
      type: "object",
      properties: {
        ...base,
        steps: { type: "array", items: { type: "object" }, minItems: 2, maxItems: 10 },
        window_hours: { type: "number" },
      },
      required: ["project_id", "steps"],
    },
  },
  {
    name: "errors",
    description: "JavaScript errors and app crashes grouped by fingerprint, with counts and affected visitors.",
    inputSchema: { type: "object", properties: base, required: ["project_id"] },
  },
  {
    name: "uptime",
    description: "Uptime percentage, response times and incidents per monitor.",
    inputSchema: { type: "object", properties: base, required: ["project_id"] },
  },
  {
    name: "ai_traffic",
    description: "Visitors referred by AI assistants (ChatGPT, Claude, Perplexity…) and AI crawler hits.",
    inputSchema: { type: "object", properties: base, required: ["project_id"] },
  },
  {
    name: "realtime",
    description: "Who is on the site or in the app right now, and the latest events.",
    inputSchema: { type: "object", properties: { project_id: projectArg }, required: ["project_id"] },
  },
];

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: any;
}

function rpc(id: RpcRequest["id"], result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}
function rpcError(id: RpcRequest["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

export async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") return new Response("This MCP endpoint speaks Streamable HTTP without server-sent events; POST JSON-RPC.", { status: 405, headers: { allow: "POST" } });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  let body: RpcRequest | RpcRequest[];
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "parse error"), { status: 400 });
  }
  const sql = await openDb(env);
  try {
    let who: Principal;
    try {
      who = await authenticate(sql, env, request, new URL(request.url));
    } catch (e) {
      const status = e instanceof AuthError ? e.status : 401;
      return Response.json(rpcError(null, -32001, e instanceof Error ? e.message : "unauthorized"), {
        status,
        headers: { "www-authenticate": 'Bearer realm="stats", error="invalid_token"' },
      });
    }
    const batch = Array.isArray(body) ? body : [body];
    const out = [];
    for (const msg of batch) {
      const r = await handleOne(sql, env, who, msg);
      if (r) out.push(r);
    }
    if (out.length === 0) return new Response(null, { status: 202 });
    return Response.json(Array.isArray(body) ? out : out[0]);
  } finally {
    await sql.close();
  }
}

async function handleOne(sql: Sql, env: Env, who: Principal, msg: RpcRequest) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id, -32600, "invalid request");
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case "initialize":
      return rpc(msg.id, {
        protocolVersion: PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "stats", version: "0.1.0" },
        instructions:
          "Analytics and revenue attribution across the user's websites and apps. Start with list_projects to get project ids. Money is in USD. Periods are in each project's time zone.",
      });
    case "ping":
      return rpc(msg.id, {});
    case "tools/list":
      return rpc(msg.id, { tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name as string;
      const args = (msg.params?.arguments ?? {}) as Record<string, any>;
      try {
        const data = await callTool(sql, env, who, name, args);
        return rpc(msg.id, { content: [{ type: "text", text: JSON.stringify(data, null, 1) }], structuredContent: Array.isArray(data) ? { items: data } : data });
      } catch (e) {
        return rpc(msg.id, { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
    default:
      if (isNotification) return null; // notifications/initialized and friends
      return rpcError(msg.id, -32601, `unknown method ${msg.method}`);
  }
}

async function callTool(sql: Sql, env: Env, who: Principal, name: string, args: Record<string, any>): Promise<any> {
  if (name === "list_projects") {
    const props = await sql.query(
      `select pr.project_id, pr.id, pr.kind, pr.name, pr.domains, pr.app_store_id from properties pr join projects p on p.id = pr.project_id where p.workspace_id = $1`,
      [who.workspaceId],
    );
    const rows = await portfolio(sql, who.workspaceId);
    return rows.map(({ spark: _s, ...r }) => ({ ...r, properties: props.filter((x: any) => x.project_id === r.project.id) }));
  }
  if (!TOOLS.some((t) => t.name === name)) throw new Error(`unknown tool ${name}`);
  const [p] = await sql.query<{ id: string; timezone: string }>(`select id, timezone from projects where id = $1 and workspace_id = $2`, [String(args.project_id ?? ""), who.workspaceId]);
  if (!p) throw new Error("project not found; call list_projects for ids");
  if (name === "realtime") return roomFor(env, p.id).realtime();

  await roomFor(env, p.id)
    .flush()
    .catch(() => {});
  const q = new URLSearchParams();
  for (const k of ["period", "from", "to"]) if (typeof args[k] === "string") q.set(k, args[k]);
  if (args.filters && typeof args.filters === "object") for (const [k, v] of Object.entries(args.filters)) q.set(`f.${k}`, String(v));
  const { range, interval } = resolveRange(q, p.timezone);
  const f = filtersFrom(q);

  switch (name) {
    case "overview": {
      const { previousRange } = await import("@stats/db");
      return { range, current: await overview(sql, p.id, range, f), previous: await overview(sql, p.id, previousRange(range), f) };
    }
    case "timeseries":
      return { range, interval, series: await timeseries(sql, p.id, range, interval, f) };
    case "breakdown":
      if (!DIMENSIONS.includes(args.dimension)) throw new Error(`dimension must be one of ${DIMENSIONS.join(", ")}`);
      return { range, rows: await breakdown(sql, p.id, range, args.dimension, f, Math.min(100, Number(args.limit ?? 20))) };
    case "revenue_attribution":
      return { range, rows: await attribution(sql, p.id, range, args.by ?? "channel", args.model === "last" ? "last" : "first", f) };
    case "revenue":
      return { range, ...(await revenueSummary(sql, p.id, range, f)) };
    case "payments":
      return paymentsFeed(sql, p.id, range, { limit: Math.min(100, Number(args.limit ?? 25)) });
    case "funnel":
      return { range, ...(await funnel(sql, p.id, range, args.steps, Number(args.window_hours ?? 24), f)) };
    case "errors":
      return { range, groups: await errorGroups(sql, p.id, range, f) };
    case "uptime":
      return { range, ...(await uptimeSummary(sql, p.id, range)) };
    case "ai_traffic":
      return { range, ...(await aiTraffic(sql, p.id, range, f)) };
  }
  throw new Error(`unknown tool ${name}`);
}
