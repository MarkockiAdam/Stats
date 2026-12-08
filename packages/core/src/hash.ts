const enc = new TextEncoder();

export async function sha256(input: string | Uint8Array): Promise<Uint8Array> {
  const data = typeof input === "string" ? enc.encode(input) : new Uint8Array(input);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

export function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

export async function sha256Hex(input: string): Promise<string> {
  return toHex(await sha256(input));
}

/**
 * 64-bit id from a string, as a decimal string that fits Postgres bigint.
 * Used for visitor and session ids: compact to store, fast to group by.
 */
export async function hash64(input: string): Promise<string> {
  const d = await sha256(input);
  const view = new DataView(d.buffer, d.byteOffset, 8);
  return view.getBigInt64(0).toString();
}

/** Public form of a visitor id, safe to pass to Stripe as client_reference_id. */
export function visitorToken(visitorId: string): string {
  const n = BigInt.asUintN(64, BigInt(visitorId));
  return `stv_${n.toString(36)}`;
}

export function parseVisitorToken(token: unknown): string | null {
  if (typeof token !== "string") return null;
  const m = /^stv_([0-9a-z]{1,13})$/.exec(token.trim());
  if (!m) return null;
  let n = 0n;
  for (const ch of m[1]!) n = n * 36n + BigInt(parseInt(ch, 36));
  if (n >= 1n << 64n) return null;
  return BigInt.asIntN(64, n).toString();
}

export function randomHex(bytes = 32): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return toHex(b);
}

/** Visitor id of an app install: stable for the life of the install, scoped to the project. */
export function appVisitorId(projectId: string, installId: string): Promise<string> {
  return hash64(`app:${projectId}:${installId.toLowerCase()}`);
}
