import { describe, expect, it } from "vitest";
import {
  classifyTraffic,
  cleanUrl,
  decryptJson,
  encryptJson,
  hash64,
  isBot,
  aiCrawler,
  makeSiteKey,
  newId,
  parseSiteKey,
  parseUA,
  parseVisitorToken,
  randomKeyB64,
  visitorToken,
  dayInZone,
  msUntilNextMidnight,
  safeEqual,
  hmacSha256Hex,
} from "../src/index.js";

const SAFARI_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const CHROME_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FIREFOX_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const EDGE = CHROME_MAC + " Edg/131.0.0.0";

describe("ids", () => {
  it("site keys round-trip", () => {
    const p = newId();
    const q = newId();
    expect(parseSiteKey(makeSiteKey(p, q))).toEqual({ projectId: p, propertyId: q });
    expect(parseSiteKey("nope")).toBeNull();
    expect(parseSiteKey("pk_abc_def")).toBeNull();
  });
});

describe("hash", () => {
  it("hash64 is stable and fits bigint", async () => {
    const a = await hash64("x");
    expect(a).toBe(await hash64("x"));
    const n = BigInt(a);
    expect(n >= -(1n << 63n) && n < 1n << 63n).toBe(true);
  });
  it("visitor tokens round-trip, including negative ids", async () => {
    for (const s of ["a", "b", "c", "d", "e"]) {
      const id = await hash64(s);
      expect(parseVisitorToken(visitorToken(id))).toBe(id);
    }
    expect(parseVisitorToken("stv_")).toBeNull();
    expect(parseVisitorToken("cus_123")).toBeNull();
  });
});

describe("crypto", () => {
  it("encrypts and decrypts", async () => {
    const key = randomKeyB64();
    const blob = await encryptJson(key, { secret: "sk_live_x", n: 1 });
    expect(blob.startsWith("v1.")).toBe(true);
    expect(await decryptJson(key, blob)).toEqual({ secret: "sk_live_x", n: 1 });
    await expect(decryptJson(randomKeyB64(), blob)).rejects.toThrow();
  });
  it("hmac + safeEqual", async () => {
    const h = await hmacSha256Hex("k", "m");
    expect(h).toHaveLength(64);
    expect(safeEqual(h, h)).toBe(true);
    expect(safeEqual(h, h.slice(1))).toBe(false);
  });
});

describe("ua", () => {
  it("parses common browsers", () => {
    expect(parseUA(SAFARI_IOS)).toMatchObject({ browser: "Safari", os: "iOS", osVersion: "18.2", device: "mobile" });
    expect(parseUA(CHROME_MAC)).toMatchObject({ browser: "Chrome", os: "macOS", device: "desktop" });
    expect(parseUA(FIREFOX_WIN)).toMatchObject({ browser: "Firefox", os: "Windows", device: "desktop" });
    expect(parseUA(ANDROID_CHROME)).toMatchObject({ browser: "Chrome", os: "Android", device: "mobile" });
    expect(parseUA(EDGE).browser).toBe("Edge");
  });
  it("detects bots and AI crawlers", () => {
    expect(isBot(CHROME_MAC)).toBe(false);
    expect(isBot("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).toBe(true);
    expect(isBot("curl/8.4.0")).toBe(true);
    expect(isBot("")).toBe(true);
    expect(aiCrawler("Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)")).toBe("GPTBot (OpenAI)");
    expect(aiCrawler("Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)")).toBe("ClaudeBot (Anthropic)");
  });
});

describe("url", () => {
  it("drops query strings except UTM and records click ids", () => {
    const u = cleanUrl("https://www.example.com/pricing/?utm_source=chatgpt.com&email=a@b.c&gclid=1#top")!;
    expect(u).toMatchObject({ host: "example.com", path: "/pricing", utm: { source: "chatgpt.com" }, clickIds: ["gclid"] });
    expect(cleanUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("classifyTraffic", () => {
  const c = (referrerHost: string | null, utm = {}, extra: object = {}) => classifyTraffic({ referrerHost, utm, ...extra });
  it("classifies referrers", () => {
    expect(c("google.com")).toMatchObject({ channel: "search", source: "Google" });
    expect(c("google.co.uk")).toMatchObject({ channel: "search", source: "Google" });
    expect(c("news.ycombinator.com")).toMatchObject({ channel: "social", source: "Hacker News" });
    expect(c("t.co")).toMatchObject({ channel: "social", source: "X" });
    expect(c("chatgpt.com")).toMatchObject({ channel: "ai", source: "ChatGPT" });
    expect(c("gemini.google.com")).toMatchObject({ channel: "ai", source: "Gemini" });
    expect(c("someblog.dev")).toMatchObject({ channel: "referral", source: "someblog.dev" });
    expect(c(null)).toMatchObject({ channel: "direct", source: "Direct" });
  });
  it("a utm tag beats the referrer", () => {
    expect(c("news.ycombinator.com", { source: "newsletter", campaign: "dec" })).toMatchObject({ channel: "email", source: "newsletter", campaign: "dec", referrer: "news.ycombinator.com" });
    expect(c("reddit.com", { source: "podcast" })).toMatchObject({ channel: "campaign", source: "podcast" });
    expect(c("google.com", { source: "chatgpt.com" })).toMatchObject({ channel: "ai", source: "ChatGPT" });
  });
  it("uses UTM tags", () => {
    expect(c(null, { source: "chatgpt.com" })).toMatchObject({ channel: "ai", source: "ChatGPT" });
    expect(c(null, { source: "newsletter", medium: "email" })).toMatchObject({ channel: "email" });
    expect(c(null, { source: "google", medium: "cpc" })).toMatchObject({ channel: "paid", source: "Google" });
    expect(c(null, { source: "launch-video", campaign: "dec" })).toMatchObject({ channel: "campaign", source: "launch-video", campaign: "dec" });
    expect(c("google.com", {}, { clickIds: ["gclid"] })).toMatchObject({ channel: "paid" });
  });
  it("ignores self-referrals", () => {
    expect(c("blog.example.com", {}, { siteHosts: ["example.com"] })).toMatchObject({ channel: "direct" });
  });
});

describe("time", () => {
  it("computes local days and midnights", () => {
    const d = new Date("2026-03-29T00:30:00Z");
    expect(dayInZone(d, "UTC")).toBe("2026-03-29");
    expect(dayInZone(d, "America/New_York")).toBe("2026-03-28");
    const ms = msUntilNextMidnight(new Date("2026-06-01T23:00:00Z"), "UTC");
    expect(ms).toBe(60 * 60 * 1000);
    // Warsaw is UTC+2 in June: 23:00Z is 01:00 local, so next midnight is 23h later
    expect(msUntilNextMidnight(new Date("2026-06-01T23:00:00Z"), "Europe/Warsaw")).toBe(23 * 60 * 60 * 1000);
  });
});
