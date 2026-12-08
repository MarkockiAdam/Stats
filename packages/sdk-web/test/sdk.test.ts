import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildSync } from "esbuild";
import { join } from "node:path";
import { Window } from "happy-dom";

// Each test gets a fresh browser window, so listeners and patched history don't leak between tests.

let code = "";
beforeAll(() => {
  const out = buildSync({ entryPoints: [join(__dirname, "../src/index.ts")], bundle: true, format: "iife", write: false, target: "es2019" });
  code = out.outputFiles[0]!.text;
});

type Sent = { url: string; body: any; beacon: boolean };
let win: Window | undefined;

afterEach(async () => {
  await win?.happyDOM.close();
  win = undefined;
});

function setup(url = "https://site.test/pricing?utm_source=newsletter", html = "", attrs: Record<string, string> = {}, before?: (w: any) => void) {
  win = new Window({ url });
  const w = win as any;
  const sent: Sent[] = [];
  w.document.body.innerHTML = html;
  w.fetch = async (u: string, init: RequestInit) => {
    sent.push({ url: u, body: JSON.parse(String(init.body)), beacon: false });
    return new w.Response(JSON.stringify({ v: "stv_abc123" }), { status: 202 });
  };
  Object.defineProperty(w.navigator, "sendBeacon", {
    configurable: true,
    value: (u: string, blob: Blob) => {
      blob.text().then((t) => sent.push({ url: u, body: JSON.parse(t), beacon: true }));
      return true;
    },
  });
  before?.(w);
  const s = w.document.createElement("script");
  s.src = "https://stats.example.workers.dev/s.js";
  s.setAttribute("data-key", "pk_proj_prop");
  for (const [k, v] of Object.entries(attrs)) s.setAttribute(`data-${k}`, v);
  Object.defineProperty(w.document, "currentScript", { value: s, configurable: true });
  w.eval(code);
  return { w, sent };
}

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

describe("web script", () => {
  it("sends a pageview with the site key and full URL", async () => {
    const { sent } = setup();
    await tick();
    expect(sent[0]!.url).toBe("https://stats.example.workers.dev/e");
    expect(sent[0]!.body).toMatchObject({ k: "pk_proj_prop", n: "pageview" });
    expect(sent[0]!.body.u).toBe("https://site.test/pricing?utm_source=newsletter");
  });

  it("uses data-api for a first-party proxy", async () => {
    const { sent } = setup(undefined, "", { api: "/_s" });
    await tick();
    expect(sent[0]!.url).toBe("/_s/e");
  });

  it("tracks SPA navigations as pageviews and does not double count", async () => {
    const { w, sent } = setup();
    await tick();
    w.history.pushState(null, "", "/docs");
    await tick();
    w.history.replaceState(null, "", "/docs");
    await tick();
    const views = sent.filter((s) => s.body.n === "pageview");
    expect(views.map((v) => new URL(v.body.u).pathname)).toEqual(["/pricing", "/docs"]);
    expect(views[1]!.body.r).toBeUndefined();
  });

  it("adds the visitor token to Stripe Payment Links", async () => {
    const { w } = setup(undefined, `<a id="buy" href="https://buy.stripe.com/test_123">Buy</a><a id="other" href="https://example.org/x">x</a>`);
    await tick();
    expect(w.document.getElementById("buy").href).toBe("https://buy.stripe.com/test_123?client_reference_id=stv_abc123");
    expect(w.document.getElementById("other").href).toBe("https://example.org/x");
    expect(await w.stats.visitor()).toBe("stv_abc123");
  });

  it("reports outbound App Store clicks with the ct campaign token", async () => {
    const { w, sent } = setup(undefined, `<a id="app" href="https://apps.apple.com/app/id123?ct=homepage-hero">Get the app</a>`);
    await tick();
    w.document.getElementById("app").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    await tick();
    const out = sent.find((s) => s.body.n === "$outbound");
    expect(out?.body.p).toEqual({ url: "apps.apple.com/app/id123", ct: "homepage-hero" });
    expect(out?.beacon).toBe(true);
  });

  it("reports file downloads", async () => {
    const { w, sent } = setup(undefined, `<a id="dl" href="/files/BookWorm.dmg">Download</a>`);
    await tick();
    w.document.getElementById("dl").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    await tick();
    expect(sent.find((s) => s.body.n === "$download")?.body.p).toEqual({ url: "/files/BookWorm.dmg" });
  });

  it("custom events, identify and calls queued before the script loaded", async () => {
    const { w, sent } = setup(undefined, "", {}, (w) => {
      w.stats = { q: [["track", ["early", { a: 1 }]]] };
    });
    await tick();
    w.stats.identify("u-1");
    w.stats.track("signup", { plan: "pro" });
    w.stats.track("$pageview");
    await tick();
    expect(sent.find((s) => s.body.n === "early")?.body.p).toEqual({ a: 1 });
    expect(sent.find((s) => s.body.n === "signup")?.body).toMatchObject({ uid: "u-1", p: { plan: "pro" } });
    expect(sent.some((s) => s.body.n === "$pageview")).toBe(false);
  });

  it("stats_ignore=1 stops tracking in this browser", async () => {
    const { w, sent } = setup("https://site.test/?stats_ignore=1");
    await tick();
    w.stats.track("x");
    await tick();
    expect(sent).toHaveLength(0);
    expect(await w.stats.visitor()).toBe(null);
  });

  it("reports errors, at most 10 per page", async () => {
    const { w, sent } = setup();
    await tick();
    for (let i = 0; i < 15; i++) w.dispatchEvent(new w.ErrorEvent("error", { message: `boom ${i}`, filename: "app.js", lineno: 3 }));
    await tick();
    const errs = sent.filter((s) => s.body.n === "$error");
    expect(errs).toHaveLength(10);
    expect(errs[0]!.body.p).toMatchObject({ message: "boom 0", source: "app.js", line: 3 });
  });

  it("sends engaged time and scroll depth when the page is hidden", async () => {
    const { w, sent } = setup();
    await tick(600);
    Object.defineProperty(w.document, "visibilityState", { configurable: true, value: "hidden" });
    w.document.dispatchEvent(new w.Event("visibilitychange"));
    await tick();
    const leave = sent.find((s) => s.body.n === "$leave");
    expect(leave?.beacon).toBe(true);
    expect(leave?.body.d).toBeGreaterThanOrEqual(500);
    expect(typeof leave?.body.s).toBe("number");
  });
});
