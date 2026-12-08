/**
 * Small user-agent parser. Deliberately tiny: the free Workers plan allows 10 ms of CPU
 * per request, so this does a handful of ordered regex tests and nothing else.
 */
export interface ParsedUA {
  browser: string;
  browserVersion: string;
  os: string;
  osVersion: string;
  device: "desktop" | "mobile" | "tablet" | "other";
}

const BROWSERS: [RegExp, string][] = [
  [/\bEdgA?\/(\d+)/, "Edge"],
  [/\bOPR\/(\d+)/, "Opera"],
  [/\bSamsungBrowser\/(\d+)/, "Samsung Internet"],
  [/\bYaBrowser\/(\d+)/, "Yandex"],
  [/\bVivaldi\/(\d+)/, "Vivaldi"],
  [/\bDuckDuckGo\/(\d+)/, "DuckDuckGo"],
  [/\bBrave\/(\d+)/, "Brave"],
  [/\bFxiOS\/(\d+)/, "Firefox"],
  [/\bCriOS\/(\d+)/, "Chrome"],
  [/\bEdgiOS\/(\d+)/, "Edge"],
  [/\bFirefox\/(\d+)/, "Firefox"],
  [/\b(?:FBAN|FBAV)\/?(\d*)/, "Facebook"],
  [/\bInstagram (\d+)/, "Instagram"],
  [/\bChrome\/(\d+)/, "Chrome"],
  [/\bVersion\/(\d+)(?:\.\d+)*.*Safari\//, "Safari"],
  [/\bSafari\/(\d+)/, "Safari"],
];

export function parseUA(ua: string): ParsedUA {
  let browser = "Other";
  let browserVersion = "";
  for (const [re, name] of BROWSERS) {
    const m = re.exec(ua);
    if (m) {
      browser = name;
      browserVersion = m[1] ?? "";
      break;
    }
  }

  let os = "Other";
  let osVersion = "";
  let m: RegExpExecArray | null;
  if ((m = /\b(?:iPhone|iPod).*? OS (\d+)[_.](\d+)/.exec(ua))) {
    os = "iOS";
    osVersion = `${m[1]}.${m[2]}`;
  } else if ((m = /\biPad.*? OS (\d+)[_.](\d+)/.exec(ua))) {
    os = "iPadOS";
    osVersion = `${m[1]}.${m[2]}`;
  } else if ((m = /\bAndroid (\d+(?:\.\d+)?)/.exec(ua))) {
    os = "Android";
    osVersion = m[1]!;
  } else if ((m = /\bWindows NT (\d+\.\d+)/.exec(ua))) {
    os = "Windows";
    osVersion = ({ "10.0": "10/11", "6.3": "8.1", "6.2": "8", "6.1": "7" } as Record<string, string>)[m[1]!] ?? m[1]!;
  } else if ((m = /\bMac OS X (\d+)[_.](\d+)/.exec(ua))) {
    os = "macOS";
    osVersion = `${m[1]}.${m[2]}`;
  } else if (/\bCrOS\b/.test(ua)) {
    os = "ChromeOS";
  } else if (/\bLinux\b/.test(ua)) {
    os = "Linux";
  }

  let device: ParsedUA["device"] = "desktop";
  if (/\biPad\b|\bTablet\b|Android(?!.*Mobile)/.test(ua)) device = "tablet";
  else if (/\bMobi|iPhone|iPod|Android.*Mobile/.test(ua)) device = "mobile";
  else if (os === "Other" && browser === "Other") device = "other";

  return { browser, browserVersion, os, osVersion, device };
}

export function deviceFromWidth(width: number | undefined, fallback: ParsedUA["device"]): ParsedUA["device"] {
  if (!width || width <= 0) return fallback;
  // iPadOS reports a Mac user agent; the screen width tells the truth.
  if (fallback === "desktop" && width < 1024 && width >= 600) return "tablet";
  if (fallback === "desktop" && width < 600) return "mobile";
  return fallback;
}
