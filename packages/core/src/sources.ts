import type { Utm } from "./url.js";
import { hostMatches } from "./url.js";

export type Channel =
  | "direct"
  | "search"
  | "social"
  | "ai"
  | "referral"
  | "email"
  | "paid"
  | "campaign"
  | "app_store"
  | "search_ads"
  | "internal";

export interface TrafficSource {
  channel: Channel;
  /** Friendly name: "Google", "Hacker News", "ChatGPT", or the referring domain. */
  source: string;
  referrer: string | null;
  medium: string | null;
  campaign: string | null;
  content: string | null;
  term: string | null;
}

type Kind = "search" | "social" | "ai" | "email";
// [domain (suffix match), friendly name, kind]
const KNOWN: [string, string, Kind][] = [
  // AI assistants (checked first: gemini.google.com must not become Google search)
  ["chatgpt.com", "ChatGPT", "ai"],
  ["chat.openai.com", "ChatGPT", "ai"],
  ["openai.com", "ChatGPT", "ai"],
  ["perplexity.ai", "Perplexity", "ai"],
  ["claude.ai", "Claude", "ai"],
  ["gemini.google.com", "Gemini", "ai"],
  ["bard.google.com", "Gemini", "ai"],
  ["copilot.microsoft.com", "Copilot", "ai"],
  ["copilot.cloud.microsoft", "Copilot", "ai"],
  ["poe.com", "Poe", "ai"],
  ["chat.deepseek.com", "DeepSeek", "ai"],
  ["deepseek.com", "DeepSeek", "ai"],
  ["grok.com", "Grok", "ai"],
  ["x.ai", "Grok", "ai"],
  ["meta.ai", "Meta AI", "ai"],
  ["chat.mistral.ai", "Mistral", "ai"],
  ["you.com", "You.com", "ai"],
  ["phind.com", "Phind", "ai"],
  ["kimi.com", "Kimi", "ai"],
  ["chat.qwen.ai", "Qwen", "ai"],
  // Search
  ["google", "Google", "search"],
  ["bing.com", "Bing", "search"],
  ["duckduckgo.com", "DuckDuckGo", "search"],
  ["search.yahoo.com", "Yahoo", "search"],
  ["yahoo.com", "Yahoo", "search"],
  ["yandex", "Yandex", "search"],
  ["baidu.com", "Baidu", "search"],
  ["ecosia.org", "Ecosia", "search"],
  ["search.brave.com", "Brave Search", "search"],
  ["startpage.com", "Startpage", "search"],
  ["kagi.com", "Kagi", "search"],
  ["qwant.com", "Qwant", "search"],
  ["naver.com", "Naver", "search"],
  ["seznam.cz", "Seznam", "search"],
  ["sogou.com", "Sogou", "search"],
  // Social and communities
  ["news.ycombinator.com", "Hacker News", "social"],
  ["t.co", "X", "social"],
  ["x.com", "X", "social"],
  ["twitter.com", "X", "social"],
  ["reddit.com", "Reddit", "social"],
  ["out.reddit.com", "Reddit", "social"],
  ["facebook.com", "Facebook", "social"],
  ["fb.com", "Facebook", "social"],
  ["fb.me", "Facebook", "social"],
  ["instagram.com", "Instagram", "social"],
  ["l.instagram.com", "Instagram", "social"],
  ["threads.net", "Threads", "social"],
  ["threads.com", "Threads", "social"],
  ["linkedin.com", "LinkedIn", "social"],
  ["lnkd.in", "LinkedIn", "social"],
  ["youtube.com", "YouTube", "social"],
  ["youtu.be", "YouTube", "social"],
  ["pinterest", "Pinterest", "social"],
  ["tiktok.com", "TikTok", "social"],
  ["bsky.app", "Bluesky", "social"],
  ["mastodon.social", "Mastodon", "social"],
  ["producthunt.com", "Product Hunt", "social"],
  ["indiehackers.com", "Indie Hackers", "social"],
  ["github.com", "GitHub", "social"],
  ["medium.com", "Medium", "social"],
  ["substack.com", "Substack", "social"],
  ["discord.com", "Discord", "social"],
  ["discord.gg", "Discord", "social"],
  ["telegram.org", "Telegram", "social"],
  ["t.me", "Telegram", "social"],
  ["whatsapp.com", "WhatsApp", "social"],
  ["quora.com", "Quora", "social"],
  ["goodreads.com", "Goodreads", "social"],
  ["vk.com", "VK", "social"],
  ["wykop.pl", "Wykop", "social"],
  // Webmail
  ["mail.google.com", "Gmail", "email"],
  ["outlook.live.com", "Outlook", "email"],
  ["outlook.office.com", "Outlook", "email"],
  ["mail.yahoo.com", "Yahoo Mail", "email"],
];

// utm_source values people (and AI products) actually send
const SOURCE_ALIASES: Record<string, string> = {
  "chatgpt.com": "chatgpt.com",
  chatgpt: "chatgpt.com",
  openai: "chatgpt.com",
  perplexity: "perplexity.ai",
  "perplexity.ai": "perplexity.ai",
  claude: "claude.ai",
  "claude.ai": "claude.ai",
  gemini: "gemini.google.com",
  copilot: "copilot.microsoft.com",
  google: "google.com",
  bing: "bing.com",
  duckduckgo: "duckduckgo.com",
  hn: "news.ycombinator.com",
  hackernews: "news.ycombinator.com",
  "hacker news": "news.ycombinator.com",
  twitter: "x.com",
  x: "x.com",
  reddit: "reddit.com",
  facebook: "facebook.com",
  fb: "facebook.com",
  instagram: "instagram.com",
  ig: "instagram.com",
  linkedin: "linkedin.com",
  youtube: "youtube.com",
  tiktok: "tiktok.com",
  threads: "threads.net",
  bluesky: "bsky.app",
  producthunt: "producthunt.com",
  "product hunt": "producthunt.com",
  github: "github.com",
  newsletter: "",
  email: "",
};

function lookupHost(host: string): [string, Kind] | null {
  for (const [domain, name, kind] of KNOWN) {
    if (domain === "google" || domain === "yandex" || domain === "pinterest") {
      // matches google.com, google.co.uk, www.google.pl …
      if (new RegExp(`(^|\\.)${domain}\\.[a-z.]+$`).test(host)) return [name, kind];
    } else if (hostMatches(host, domain)) return [name, kind];
  }
  return null;
}

const PAID_MEDIUM = /^(cpc|ppc|paid|paidsearch|paid_search|paid-search|paidsocial|paid_social|paid-social|display|cpm|cpv|cpa|banner|affiliate_paid|ads?)$/i;
const EMAIL_MEDIUM = /^(e-?mail|newsletter)$/i;
const SOCIAL_MEDIUM = /^(social|social-network|social-media|sm|social_media|organic_social)$/i;
const SEARCH_MEDIUM = /^(organic|search)$/i;

function nn(s: string | undefined): string | null {
  return s ? s : null;
}

/**
 * Decides where a visit came from. `siteHosts` are the site's own domains, so a
 * click from one of its own pages never counts as a referral.
 */
export function classifyTraffic(input: {
  referrerHost: string | null;
  utm: Utm;
  clickIds?: string[];
  siteHosts?: string[];
}): TrafficSource {
  const { utm } = input;
  let ref = input.referrerHost;
  if (ref && input.siteHosts?.some((h) => hostMatches(ref!, h))) ref = null;

  const base = {
    referrer: ref,
    medium: nn(utm.medium?.toLowerCase()),
    campaign: nn(utm.campaign),
    content: nn(utm.content),
    term: nn(utm.term),
  };

  const utmSource = utm.source?.toLowerCase().trim();
  const aliasHost = utmSource !== undefined ? SOURCE_ALIASES[utmSource] : undefined;
  const utmKnown = aliasHost ? lookupHost(aliasHost) : utmSource && utmSource.includes(".") ? lookupHost(utmSource.replace(/^www\./, "")) : null;
  // A tagged link says where it was posted; the tag beats the referrer.
  const refKnown = ref && !utmSource ? lookupHost(ref) : null;

  const sourceName =
    utmKnown?.[0] ?? (utm.source?.trim() ? utm.source.trim() : null) ?? refKnown?.[0] ?? ref ?? "Direct";

  if ((input.clickIds && input.clickIds.length > 0) || (base.medium && PAID_MEDIUM.test(base.medium))) {
    return { channel: "paid", source: sourceName === "Direct" ? "Paid" : sourceName, ...base };
  }
  if ((base.medium && EMAIL_MEDIUM.test(base.medium)) || utmKnown?.[1] === "email" || refKnown?.[1] === "email" || utmSource === "newsletter" || utmSource === "email") {
    return { channel: "email", source: sourceName === "Direct" ? "Email" : sourceName, ...base };
  }
  if (utmKnown?.[1] === "ai" || refKnown?.[1] === "ai") {
    return { channel: "ai", source: sourceName, ...base };
  }
  if (refKnown?.[1] === "search" || utmKnown?.[1] === "search" || (base.medium && SEARCH_MEDIUM.test(base.medium) && !!utm.source)) {
    return { channel: "search", source: sourceName, ...base };
  }
  if (refKnown?.[1] === "social" || utmKnown?.[1] === "social" || (base.medium && SOCIAL_MEDIUM.test(base.medium))) {
    return { channel: "social", source: sourceName, ...base };
  }
  if (utm.source || utm.campaign) {
    return { channel: "campaign", source: utm.source ? sourceName : "Campaign", ...base };
  }
  if (ref) return { channel: "referral", source: sourceName, ...base };
  return { channel: "direct", source: "Direct", ...base };
}

/** True for a referrer that is an AI assistant, for the AI traffic report. */
export function isAiSource(t: TrafficSource): boolean {
  return t.channel === "ai";
}
