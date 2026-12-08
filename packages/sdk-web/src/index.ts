// Stats web script. Cookieless, no storage, ~2 KB gzipped.
//
//   <script defer data-key="pk_…" src="https://<stats>/s.js"></script>
//
// Options (data- attributes on the script tag):
//   data-api="/_s"        send to a first-party proxy instead of the script's origin
//   data-spa="false"      don't track history.pushState navigations
//   data-errors="false"   don't report JavaScript errors
//   data-vitals="false"   don't report Core Web Vitals
//   data-hash="true"      count #hash changes as pages
//
// API (window.stats):
//   stats.track("signup", { plan: "pro" })
//   stats.identify("user-123")          your own user id, if the site has accounts
//   await stats.visitor()               token to pass into checkout (metadata.stats_visitor)
//   stats.pageview()                    manual pageview
//
// Visiting any page with ?stats_ignore=1 stops tracking in that browser (and =0 resumes).

type Props = Record<string, string | number | boolean>;

interface Stats {
  track(name: string, props?: Props): void;
  identify(userId: string | null): void;
  visitor(): Promise<string | null>;
  pageview(): void;
}

declare global {
  interface Window {
    stats?: Stats & { q?: [string, unknown[]][] };
  }
}

((w: Window, d: Document) => {
  const script = d.currentScript as HTMLScriptElement | null;
  if (!script || (w.stats && !(w.stats as any).q)) return;
  const attr = (n: string) => script.getAttribute("data-" + n);
  const key = attr("key");
  if (!key) return;
  const api = (attr("api") || new URL(script.src).origin).replace(/\/$/, "") + "/e";
  const loc = w.location;
  const nav = navigator;

  // Opt-out for the site owner's own browser.
  const flag = new URLSearchParams(loc.search).get("stats_ignore");
  try {
    if (flag === "1") w.localStorage.setItem("stats_ignore", "1");
    if (flag === "0") w.localStorage.removeItem("stats_ignore");
  } catch {}
  let ignored = false;
  try {
    ignored = w.localStorage.getItem("stats_ignore") === "1";
  } catch {}

  const bot = (nav as any).webdriver || /bot|crawl|spider|headless|lighthouse/i.test(nav.userAgent);
  let userId: string | undefined;
  let token: string | null = null;
  let waiting: ((t: string | null) => void)[] = [];
  let firstPage = true;

  function payload(n: string, extra?: object) {
    return JSON.stringify({
      k: key,
      n,
      u: loc.href,
      w: w.innerWidth,
      uid: userId,
      bot: bot ? 1 : undefined,
      ...extra,
    });
  }

  function send(n: string, extra?: object, beacon?: boolean) {
    if (ignored) return;
    const body = payload(n, extra);
    if (beacon && nav.sendBeacon) {
      // text/plain: no CORS preflight
      nav.sendBeacon(api, new Blob([body], { type: "text/plain" }));
      return;
    }
    fetch(api, { method: "POST", body, keepalive: true })
      .then((r) => r.json())
      .then((r: { v?: string }) => {
        if (r && r.v) setToken(r.v);
      })
      .catch(() => {
        if (n === "pageview") setToken(null);
      });
  }

  function setToken(t: string | null) {
    if (t) {
      token = t;
      tagStripeLinks();
    }
    const q = waiting;
    waiting = [];
    q.forEach((f) => f(token));
  }

  // ───── Stripe Payment Links: pass the visitor so the payment is attributed ─────
  function stripeLink(a: HTMLAnchorElement) {
    if (!token || !/^https:\/\/(buy|checkout)\.stripe\.com\//.test(a.href)) return;
    try {
      const u = new URL(a.href);
      if (!u.searchParams.has("client_reference_id")) {
        u.searchParams.set("client_reference_id", token);
        a.href = u.toString();
      }
    } catch {}
  }
  function tagStripeLinks() {
    d.querySelectorAll<HTMLAnchorElement>('a[href^="https://buy.stripe.com/"],a[href^="https://checkout.stripe.com/"]').forEach(stripeLink);
  }

  // ───── page lifecycle: engaged time and scroll depth ─────
  let pageStart = 0;
  let engaged = 0;
  let visibleSince: number | null = null;
  let maxScroll = 0;
  let lastPath = "";

  function scrollPct() {
    const el = d.documentElement;
    const h = Math.max(el.scrollHeight, d.body ? d.body.scrollHeight : 0) - w.innerHeight;
    return h <= 0 ? 100 : Math.min(100, Math.round(((w.scrollY || el.scrollTop) / h) * 100));
  }
  function engagedMs() {
    return engaged + (visibleSince !== null ? Date.now() - visibleSince : 0);
  }
  function leave() {
    if (!pageStart) return;
    const ms = engagedMs();
    if (ms > 500) send("$leave", { d: ms, s: Math.max(maxScroll, scrollPct()) }, true);
    pageStart = 0;
  }

  function pageview() {
    const path = data_hash ? loc.pathname + loc.search + loc.hash : loc.pathname + loc.search;
    if (path === lastPath) return;
    leave();
    lastPath = path;
    pageStart = Date.now();
    engaged = 0;
    visibleSince = d.visibilityState === "visible" ? Date.now() : null;
    maxScroll = 0;
    const extra: { r?: string } = {};
    if (firstPage && d.referrer) extra.r = d.referrer;
    firstPage = false;
    send("pageview", extra);
  }

  const data_hash = attr("hash") === "true";

  d.addEventListener("visibilitychange", () => {
    if (d.visibilityState === "hidden") {
      if (visibleSince !== null) engaged += Date.now() - visibleSince;
      visibleSince = null;
      flushVitals();
      leave();
    } else {
      visibleSince = Date.now();
      // came back to the same page: keep measuring it
      if (!pageStart) {
        pageStart = Date.now();
        engaged = 0;
      }
    }
  });
  w.addEventListener("pagehide", () => {
    flushVitals();
    leave();
  });
  w.addEventListener(
    "scroll",
    () => {
      maxScroll = Math.max(maxScroll, scrollPct());
    },
    { passive: true },
  );

  // ───── SPA navigation ─────
  if (attr("spa") !== "false") {
    const h = w.history;
    for (const m of ["pushState", "replaceState"] as const) {
      const orig = h[m];
      h[m] = function (this: History, ...args: Parameters<History["pushState"]>) {
        const r = orig.apply(this, args);
        setTimeout(pageview, 0);
        return r;
      } as History["pushState"];
    }
    w.addEventListener("popstate", () => pageview());
    if (data_hash) w.addEventListener("hashchange", () => pageview());
  }

  // ───── clicks: outbound links, file downloads, Stripe links ─────
  const DOWNLOAD = /\.(zip|dmg|pkg|exe|msi|apk|ipa|pdf|csv|xlsx?|docx?|pptx?|mp3|mp4|mov|tar|gz|7z|rar|iso|epub)$/i;
  function onClick(e: MouseEvent) {
    const a = (e.target as Element | null)?.closest?.("a") as HTMLAnchorElement | null;
    if (!a || !a.href) return;
    stripeLink(a);
    let u: URL;
    try {
      u = new URL(a.href, loc.href);
    } catch {
      return;
    }
    if (!/^https?:$/.test(u.protocol)) return;
    if (DOWNLOAD.test(u.pathname) || a.hasAttribute("download")) {
      send("$download", { p: { url: (u.host === loc.host ? "" : u.host) + u.pathname } }, true);
    } else if (u.host !== loc.host) {
      const p: Props = { url: u.host + u.pathname };
      // App Store links: ?ct= is Apple's campaign token, lined up later with App Store downloads.
      const ct = u.searchParams.get("ct");
      if (ct && /(^|\.)apple\.com$/.test(u.host)) p.ct = ct.slice(0, 100);
      send("$outbound", { p }, true);
    }
  }
  d.addEventListener("click", onClick, true);
  d.addEventListener("auxclick", (e) => e.button === 1 && onClick(e), true);

  // ───── errors ─────
  if (attr("errors") !== "false") {
    let count = 0;
    const report = (message: string, source?: string, line?: number, stack?: string) => {
      if (++count > 10 || !message) return;
      send("$error", {
        p: {
          message: message.slice(0, 300),
          source: (source || "").slice(0, 200),
          line: line || 0,
          stack: (stack || "").slice(0, 900),
        },
      });
    };
    w.addEventListener("error", (e) => {
      // resource load errors have no message
      if (e.message) report(e.message, e.filename, e.lineno, e.error && e.error.stack);
    });
    w.addEventListener("unhandledrejection", (e) => {
      const r = e.reason;
      report(r instanceof Error ? r.message : String(r), "promise", 0, r && r.stack);
    });
  }

  // ───── Core Web Vitals (LCP, CLS, INP, FCP, TTFB) ─────
  const vitals: Record<string, number> = {};
  const LIMITS: Record<string, [number, number]> = { LCP: [2500, 4000], CLS: [0.1, 0.25], INP: [200, 500], FCP: [1800, 3000], TTFB: [800, 1800] };
  let vitalsSent = false;
  function flushVitals() {
    if (vitalsSent) return;
    vitalsSent = true;
    for (const metric in vitals) {
      const value = vitals[metric]!;
      const [good, poor] = LIMITS[metric]!;
      send("$vital", { p: { metric, value: Math.round(value * 1000) / 1000, rating: value <= good ? "good" : value <= poor ? "needs-improvement" : "poor" } }, true);
    }
  }
  if (attr("vitals") !== "false" && typeof PerformanceObserver !== "undefined") {
    const observe = (type: string, fn: (entries: any[]) => void, opts: object = {}) => {
      try {
        new PerformanceObserver((l) => fn(l.getEntries())).observe({ type, buffered: true, ...opts } as PerformanceObserverInit);
      } catch {}
    };
    observe("largest-contentful-paint", (es) => {
      const last = es[es.length - 1];
      if (last) vitals.LCP = last.startTime;
    });
    observe("paint", (es) => {
      for (const e of es) if (e.name === "first-contentful-paint") vitals.FCP = e.startTime;
    });
    // CLS: largest session window of layout shifts
    let windowValue = 0;
    let windowStart = 0;
    let windowLast = 0;
    observe("layout-shift", (es) => {
      for (const e of es) {
        if (e.hadRecentInput) continue;
        if (e.startTime - windowLast > 1000 || e.startTime - windowStart > 5000) {
          windowValue = 0;
          windowStart = e.startTime;
        }
        windowValue += e.value;
        windowLast = e.startTime;
        vitals.CLS = Math.max(vitals.CLS || 0, windowValue);
      }
    });
    // INP, approximated by the slowest interaction
    observe(
      "event",
      (es) => {
        for (const e of es) if (e.interactionId) vitals.INP = Math.max(vitals.INP || 0, e.duration);
      },
      { durationThreshold: 40 },
    );
    try {
      const navEntry = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      if (navEntry) vitals.TTFB = navEntry.responseStart;
    } catch {}
  }

  // ───── public API ─────
  const stats: Stats = {
    track(name, props) {
      if (typeof name !== "string" || !name || name.startsWith("$")) return;
      send(name.slice(0, 100), props ? { p: props } : undefined);
    },
    identify(id) {
      userId = id ? String(id).slice(0, 200) : undefined;
    },
    visitor() {
      if (token || ignored) return Promise.resolve(token);
      return new Promise((resolve) => {
        waiting.push(resolve);
        setTimeout(() => resolve(token), 3000);
      });
    },
    pageview() {
      lastPath = "";
      pageview();
    },
  };

  // Calls made before the script loaded: window.stats = window.stats || {q: []}; stats.q.push(["track", [...]])
  const queued = (w.stats && w.stats.q) || [];
  w.stats = stats;
  for (const [m, args] of queued) (stats as any)[m]?.(...args);

  if (d.readyState === "loading") d.addEventListener("DOMContentLoaded", tagStripeLinks);
  pageview();
})(window, document);

export {};
