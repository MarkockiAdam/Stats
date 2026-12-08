// Pure functions that turn what a site or app sends into stored events.
// No Cloudflare APIs here, so they are unit-tested directly.

import {
  classifyTraffic,
  cleanEventName,
  cleanUrl,
  deviceFromWidth,
  hostOf,
  hostMatches,
  parseUA,
  sanitizeProps,
  type AppPayload,
  type Channel,
  type Platform,
  type PropertyConfig,
  type StoredEvent,
  type TrafficSource,
  type WebPayload,
} from "@stats/core";

export const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

export interface Geo {
  country: string | null;
  region: string | null;
  city: string | null;
}

/** What a room remembers about a visitor's current session. */
export interface SessionState {
  session_id: string;
  started: number;
  last: number;
  traffic: TrafficSource;
  entry_path: string;
  /** last time this row was written to storage; rows are rewritten at most every few minutes */
  saved: number;
}

export type WebCheck =
  | { ok: true; url: NonNullable<ReturnType<typeof cleanUrl>>; name: string }
  | { ok: false; reason: string };

/** Validates a web payload against its property (domain allow-list). */
export function checkWebPayload(p: WebPayload, property: PropertyConfig): WebCheck {
  const name = cleanEventName(p.n);
  if (!name) return { ok: false, reason: "missing event name" };
  const url = typeof p.u === "string" ? cleanUrl(p.u) : null;
  if (!url) return { ok: false, reason: "invalid url" };
  if (property.domains.length > 0) {
    const local = url.host === "localhost" || url.host === "127.0.0.1" || url.host.endsWith(".localhost");
    if (!local && !property.domains.some((d) => hostMatches(url.host, d))) return { ok: false, reason: `domain ${url.host} not allowed` };
  }
  return { ok: true, url, name };
}

/**
 * Decides whether this hit continues the visitor's session or starts a new one.
 * A new session starts after 30 minutes idle, or when a visit arrives from a different
 * external source (a new campaign or referrer) mid-session.
 */
export function nextSession(
  prev: SessionState | null,
  now: number,
  traffic: TrafficSource,
  path: string,
  newId: () => string,
): { state: SessionState; isNew: boolean } {
  const external = traffic.channel !== "direct";
  const changedSource =
    prev !== null &&
    external &&
    (traffic.source !== prev.traffic.source || (traffic.campaign ?? null) !== (prev.traffic.campaign ?? null));
  if (!prev || now - prev.last > SESSION_TIMEOUT_MS || changedSource) {
    return { state: { session_id: newId(), started: now, last: now, traffic, entry_path: path, saved: 0 }, isNew: true };
  }
  return { state: { ...prev, last: Math.max(prev.last, now) }, isNew: false };
}

export function webEvent(args: {
  projectId: string;
  property: PropertyConfig;
  payload: WebPayload;
  name: string;
  url: NonNullable<ReturnType<typeof cleanUrl>>;
  visitorId: string;
  session: SessionState;
  isEntry: boolean;
  now: number;
  geo: Geo;
  ua: string;
  lang: string | null;
}): StoredEvent {
  const { payload: p, session, url } = args;
  const ua = parseUA(args.ua);
  const props = sanitizeProps(p.p);
  const t = session.traffic;
  return {
    project_id: args.projectId,
    property_id: args.property.id,
    platform: "web",
    ts: args.now,
    name: args.name,
    visitor_id: args.visitorId,
    session_id: session.session_id,
    is_entry: args.isEntry,
    user_id: typeof p.uid === "string" && p.uid ? p.uid.slice(0, 200) : null,
    path: url.path,
    channel: t.channel,
    source: t.source,
    referrer: t.referrer,
    medium: t.medium,
    campaign: t.campaign,
    content: t.content,
    term: t.term,
    country: args.geo.country,
    region: args.geo.region,
    city: args.geo.city,
    browser: ua.browser,
    os: ua.os,
    os_version: ua.osVersion || null,
    device: deviceFromWidth(typeof p.w === "number" ? p.w : undefined, ua.device),
    app_version: null,
    locale: args.lang,
    duration_ms: typeof p.d === "number" && p.d >= 0 ? Math.min(Math.round(p.d), 6 * 3600_000) : null,
    scroll_pct: typeof p.s === "number" && p.s >= 0 ? Math.min(100, Math.round(p.s)) : null,
    props,
  };
}

/** Where a web hit came from, ignoring the site's own domains. */
export function webTraffic(payload: WebPayload, url: NonNullable<ReturnType<typeof cleanUrl>>, property: PropertyConfig): TrafficSource {
  return classifyTraffic({
    referrerHost: hostOf(payload.r),
    utm: url.utm,
    clickIds: url.clickIds,
    siteHosts: [url.host, ...property.domains],
  });
}

export function appTraffic(ads: { attribution?: boolean; campaignId?: number | string; orgId?: number | string; adGroupId?: number | string; keywordId?: number | string } | null, link?: { source?: string; campaign?: string; medium?: string } | null): TrafficSource {
  if (link && (link.source || link.campaign)) {
    const t = classifyTraffic({ referrerHost: null, utm: { source: link.source, campaign: link.campaign, medium: link.medium } });
    return t;
  }
  if (ads?.attribution) {
    return {
      channel: "search_ads",
      source: "Apple Search Ads",
      referrer: null,
      medium: "cpc",
      campaign: ads.campaignId !== undefined ? String(ads.campaignId) : null,
      content: ads.adGroupId !== undefined ? String(ads.adGroupId) : null,
      term: ads.keywordId !== undefined ? String(ads.keywordId) : null,
    };
  }
  return { channel: "app_store", source: "App Store", referrer: null, medium: null, campaign: null, content: null, term: null };
}

export const DIRECT: TrafficSource = { channel: "direct" as Channel, source: "Direct", referrer: null, medium: null, campaign: null, content: null, term: null };

export function appEvent(args: {
  projectId: string;
  property: PropertyConfig;
  payload: AppPayload;
  e: AppPayload["events"][number];
  name: string;
  visitorId: string;
  sessionId: string;
  isEntry: boolean;
  traffic: TrafficSource;
  geo: Geo;
  now: number;
}): StoredEvent {
  const { payload: p, e } = args;
  // Trust the device clock only within reason: offline batches may be days old, never in the future.
  const ts = typeof e.ts === "number" && e.ts > args.now - 30 * 86400_000 && e.ts <= args.now + 60_000 ? Math.min(e.ts, args.now) : args.now;
  const platform: Platform = args.property.kind;
  const device = p.app?.device === "tablet" || p.app?.device === "mobile" || p.app?.device === "desktop" ? p.app.device : platform === "macos" ? "desktop" : "mobile";
  const t = args.traffic;
  return {
    project_id: args.projectId,
    property_id: args.property.id,
    platform,
    ts,
    name: args.name,
    visitor_id: args.visitorId,
    session_id: args.sessionId,
    is_entry: args.isEntry,
    user_id: typeof p.user_id === "string" && p.user_id ? p.user_id.slice(0, 200) : null,
    path: typeof e.screen === "string" ? e.screen.slice(0, 200) : "",
    channel: t.channel,
    source: t.source,
    referrer: t.referrer,
    medium: t.medium,
    campaign: t.campaign,
    content: t.content,
    term: t.term,
    country: args.geo.country,
    region: args.geo.region,
    city: args.geo.city,
    browser: null,
    os: (p.app?.os ?? (platform === "ios" ? "iOS" : platform === "macos" ? "macOS" : platform === "android" ? "Android" : null))?.slice(0, 40) ?? null,
    os_version: p.app?.os_version?.slice(0, 40) ?? null,
    device,
    app_version: p.app?.version?.slice(0, 40) ?? null,
    locale: p.app?.locale?.slice(0, 20) ?? null,
    duration_ms: typeof e.d === "number" && e.d >= 0 ? Math.min(Math.round(e.d), 24 * 3600_000) : null,
    scroll_pct: null,
    props: sanitizeProps(e.p),
  };
}

const UUIDISH = /^[0-9A-Za-z-]{8,64}$/;

export function validInstallId(id: unknown): id is string {
  return typeof id === "string" && UUIDISH.test(id);
}

/** Error fingerprint: normalized message + first frame, so the same bug groups together. */
export function errorFingerprint(message: string, source: string | undefined): string {
  const norm = message
    .replace(/\b0x[0-9a-f]+\b/gi, "0x?")
    .replace(/\b\d+\b/g, "?")
    .replace(/(["'`]).*?\1/g, "'?'")
    .slice(0, 300);
  const src = (source ?? "").replace(/[?#].*$/, "").replace(/:\d+:\d+$/, "");
  return `${norm}|${src}`;
}
