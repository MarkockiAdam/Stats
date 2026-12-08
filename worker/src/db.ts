import { connectPg, type Sql } from "@stats/db";
import type { Env } from "./env.js";

/** Opens a database connection for one request. Always close it (see withDb). */
export function openDb(env: Env): Promise<Sql> {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  return connectPg(env.DATABASE_URL);
}

export async function withDb<T>(env: Env, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = await openDb(env);
  try {
    return await fn(sql);
  } finally {
    await sql.close();
  }
}
