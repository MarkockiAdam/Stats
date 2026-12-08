// Pulling data from providers (as opposed to webhooks pushing it): history imports and App Store reports.

import { addDays } from "@stats/core";
import { backfillStripePage, fetchCampaignDownloads, fetchSalesReport, rowsForApp, type AppStoreSecrets, type StripeSecrets } from "@stats/connectors";
import { usdPerUnit, type Sql } from "@stats/db";
import type { Env } from "./env.js";
import { applyResult, connectionSecrets, ensureFx, type ConnectionRow } from "./money.js";

const STRIPE_STAGES = ["subscriptions", "invoices", "checkouts", "refunds"] as const;
type Stage = (typeof STRIPE_STAGES)[number];

/**
 * One page of a history import. Cursor is "stage:after" (null to start).
 * The dashboard calls this repeatedly until done; each call stays well inside the
 * Worker's per-request subrequest budget.
 */
export async function backfillStep(
  sql: Sql,
  env: Env,
  conn: ConnectionRow,
  cursor: string | null,
  days: number,
): Promise<{ done: boolean; cursor: string | null; stage: string | null; imported: number; note?: string }> {
  if (conn.provider === "revenuecat") {
    return {
      done: true,
      cursor: null,
      stage: null,
      imported: 0,
      note: "RevenueCat history can't be pulled in bulk. New purchases arrive through the webhook; for past ones, use 'Resend' on events in RevenueCat's dashboard.",
    };
  }
  if (conn.provider === "appstore") {
    const r = await syncAppStore(sql, env, conn, Math.min(14, days));
    return { done: true, cursor: null, stage: null, imported: r.rows, note: r.notes.join(" ") || undefined };
  }
  if (conn.provider !== "stripe") return { done: true, cursor: null, stage: null, imported: 0, note: "nothing to import" };

  const secrets = await connectionSecrets<StripeSecrets>(env, conn);
  if (!secrets.api_key) return { done: true, cursor: null, stage: null, imported: 0, note: "Add a restricted API key (read access) to import history." };

  let stage: Stage = "subscriptions";
  let after: string | null = null;
  if (cursor) {
    const i = cursor.indexOf(":");
    const s = (i < 0 ? cursor : cursor.slice(0, i)) as Stage;
    if (!STRIPE_STAGES.includes(s)) throw new Error("bad cursor");
    stage = s;
    after = i < 0 ? null : cursor.slice(i + 1) || null;
  }
  const since = Math.floor(Date.now() / 1000) - Math.min(3650, Math.max(1, days)) * 86400;
  const page = await backfillStripePage(secrets, stage, since, after);
  let imported = 0;
  for (const r of page.results) {
    // No fee lookups during backfill: 100 extra API calls per page would blow the subrequest budget.
    imported += (await applyResult(sql, env, conn, r, { notify: false })).inserted;
  }
  let next: string | null;
  if (page.next) next = `${stage}:${page.next}`;
  else {
    const idx = STRIPE_STAGES.indexOf(stage);
    next = idx + 1 < STRIPE_STAGES.length ? `${STRIPE_STAGES[idx + 1]}:` : null;
  }
  await sql.query(`update connections set last_sync_at = now(), last_error = null where id = $1`, [conn.id]);
  return { done: next === null, cursor: next, stage, imported };
}

/**
 * App Store Connect: daily Sales report (downloads, proceeds per country) and, when available,
 * downloads per campaign (the `ct` parameter on App Store links). Apple publishes a day's
 * sales around 5–8am Pacific the next day, so the nightly job asks for the last few days.
 */
export async function syncAppStore(sql: Sql, env: Env, conn: ConnectionRow, days: number): Promise<{ rows: number; notes: string[] }> {
  const secrets = await connectionSecrets<AppStoreSecrets>(env, conn);
  const apps = await sql.query<{ id: string; app_store_id: string; bundle_id: string | null }>(
    `select id, app_store_id, bundle_id from properties where project_id = $1 and app_store_id is not null and kind in ('ios', 'macos')`,
    [conn.project_id],
  );
  const notes: string[] = [];
  if (apps.length === 0) return { rows: 0, notes: ["No iOS/macOS property has an App Store id yet."] };
  const skus: Record<string, string> = (conn.settings?.skus ?? {}) as Record<string, string>;
  let rows = 0;
  let subrequests = 0;
  const today = new Date().toISOString().slice(0, 10);
  const daysList = Array.from({ length: days }, (_, i) => addDays(today, -(i + 1)));

  for (const day of daysList) {
    if (subrequests > 35) {
      notes.push("Stopped early to stay inside the request budget; the rest comes with the next sync.");
      break;
    }
    if (secrets.vendor_number) {
      subrequests++;
      let sales;
      try {
        sales = await fetchSalesReport(secrets, day);
      } catch (e) {
        notes.push(e instanceof Error ? e.message : String(e));
        continue;
      }
      for (const app of apps) {
        const mine = rowsForApp(sales, { apple_id: app.app_store_id, sku: skus[app.id] }, apps.length === 1);
        const byTerritory = new Map<string, { downloads: number; redownloads: number; units: number; proceeds: Map<string, number> }>();
        for (const r of mine) {
          const t = byTerritory.get(r.territory) ?? { downloads: 0, redownloads: 0, units: 0, proceeds: new Map() };
          t.downloads += r.downloads;
          t.redownloads += r.redownloads;
          if (r.is_purchase) t.units += r.units;
          // Developer Proceeds is per unit
          t.proceeds.set(r.proceeds_currency, (t.proceeds.get(r.proceeds_currency) ?? 0) + r.proceeds * r.units);
          byTerritory.set(r.territory, t);
        }
        for (const [territory, t] of byTerritory) {
          let usd = 0;
          for (const [cur, amount] of t.proceeds) {
            if (amount === 0) continue;
            await ensureFx(sql, cur, day);
            const rate = await usdPerUnit(sql, cur, day);
            usd += rate === null ? 0 : amount * rate;
          }
          await sql.query(
            `insert into store_daily (project_id, property_id, day, metric_set, territory, downloads, redownloads, units, proceeds_usd)
             values ($1, $2, $3, 'sales', $4, $5, $6, $7, $8)
             on conflict (project_id, property_id, day, metric_set, campaign, source_type, territory)
             do update set downloads = excluded.downloads, redownloads = excluded.redownloads, units = excluded.units, proceeds_usd = excluded.proceeds_usd`,
            [conn.project_id, app.id, day, territory, t.downloads, t.redownloads, t.units, Math.round(usd * 10000) / 10000],
          );
          rows++;
        }
      }
    } else if (day === daysList[0]) {
      notes.push("Add your vendor number to get daily downloads and proceeds.");
    }
  }

  // Campaign downloads: one processing day per app (each costs several requests).
  for (const app of apps) {
    if (subrequests > 40) break;
    subrequests += 8;
    try {
      const r = await fetchCampaignDownloads(secrets, app.app_store_id, daysList[0]!);
      if (r.note) notes.push(r.note);
      for (const c of r.rows) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(c.day)) continue;
        await sql.query(
          `insert into store_daily (project_id, property_id, day, metric_set, campaign, source_type, territory, downloads, redownloads)
           values ($1, $2, $3, 'downloads', $4, $5, $6, $7, $8)
           on conflict (project_id, property_id, day, metric_set, campaign, source_type, territory)
           do update set downloads = excluded.downloads, redownloads = excluded.redownloads`,
          [conn.project_id, app.id, c.day, c.campaign, c.source_type, c.territory, c.downloads, c.redownloads],
        );
        rows++;
      }
    } catch (e) {
      notes.push(`Campaign downloads: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  await sql.query(`update connections set last_sync_at = now(), last_error = $2, status = case when $2::text is null then 'active' else status end where id = $1`, [
    conn.id,
    rows === 0 && notes.length ? notes[0]!.slice(0, 500) : null,
  ]);
  return { rows, notes };
}
