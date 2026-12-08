// Copies every table to backups/<timestamp>/<table>.jsonl.gz (one JSON object per row).
// Neon's free plan keeps only a short history, so run this now and then:   pnpm backup
// Restoring: each file is plain JSON lines; see README "Backups".

import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createGzip } from "node:zlib";
import { connectPg } from "@stats/db";
import { requireDatabaseUrl } from "./env.js";

const sql = await connectPg(requireDatabaseUrl());
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const dir = join(import.meta.dirname, "..", "..", "backups", stamp);
mkdirSync(dir, { recursive: true });

try {
  // plain tables, with events read partition by partition (events_2026_12, …, events_default)
  const tables = await sql.query<{ name: string }>(
    `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' order by 1`,
  );
  let total = 0;
  for (const { name } of tables) {
    const out = createGzip();
    const file = createWriteStream(join(dir, `${name}.jsonl.gz`));
    out.pipe(file);
    let rows = 0;
    const page = 5000;
    for (let offset = 0; ; offset += page) {
      const batch = await sql.query(`select * from "${name}" order by ctid limit ${page} offset ${offset}`);
      for (const r of batch) out.write(JSON.stringify(r) + "\n");
      rows += batch.length;
      if (batch.length < page) break;
    }
    out.end();
    await new Promise<void>((r) => file.on("finish", () => r()));
    total += rows;
    console.log(`${name.padEnd(22)} ${rows}`);
  }
  console.log(`\n${total} rows → ${dir}`);
} finally {
  await sql.close();
}
