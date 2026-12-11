import { readdir, readFile } from "node:fs/promises";
import type { Pool } from "pg";

// Use this checkout's migrations so the rehearsal also runs in shallow CI clones.
export async function installBefore(db: Pool, cutoff: string) {
  const migrations = new URL(
    "../../packages/database/migrations/",
    import.meta.url,
  );
  await db.query(
    `CREATE TABLE schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
  );
  for (const file of (await readdir(migrations))
    .filter((f) => f.endsWith(".sql") && f < cutoff)
    .sort()) {
    await db.query(await readFile(new URL(file, migrations), "utf8"));
    await db.query("INSERT INTO schema_migrations(filename) VALUES($1)", [
      file,
    ]);
  }
}
