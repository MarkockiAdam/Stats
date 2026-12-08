import type { Channel } from "./sources.js";

export type Platform = "web" | "ios" | "macos" | "android" | "server";
export const PLATFORMS: Platform[] = ["web", "ios", "macos", "android", "server"];

export type PropValue = string | number | boolean;
export type Props = Record<string, PropValue>;

/** One event as stored in Postgres (and buffered in the project room before that). */
export interface StoredEvent {
  project_id: string;
  property_id: string;
  platform: Platform;
  ts: number; // epoch ms
  name: string;
  visitor_id: string; // signed 64-bit as decimal string
  session_id: string;
  is_entry: boolean;
  user_id: string | null;
  path: string;
  channel: Channel;
  source: string;
  referrer: string | null;
  medium: string | null;
  campaign: string | null;
  content: string | null;
  term: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  browser: string | null;
  os: string | null;
  os_version: string | null;
  device: string | null;
  app_version: string | null;
  locale: string | null;
  duration_ms: number | null;
  scroll_pct: number | null;
  props: Props | null;
}

export type PaymentKind =
  | "new"
  | "renewal"
  | "one_time"
  | "upgrade"
  | "refund"
  | "chargeback"
  | "trial_start"
  | "trial_convert";

export type Provider = "stripe" | "revenuecat" | "appstore" | "manual" | "lemonsqueezy" | "paddle" | "polar";

/** One movement of money, the same shape whichever provider it came from. */
export interface NormalizedPayment {
  provider: Provider;
  provider_txn_id: string;
  original_txn_id: string | null;
  provider_customer_id: string | null;
  kind: PaymentKind;
  product_id: string | null;
  plan_interval: string | null;
  /** Major units in `currency` (e.g. 4.99). Negative for refunds. */
  gross: number;
  fees: number | null;
  net: number | null;
  currency: string;
  /** Converted when the provider already knows the USD value (RevenueCat does). */
  usd_gross: number | null;
  usd_net: number | null;
  country: string | null;
  platform: Platform | null;
  store: string | null;
  environment: "production" | "sandbox";
  occurred_at: number; // epoch ms
  /** Hints for attribution. */
  visitor_id: string | null;
  user_id: string | null;
  install_id: string | null;
  raw_type: string;
}

export interface SubscriptionState {
  provider: Provider;
  provider_subscription_id: string;
  provider_customer_id: string | null;
  product_id: string | null;
  status: "trialing" | "active" | "past_due" | "canceled" | "expired" | "paused";
  /** Monthly-normalized recurring amount in USD. */
  mrr_usd: number;
  currency: string | null;
  amount: number | null;
  interval: string | null;
  started_at: number | null;
  current_period_end: number | null;
  canceled_at: number | null;
  will_renew: boolean;
  environment: "production" | "sandbox";
  visitor_id: string | null;
  user_id: string | null;
}

/** What a website sends for one event. Short keys keep the request small. */
export interface WebPayload {
  k: string; // site key
  n: string; // event name
  u: string; // page URL
  r?: string; // referrer
  w?: number; // screen width
  p?: Props; // custom properties
  d?: number; // engaged time (ms) for the page being left
  s?: number; // scroll depth %
  uid?: string; // identify()
  bot?: 1; // navigator.webdriver
}

/** What an app sends: a batch of events from one install. */
export interface AppPayload {
  k: string;
  install_id: string;
  user_id?: string;
  app: {
    version?: string;
    build?: string;
    os?: string;
    os_version?: string;
    device?: string; // "mobile" | "tablet" | "desktop"
    model?: string;
    locale?: string;
  };
  adservices_token?: string;
  events: {
    n: string;
    ts: number;
    sid: string; // session id from the SDK
    screen?: string;
    p?: Props;
    d?: number;
  }[];
}

export interface PropertyConfig {
  id: string;
  kind: Platform;
  name: string;
  domains: string[];
  bundle_id: string | null;
}

export interface MonitorConfig {
  id: string;
  name: string;
  url: string;
  method: "GET" | "HEAD";
  expect_status: number | null;
  keyword: string | null;
  interval_min: number;
  timeout_ms: number;
}

export interface AlertChannelConfig {
  id: string;
  kind: "telegram" | "discord" | "slack" | "webhook";
  /** Decrypted target: webhook URL, or "botToken|chatId" for Telegram. */
  target: string;
}

export interface AlertRuleConfig {
  id: string;
  kind: "payment" | "monitor" | "spike" | "new_error" | "daily_digest" | "usage";
  channel_ids: string[];
  /** e.g. { min_usd: 1 } for payments, { factor: 3 } for spikes */
  params: Record<string, number | string | boolean>;
}

/** Everything a project room needs, pushed by the API whenever settings change. */
export interface RoomConfig {
  project: { id: string; name: string; timezone: string; currency: string };
  properties: PropertyConfig[];
  monitors: MonitorConfig[];
  channels: AlertChannelConfig[];
  rules: AlertRuleConfig[];
  version: number;
}

export function sanitizeProps(input: unknown, maxKeys = 30): Props | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out: Props = {};
  let n = 0;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (n >= maxKeys) break;
    const key = String(k).slice(0, 64);
    if (!key) continue;
    if (typeof v === "string") out[key] = v.slice(0, 500);
    else if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
    else if (typeof v === "boolean") out[key] = v;
    else continue;
    n++;
  }
  return n > 0 ? out : null;
}

export function cleanEventName(n: unknown): string | null {
  if (typeof n !== "string") return null;
  const t = n.trim().slice(0, 100);
  if (!t) return null;
  return t;
}
