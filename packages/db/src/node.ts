// Node-only helpers (tests, tools). Not imported by the Worker.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Sql } from "./sql.js";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

export async function migrate(sql: Sql, log: (s: string) => void = () => {}): Promise<string[]> {
  await sql.query(`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  const done = new Set((await sql.query<{ name: string }>("select name from schema_migrations")).map((r) => r.name));
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const text = await readFile(join(MIGRATIONS_DIR, f), "utf8");
    await sql.tx(async (q) => {
      await q.query(text);
      await q.query("insert into schema_migrations (name) values ($1)", [f]);
    });
    log(`applied ${f}`);
    applied.push(f);
  }
  return applied;
}

/** PGlite (Postgres compiled to WebAssembly) as a `Sql`, for tests and local development. */
export async function pgliteSql(dataDir?: string): Promise<Sql & { db: any }> {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite(dataDir);
  await db.waitReady;
  const wrap = (runner: any): Sql => ({
    async query(text, params) {
      if (!params || params.length === 0) {
        // exec allows several statements (migrations)
        const res = await runner.exec(text);
        return (res[res.length - 1]?.rows ?? []) as any[];
      }
      const res = await runner.query(text, params);
      return res.rows as any[];
    },
    async tx(fn) {
      if (runner !== db) return fn(wrap(runner));
      return db.transaction(async (t: any) => fn(wrap(t)));
    },
    async close() {
      if (runner === db) await db.close();
    },
  });
  return Object.assign(wrap(db), { db });
}
