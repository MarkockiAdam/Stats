/** User agents of AI crawlers. They never run JavaScript, so they are counted server-side. */
export const AI_CRAWLERS: [RegExp, string][] = [
  [/GPTBot/i, "GPTBot (OpenAI)"],
  [/OAI-SearchBot/i, "OAI-SearchBot (OpenAI)"],
  [/ChatGPT-User/i, "ChatGPT-User (OpenAI)"],
  [/ClaudeBot/i, "ClaudeBot (Anthropic)"],
  [/Claude-User/i, "Claude-User (Anthropic)"],
  [/Claude-SearchBot/i, "Claude-SearchBot (Anthropic)"],
  [/anthropic-ai/i, "anthropic-ai (Anthropic)"],
  [/PerplexityBot/i, "PerplexityBot"],
  [/Perplexity-User/i, "Perplexity-User"],
  [/Google-Extended/i, "Google-Extended"],
  [/GoogleOther/i, "GoogleOther"],
  [/Gemini-Deep-Research/i, "Gemini Deep Research"],
  [/Applebot-Extended/i, "Applebot-Extended"],
  [/Bytespider/i, "Bytespider (ByteDance)"],
  [/CCBot/i, "CCBot (Common Crawl)"],
  [/meta-externalagent/i, "Meta-ExternalAgent"],
  [/Amazonbot/i, "Amazonbot"],
  [/DuckAssistBot/i, "DuckAssistBot"],
  [/cohere-ai/i, "cohere-ai"],
  [/MistralAI-User/i, "MistralAI-User"],
  [/YouBot/i, "YouBot"],
];

export function aiCrawler(ua: string): string | null {
  for (const [re, name] of AI_CRAWLERS) if (re.test(ua)) return name;
  return null;
}

const BOT_RE =
  /bot\b|bot\/|crawl|spider|slurp|scrape|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|statuscake|monitor|curl\/|wget\/|python-requests|python-urllib|aiohttp|httpx|go-http-client|java\/|okhttp|axios\/|node-fetch|undici|postman|insomnia|facebookexternalhit|embedly|preview|whatsapp|telegrambot|discordbot|slackbot|vercel-screenshot|prerender|chrome-lighthouse|google-inspectiontool|feedfetcher|rss|validator/i;

export function isBot(ua: string | null | undefined): boolean {
  if (!ua || ua.length < 20 || ua.length > 1000) return true;
  return BOT_RE.test(ua) || aiCrawler(ua) !== null;
}
