// Local Postgres for development: PGlite (Postgres in WebAssembly) behind a real
// Postgres wire-protocol socket, so the Worker under `wrangler dev` connects to it
// exactly like it connects to Neon. Data is kept in .pglite/ at the repo root.
//
//   pnpm dev:db            then, in worker/.dev.vars:
//   DATABASE_URL=postgres://postgres@127.0.0.1:54329/postgres?sslmode=disable

import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { migrate } from "@stats/db/node";

const port = Number(process.env.PORT ?? 54329);
const dataDir = process.env.PGLITE_DIR ?? join(import.meta.dirname, "..", "..", ".pglite");
const memory = process.argv.includes("--memory");

const db = new PGlite(memory ? undefined : dataDir);
await db.waitReady;

const sql = {
  async query(text: string, params?: unknown[]) {
    if (!params?.length) {
      const res = await db.exec(text);
      return (res[res.length - 1]?.rows ?? []) as any[];
    }
    return (await db.query(text, params)).rows as any[];
  },
  async tx<R>(fn: (q: any) => Promise<R>): Promise<R> {
    return db.transaction(async (t) =>
      fn({
        query: async (text: string, params?: unknown[]) => (params?.length ? (await t.query(text, params)).rows : ((await t.exec(text)).at(-1)?.rows ?? [])),
        tx: (f: any) => f(this),
        close: async () => {},
      }),
    );
  },
  async close() {},
};
const applied = await migrate(sql as any, (s) => console.log(s));
if (!applied.length) console.log("schema up to date");

const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 20 });
await server.start();
console.log(`Postgres (PGlite) on postgres://postgres@127.0.0.1:${port}/postgres  data: ${memory ? "in memory" : dataDir}`);

const stop = async () => {
  await server.stop();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
