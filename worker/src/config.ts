import { decryptJson, type RoomConfig } from "@stats/core";
import { loadProjectConfigRows, type Sql } from "@stats/db";
import type { Env } from "./env.js";

/** Builds the config a project room runs on, decrypting alert targets. */
export async function buildRoomConfig(sql: Sql, env: Env, projectId: string): Promise<RoomConfig | null> {
  const rows = await loadProjectConfigRows(sql, projectId);
  if (!rows) return null;
  const channels = [];
  for (const c of rows.channels) {
    try {
      const target = await decryptJson<string>(env.ENCRYPTION_KEY, c.target);
      channels.push({ id: c.id, kind: c.kind as RoomConfig["channels"][number]["kind"], target });
    } catch {
      /* a channel that can't be decrypted is skipped, not fatal */
    }
  }
  return {
    project: { id: rows.project.id, name: rows.project.name, timezone: rows.project.timezone, currency: rows.project.currency },
    properties: rows.properties.map((p) => ({ id: p.id, kind: p.kind as any, name: p.name, domains: p.domains ?? [], bundle_id: p.bundle_id })),
    monitors: rows.monitors.map((m: any) => ({
      id: m.id,
      name: m.name,
      url: m.url,
      method: m.method === "HEAD" ? "HEAD" : "GET",
      expect_status: m.expect_status,
      keyword: m.keyword,
      interval_min: Math.max(1, Number(m.interval_min) || 1),
      timeout_ms: Math.min(30000, Math.max(1000, Number(m.timeout_ms) || 10000)),
    })),
    channels,
    rules: rows.rules.map((r: any) => ({ id: r.id, kind: r.kind, channel_ids: r.channel_ids ?? [], params: r.params ?? {} })),
    version: Date.now(),
  };
}
