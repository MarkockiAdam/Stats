import type { Sql } from "./sql.js";

/** Raw rows a project room needs; secrets stay encrypted here and are decrypted by the Worker. */
export async function loadProjectConfigRows(sql: Sql, projectId: string) {
  const [project] = await sql.query<{ id: string; name: string; timezone: string; currency: string; workspace_id: string }>(
    `select id, name, timezone, currency, workspace_id from projects where id = $1`,
    [projectId],
  );
  if (!project) return null;
  const properties = await sql.query<{ id: string; kind: string; name: string; domains: string[]; bundle_id: string | null }>(
    `select id, kind, name, domains, bundle_id from properties where project_id = $1 order by created_at`,
    [projectId],
  );
  const monitors = await sql.query(
    `select id, name, url, method, expect_status, keyword, interval_min, timeout_ms from monitors where project_id = $1 and not paused order by created_at`,
    [projectId],
  );
  const channels = await sql.query<{ id: string; kind: string; target: string }>(
    `select id, kind, target from alert_channels where project_id = $1`,
    [projectId],
  );
  const rules = await sql.query(
    `select id, kind, channel_ids, params from alert_rules where project_id = $1 and enabled`,
    [projectId],
  );
  return { project, properties, monitors, channels, rules };
}

/** Projects that need a room tick each minute (they have monitors), and all projects for nightly jobs. */
export async function projectIds(sql: Sql, withMonitorsOnly = false): Promise<string[]> {
  const rows = await sql.query<{ id: string }>(
    withMonitorsOnly
      ? `select distinct project_id as id from monitors where not paused`
      : `select id from projects order by created_at`,
  );
  return rows.map((r) => r.id);
}
