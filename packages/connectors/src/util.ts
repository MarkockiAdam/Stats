/** Decompresses gzip bytes (Workers and Node both have DecompressionStream). */
export async function gunzip(data: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
  // not gzip (magic 1f 8b): plain text
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

/** Parses tab- or comma-separated text with a header row into objects keyed by header. */
export function parseTable(text: string): Record<string, string>[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const delim = lines[0]!.includes("\t") ? "\t" : ",";
  const split = (line: string): string[] => {
    if (delim === "\t") return line.split("\t");
    const out: string[] = [];
    let cur = "";
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (q) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") {
        out.push(cur);
        cur = "";
      } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const header = split(lines[0]!).map((h) => h.trim().replace(/^"|"$/g, ""));
  return lines.slice(1).map((l) => {
    const cells = split(l);
    const row: Record<string, string> = {};
    header.forEach((h, i) => (row[h] = (cells[i] ?? "").trim()));
    return row;
  });
}

const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
const THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);

/** Stripe-style minor units → major units. */
export function fromMinor(amount: number, currency: string): number {
  const c = currency.toUpperCase();
  if (ZERO_DECIMAL.has(c)) return amount;
  if (THREE_DECIMAL.has(c)) return amount / 1000;
  return amount / 100;
}

/** Guesses a billing interval from a subscription period length. */
export function intervalFromDays(days: number): { interval: string; count: number } | null {
  if (!Number.isFinite(days) || days <= 0) return null;
  if (days <= 1.5) return { interval: "day", count: 1 };
  if (days <= 8) return { interval: "week", count: 1 };
  if (days <= 15) return { interval: "week", count: 2 };
  if (days <= 32) return { interval: "month", count: 1 };
  if (days <= 63) return { interval: "month", count: 2 };
  if (days <= 95) return { interval: "month", count: 3 };
  if (days <= 190) return { interval: "month", count: 6 };
  if (days <= 370) return { interval: "year", count: 1 };
  return { interval: "year", count: Math.round(days / 365) };
}

export function monthlyAmount(amount: number, interval: string | null, count = 1): number {
  const n = Math.max(1, count);
  switch (interval) {
    case "day":
      return (amount * 30) / n;
    case "week":
      return (amount * 52) / 12 / n;
    case "month":
      return amount / n;
    case "year":
      return amount / 12 / n;
    default:
      return 0;
  }
}

export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function emailHash(email: unknown): Promise<string> | null {
  if (typeof email !== "string" || !email.includes("@")) return null;
  return sha256Hex(email.trim().toLowerCase());
}
