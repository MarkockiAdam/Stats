import { importPKCS8, SignJWT } from "jose";
import { gunzip, parseTable } from "./util.js";

/**
 * App Store Connect API (https://developer.apple.com/documentation/appstoreconnectapi).
 * Two reports, both daily and aggregated (never per person):
 *  - Sales and Trends: units and proceeds per territory and product type
 *  - Analytics Reports "App Downloads Detailed": downloads per campaign (the `ct` on App Store links)
 *
 * Secrets: { issuer_id, key_id, private_key (.p8 contents), vendor_number }
 * Settings: { apps: [{ property_id, apple_id, sku? }] }
 */
export interface AppStoreSecrets {
  issuer_id: string;
  key_id: string;
  private_key: string;
  vendor_number?: string;
}

const API = "https://api.appstoreconnect.apple.com";

export async function appStoreToken(s: AppStoreSecrets, nowS = Math.floor(Date.now() / 1000)): Promise<string> {
  const key = await importPKCS8(s.private_key.trim(), "ES256");
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: s.key_id, typ: "JWT" })
    .setIssuer(s.issuer_id)
    .setIssuedAt(nowS)
    .setExpirationTime(nowS + 15 * 60)
    .setAudience("appstoreconnect-v1")
    .sign(key);
}

async function ascGet(token: string, path: string, fetchFn: typeof fetch, accept = "application/json"): Promise<Response> {
  return fetchFn(path.startsWith("http") ? path : `${API}${path}`, {
    headers: { authorization: `Bearer ${token}`, accept },
    signal: AbortSignal.timeout(20000),
  });
}

export async function checkAppStore(s: AppStoreSecrets, fetchFn: typeof fetch = fetch): Promise<string | null> {
  try {
    const token = await appStoreToken(s);
    const res = await ascGet(token, "/v1/apps?limit=1", fetchFn);
    return res.ok ? null : `App Store Connect answered ${res.status}`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export async function listApps(s: AppStoreSecrets, fetchFn: typeof fetch = fetch): Promise<{ id: string; name: string; bundle_id: string; sku: string }[]> {
  const token = await appStoreToken(s);
  const res = await ascGet(token, "/v1/apps?limit=200&fields[apps]=name,bundleId,sku", fetchFn);
  if (!res.ok) throw new Error(`App Store Connect answered ${res.status}`);
  const body = (await res.json()) as any;
  return (body.data ?? []).map((a: any) => ({ id: a.id, name: a.attributes?.name, bundle_id: a.attributes?.bundleId, sku: a.attributes?.sku }));
}

// Product Type Identifiers: https://developer.apple.com/help/app-store-connect/reference/product-type-identifiers
const DOWNLOAD_TYPES = new Set(["1", "1F", "1T", "F1", "1E", "1EP", "1EU"]);
const REDOWNLOAD_TYPES = new Set(["3", "3F", "3T", "F3"]);
const UPDATE_TYPES = new Set(["7", "7F", "7T", "F7"]);

export interface SalesRow {
  apple_id: string;
  parent_id: string;
  sku: string;
  territory: string;
  product_type: string;
  units: number;
  proceeds: number; // per unit, in proceeds currency
  proceeds_currency: string;
  downloads: number;
  redownloads: number;
  is_purchase: boolean;
}

export function parseSalesReport(tsv: string): SalesRow[] {
  return parseTable(tsv).map((r) => {
    const type = r["Product Type Identifier"] ?? "";
    const units = Number(r["Units"] ?? 0) || 0;
    return {
      apple_id: r["Apple Identifier"] ?? "",
      parent_id: r["Parent Identifier"] ?? "",
      sku: r["SKU"] ?? "",
      territory: r["Country Code"] ?? "",
      product_type: type,
      units,
      proceeds: Number(r["Developer Proceeds"] ?? 0) || 0,
      proceeds_currency: (r["Currency of Proceeds"] ?? "USD").toUpperCase(),
      downloads: DOWNLOAD_TYPES.has(type) ? units : 0,
      redownloads: REDOWNLOAD_TYPES.has(type) ? units : 0,
      is_purchase: !DOWNLOAD_TYPES.has(type) && !REDOWNLOAD_TYPES.has(type) && !UPDATE_TYPES.has(type),
    };
  });
}

/** One day of Sales and Trends. Apple answers 404 when there were no sales that day. */
export async function fetchSalesReport(s: AppStoreSecrets, day: string, fetchFn: typeof fetch = fetch): Promise<SalesRow[]> {
  if (!s.vendor_number) throw new Error("vendor_number is needed for sales reports");
  const token = await appStoreToken(s);
  const q = new URLSearchParams({
    "filter[frequency]": "DAILY",
    "filter[reportDate]": day,
    "filter[reportSubType]": "SUMMARY",
    "filter[reportType]": "SALES",
    "filter[vendorNumber]": s.vendor_number,
    "filter[version]": "1_1",
  });
  const res = await ascGet(token, `/v1/salesReports?${q}`, fetchFn, "application/a-gzip");
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Sales report ${day}: App Store Connect answered ${res.status}`);
  return parseSalesReport(await gunzip(await res.arrayBuffer()));
}

/** Rows of a sales report that belong to one app (its own downloads plus its in-app purchases). */
export function rowsForApp(rows: SalesRow[], app: { apple_id: string; sku?: string }, onlyApp: boolean): SalesRow[] {
  return rows.filter((r) => r.apple_id === app.apple_id || (!!app.sku && (r.parent_id === app.sku || r.sku === app.sku)) || (onlyApp && r.is_purchase));
}

// ───────────── Analytics Reports: downloads per campaign ─────────────

export interface CampaignRow {
  day: string;
  campaign: string;
  source_type: string;
  territory: string;
  downloads: number;
  redownloads: number;
}

export function parseDownloadsReport(text: string): CampaignRow[] {
  const agg = new Map<string, CampaignRow>();
  for (const r of parseTable(text)) {
    const kind = (r["Download Type"] ?? "").toLowerCase();
    const first = kind.includes("first");
    const re = kind.includes("redownload");
    if (!first && !re) continue;
    const day = r["Date"] ?? "";
    const row: CampaignRow = {
      day,
      campaign: r["Campaign"] ?? "",
      source_type: r["Source Type"] ?? "",
      territory: r["Territory"] ?? "",
      downloads: 0,
      redownloads: 0,
    };
    const key = `${row.day}|${row.campaign}|${row.source_type}|${row.territory}`;
    const cur = agg.get(key) ?? row;
    const n = Number(r["Counts"] ?? r["Count"] ?? 0) || 0;
    if (first) cur.downloads += n;
    else cur.redownloads += n;
    agg.set(key, cur);
  }
  return [...agg.values()];
}

/**
 * Makes sure an ongoing analytics report request exists for the app (Apple starts producing
 * reports a day or two after the first request), then downloads the "App Downloads Detailed"
 * instances processed on `day`.
 */
export async function fetchCampaignDownloads(s: AppStoreSecrets, appleId: string, day: string, fetchFn: typeof fetch = fetch): Promise<{ rows: CampaignRow[]; note: string | null }> {
  const token = await appStoreToken(s);
  const reqs = await ascGet(token, `/v1/apps/${appleId}/analyticsReportRequests?filter[accessType]=ONGOING`, fetchFn);
  if (!reqs.ok) throw new Error(`analyticsReportRequests: ${reqs.status}`);
  let requestId: string | undefined = ((await reqs.json()) as any).data?.[0]?.id;
  if (!requestId) {
    const created = await fetchFn(`${API}/v1/analyticsReportRequests`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        data: { type: "analyticsReportRequests", attributes: { accessType: "ONGOING" }, relationships: { app: { data: { type: "apps", id: appleId } } } },
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!created.ok) throw new Error(`could not request analytics reports: ${created.status}`);
    return { rows: [], note: "Analytics reports requested; Apple starts delivering them within about 48 hours." };
  }
  const reports = await ascGet(token, `/v1/analyticsReportRequests/${requestId}/reports?filter[name]=${encodeURIComponent("App Downloads Detailed")}`, fetchFn);
  if (!reports.ok) throw new Error(`analytics reports: ${reports.status}`);
  const reportId: string | undefined = ((await reports.json()) as any).data?.[0]?.id;
  if (!reportId) return { rows: [], note: "No 'App Downloads Detailed' report yet." };
  const inst = await ascGet(token, `/v1/analyticsReports/${reportId}/instances?filter[granularity]=DAILY&filter[processingDate]=${day}`, fetchFn);
  if (!inst.ok) throw new Error(`report instances: ${inst.status}`);
  const instances: any[] = ((await inst.json()) as any).data ?? [];
  const rows: CampaignRow[] = [];
  for (const i of instances.slice(0, 3)) {
    const seg = await ascGet(token, `/v1/analyticsReportInstances/${i.id}/segments`, fetchFn);
    if (!seg.ok) continue;
    for (const sgm of (((await seg.json()) as any).data ?? []).slice(0, 5)) {
      const url = sgm.attributes?.url;
      if (!url) continue;
      const file = await fetchFn(url, { signal: AbortSignal.timeout(30000) });
      if (!file.ok) continue;
      rows.push(...parseDownloadsReport(await gunzip(await file.arrayBuffer())));
    }
  }
  return { rows, note: instances.length === 0 ? `No report processed on ${day}.` : null };
}
