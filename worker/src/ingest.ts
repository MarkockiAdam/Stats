import { parseSiteKey, type AppPayload, type WebPayload } from "@stats/core";
import type { Env } from "./env.js";
import { roomFor } from "./env.js";
import type { Geo } from "./enrich.js";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

function reply(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json", "cache-control": "no-store" },
  });
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

function geoOf(request: Request): Geo {
  const cf = (request as any).cf ?? {};
  const country = typeof cf.country === "string" && cf.country !== "T1" && cf.country !== "XX" ? cf.country : null;
  return {
    country,
    region: typeof cf.region === "string" ? cf.region : null,
    city: typeof cf.city === "string" ? cf.city : null,
  };
}

async function readJson(request: Request, max: number): Promise<any | null> {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > max) return null;
  const text = await request.text();
  if (text.length > max) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** POST /e: one event from the web script. Answers 202 quickly; never errors loudly. */
export async function ingestWeb(request: Request, env: Env): Promise<Response> {
  const payload = (await readJson(request, 32_768)) as WebPayload | null;
  if (!payload) return reply(400, { error: "bad payload" });
  const key = parseSiteKey(payload.k);
  if (!key) return reply(400, { error: "bad site key" });
  const ip = request.headers.get("cf-connecting-ip") ?? request.headers.get("x-real-ip") ?? "0.0.0.0";
  const ua = request.headers.get("user-agent") ?? "";
  const lang = (request.headers.get("accept-language") ?? "").split(",")[0]?.trim().slice(0, 20) || null;
  try {
    const r = await roomFor(env, key.projectId).ingestWeb({ projectId: key.projectId, propertyId: key.propertyId, payload, ip, ua, geo: geoOf(request), lang });
    // The visitor token lets a site pass the visitor into checkout (see sdk-web).
    return r.ok ? reply(202, { v: r.visitor }) : reply(202, { ignored: r.reason });
  } catch (e) {
    console.error("ingest web", e);
    return reply(202, { ignored: "temporarily unavailable" });
  }
}

/** POST /e/app: a batch of events from an app SDK. */
export async function ingestApp(request: Request, env: Env): Promise<Response> {
  const payload = (await readJson(request, 524_288)) as AppPayload | null;
  if (!payload) return reply(400, { error: "bad payload" });
  const key = parseSiteKey(payload.k);
  if (!key) return reply(400, { error: "bad app key" });
  try {
    const r = await roomFor(env, key.projectId).ingestApp({ projectId: key.projectId, propertyId: key.propertyId, payload, geo: geoOf(request) });
    // 400 only for things a retry can't fix; the SDK drops the batch then.
    if (!r.ok && (r.reason === "invalid install_id" || r.reason === "unknown app key")) return reply(400, { error: r.reason });
    return reply(r.ok ? 202 : 503, r.ok ? { accepted: r.accepted } : { error: r.reason });
  } catch (e) {
    console.error("ingest app", e);
    return reply(503, { error: "temporarily unavailable" });
  }
}

/** POST /c: an AI crawler hit, reported by a site's server or middleware ({k, ua, u}). */
export async function ingestCrawl(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 8_192);
  const key = parseSiteKey(body?.k);
  if (!key || typeof body?.ua !== "string" || typeof body?.u !== "string") return reply(400, { error: "bad payload" });
  try {
    const r = await roomFor(env, key.projectId).ingestCrawl({ projectId: key.projectId, propertyId: key.propertyId, ua: body.ua, url: body.u, geo: geoOf(request) });
    return reply(202, r.ok ? { ok: true } : { ignored: r.reason });
  } catch {
    return reply(202, { ignored: "temporarily unavailable" });
  }
}
