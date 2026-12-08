import { useCallback, useEffect, useRef, useState } from "react";
import { authHeaders } from "./auth";

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? "GET",
    headers: { ...(await authHeaders()), ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? res.statusText);
  return data as T;
}

/** Loads `path` and reloads when it changes. `null` path: don't load. */
export function useApi<T = any>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const n = ++seq.current;
    setLoading(true);
    try {
      const d = await api<T>(path);
      if (n === seq.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (n === seq.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (n === seq.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, ...deps]);
  useEffect(() => {
    load();
  }, [load]);
  return { data, error, loading, reload: load };
}

// ───── formatting ─────
export const fmt = {
  num(n: number | null | undefined) {
    const v = Number(n ?? 0);
    if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (Math.abs(v) >= 1e4) return (v / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
    return Math.round(v).toLocaleString();
  },
  money(n: number | null | undefined, digits?: number) {
    const v = Number(n ?? 0);
    const d = digits ?? (Math.abs(v) >= 1000 ? 0 : 2);
    return v.toLocaleString(undefined, { style: "currency", currency: "USD", minimumFractionDigits: d, maximumFractionDigits: d });
  },
  pct(n: number | null | undefined, digits = 1) {
    return `${(Number(n ?? 0) * 100).toFixed(digits).replace(/\.0$/, "")}%`;
  },
  duration(s: number | null | undefined) {
    const v = Math.round(Number(s ?? 0));
    if (v < 60) return `${v}s`;
    if (v < 3600) return `${Math.floor(v / 60)}m ${v % 60}s`;
    return `${Math.floor(v / 3600)}h ${Math.floor((v % 3600) / 60)}m`;
  },
  change(cur: number, prev: number | null | undefined): { text: string; up: boolean } | null {
    if (prev === null || prev === undefined || prev === 0) return null;
    const c = (cur - prev) / Math.abs(prev);
    if (c > 9.99) return { text: `${Math.round(cur / prev)}×`, up: true };
    return { text: `${c >= 0 ? "+" : ""}${Math.round(c * 100)}%`, up: c >= 0 };
  },
  ago(iso: string | number) {
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  },
  date(iso: string) {
    return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  },
};
