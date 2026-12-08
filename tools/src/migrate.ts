// Applies database migrations to DATABASE_URL (Neon, or the local dev database).
import { connectPg } from "@stats/db";
import { migrate } from "@stats/db/node";
import { requireDatabaseUrl } from "./env.js";

const sql = await connectPg(requireDatabaseUrl());
try {
  const applied = await migrate(sql, (s) => console.log(s));
  console.log(applied.length ? `${applied.length} migration(s) applied` : "schema up to date");
} finally {
  await sql.close();
}
