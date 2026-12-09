// Opens the database for the tools. Neon is reached over WebSockets on port 443,
// so the tools also work on networks that block Postgres's port 5432.
import { connectPg, pgSql, type Sql } from "@stats/db";

export async function connect(url: string): Promise<Sql> {
  const host = new URL(url).hostname;
  if (!host.endsWith(".neon.tech") || process.env.DB_TCP === "1") return connectPg(url);
  const { Client, neonConfig } = await import("@neondatabase/serverless");
  neonConfig.webSocketConstructor ??= globalThis.WebSocket;
  return pgSql(async () => {
    const c = new Client({ connectionString: url });
    await c.connect();
    return c as any;
  });
}
