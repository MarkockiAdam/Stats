import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

/** Reads DATABASE_URL etc. from the environment, falling back to worker/.dev.vars. */
export function loadEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...process.env };
  const file = join(import.meta.dirname, "..", "..", "worker", ".dev.vars");
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*"?(.*?)"?\s*$/);
      if (m && out[m[1]!] === undefined) out[m[1]!] = m[2];
    }
  }
  return out;
}

export function requireDatabaseUrl(): string {
  const url = loadEnv().DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set (environment or worker/.dev.vars).");
    process.exit(1);
  }
  return url;
}
