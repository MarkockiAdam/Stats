const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Random base62 id. 12 chars ≈ 71 bits: plenty for config rows, short enough for site keys. */
export function newId(length = 12): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % 62];
  return out;
}

/** Public key a website or app sends with every event: says which project and property it belongs to. */
export function makeSiteKey(projectId: string, propertyId: string): string {
  return `pk_${projectId}_${propertyId}`;
}

export function parseSiteKey(key: unknown): { projectId: string; propertyId: string } | null {
  if (typeof key !== "string") return null;
  const m = /^pk_([0-9A-Za-z]{6,32})_([0-9A-Za-z]{6,32})$/.exec(key);
  if (!m) return null;
  return { projectId: m[1]!, propertyId: m[2]! };
}

/** Secret API key shown once; only its SHA-256 is stored. */
export function newApiKey(): string {
  return `sk_${newId(32)}`;
}
