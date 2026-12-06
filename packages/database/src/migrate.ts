import { readdir, readFile } from "node:fs/promises";
import type { Pool } from "pg";

const migrationDirectory = new URL("../migrations/", import.meta.url);

export async function migrate(pool: Pool): Promise<string[]> {
  const files = (await readdir(migrationDirectory))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Cap each lock acquisition, including the advisory lock, without limiting
    // index build time or relaxing a shorter operator-configured wait.
    await client.query(`SELECT set_config('lock_timeout',
      LEAST(NULLIF(setting::int, 0), 3000)::text || 'ms', true)
      FROM pg_settings WHERE name = 'lock_timeout'`);
    // Serialize concurrent startup and CLI runs before either reads the ledger.
    await client.query("SELECT pg_advisory_xact_lock(542301909)");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const history = await client.query<{ filename: string }>(
      "SELECT filename FROM schema_migrations",
    );
    const applied = new Set(history.rows.map((row) => row.filename));
    const pending = files.filter((file) => !applied.has(file));
    for (const file of pending) {
      await client.query(
        await readFile(new URL(file, migrationDirectory), "utf8"),
      );
      await client.query(
        "INSERT INTO schema_migrations (filename) VALUES ($1)",
        [file],
      );
    }
    await client.query("COMMIT");
    return pending;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
