/**
 * Exchange rates from the European Central Bank (free, no key, published each working day).
 * Stored as "units of currency per 1 USD".
 */
const DAILY = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
const HIST_90 = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml";

export function parseEcbXml(xml: string): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  const dayRe = /<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]\s*>([\s\S]*?)<\/Cube>/g;
  let m: RegExpExecArray | null;
  while ((m = dayRe.exec(xml))) {
    const perEur: Record<string, number> = { EUR: 1 };
    const rateRe = /currency=['"]([A-Z]{3})['"]\s+rate=['"]([\d.]+)['"]/g;
    let r: RegExpExecArray | null;
    while ((r = rateRe.exec(m[2]!))) perEur[r[1]!] = Number(r[2]);
    const usd = perEur.USD;
    if (!usd) continue;
    const perUsd: Record<string, number> = {};
    for (const [c, v] of Object.entries(perEur)) perUsd[c] = v / usd;
    out[m[1]!] = perUsd;
  }
  return out;
}

export async function fetchEcbRates(history = false, fetchFn: typeof fetch = fetch): Promise<Record<string, Record<string, number>>> {
  const res = await fetchFn(history ? HIST_90 : DAILY, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`ECB answered ${res.status}`);
  return parseEcbXml(await res.text());
}
