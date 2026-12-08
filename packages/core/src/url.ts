export interface CleanUrl {
  host: string;
  path: string;
  utm: Utm;
  clickIds: string[];
}

export interface Utm {
  source?: string;
  medium?: string;
  campaign?: string;
  content?: string;
  term?: string;
}

const CLICK_IDS = ["gclid", "gbraid", "wbraid", "fbclid", "msclkid", "ttclid", "twclid", "li_fat_id", "epik", "rdt_cid"];

function clip(s: string | null | undefined, n = 200): string | undefined {
  if (!s) return undefined;
  const t = s.trim();
  return t ? t.slice(0, n) : undefined;
}

/**
 * Splits a page URL into host and path, keeps UTM tags, drops every other query
 * parameter and the fragment (they often carry emails, tokens or session ids).
 */
export function cleanUrl(raw: string): CleanUrl | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const q = u.searchParams;
  const utm: Utm = {
    source: clip(q.get("utm_source") ?? q.get("ref") ?? q.get("source")),
    medium: clip(q.get("utm_medium")),
    campaign: clip(q.get("utm_campaign")),
    content: clip(q.get("utm_content")),
    term: clip(q.get("utm_term")),
  };
  const clickIds = CLICK_IDS.filter((k) => q.has(k));
  let path = u.pathname || "/";
  try {
    path = decodeURI(path);
  } catch {
    /* keep encoded */
  }
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return { host: u.hostname.replace(/^www\./, "").toLowerCase(), path: path.slice(0, 500), utm, clickIds };
}

export function hostOf(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "android-app:") return null;
    return u.hostname.replace(/^www\./, "").toLowerCase() || null;
  } catch {
    return null;
  }
}

/** True when host equals domain or is a subdomain of it. */
export function hostMatches(host: string, domain: string): boolean {
  const d = domain.replace(/^www\./, "").toLowerCase();
  return host === d || host.endsWith("." + d);
}
