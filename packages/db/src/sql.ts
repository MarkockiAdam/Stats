/** Minimal database interface, so the same code runs on node-postgres (Neon) and PGlite (tests, local dev). */
export interface Sql {
  query<T = Record<string, any>>(text: string, params?: unknown[]): Promise<T[]>;
  /** Runs `fn` in a transaction; everything inside uses the same connection. */
  tx<R>(fn: (q: Sql) => Promise<R>): Promise<R>;
  close(): Promise<void>;
}

type PgLikeClient = {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  end(): Promise<void>;
};

/**
 * node-postgres adapter. One client per request: Workers can't keep connections between
 * requests, and Neon's pooler handles the reconnects cheaply.
 */
export function pgSql(makeClient: () => Promise<PgLikeClient>): Sql {
  let client: Promise<PgLikeClient> | null = null;
  const get = () => (client ??= makeClient());
  const sql: Sql = {
    async query(text, params) {
      const c = await get();
      const res = await c.query(text, params as unknown[]);
      return res.rows;
    },
    async tx(fn) {
      const c = await get();
      await c.query("begin");
      try {
        const r = await fn(sql);
        await c.query("commit");
        return r;
      } catch (e) {
        await c.query("rollback").catch(() => {});
        throw e;
      }
    },
    async close() {
      if (!client) return;
      const c = await client.catch(() => null);
      client = null;
      await c?.end().catch(() => {});
    },
  };
  return sql;
}

export async function connectPg(connectionString: string): Promise<Sql> {
  const pg = await import("pg");
  const Client = (pg as any).Client ?? (pg as any).default.Client;
  return pgSql(async () => {
    const c = new Client({ connectionString });
    await c.connect();
    return c;
  });
}
