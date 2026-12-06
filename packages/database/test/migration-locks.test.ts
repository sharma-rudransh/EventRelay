import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";

// The migrator's advisory lock is database-wide, even across schemas. Do not
// hold it in the database where other suites are starting their migrations.
const database = "migration_test_" + randomUUID().replaceAll("-", "");
const admin = createPool();
const holder = new Pool({ database, max: 1 });
const migrator = new Pool({
  database,
  max: 1,
  lock_timeout: 0,
  statement_timeout: 8000, // independent backstop if the lock budget regresses
});
let created = false;
beforeAll(async () => {
  await admin.query("CREATE DATABASE " + database);
  created = true;
});
afterAll(async () => {
  try {
    await Promise.all([holder.end(), migrator.end()]);
    if (created) await admin.query("DROP DATABASE " + database);
  } finally {
    await admin.end();
  }
});

it("bounds startup serialization even when the session has no lock timeout", async () => {
  const client = await holder.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(542301909)");
    await expect(migrate(migrator)).rejects.toMatchObject({ code: "55P03" });
    expect(
      (await migrator.query("SHOW lock_timeout")).rows[0].lock_timeout,
    ).toBe("0");
    expect(
      (
        await migrator.query(
          "SELECT to_regclass('schema_migrations') AS ledger",
        )
      ).rows[0].ledger,
    ).toBeNull();
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}, 15000);

it("rolls back a pending upgrade through 009 on lock conflict and retries after release", async () => {
  const directory = new URL("../migrations/", import.meta.url);
  const files = (await readdir(directory))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const pending = files.filter((f) => f >= "008");
  await holder.query(
    "CREATE TABLE schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  for (const file of files.filter((f) => f < "008")) {
    await holder.query(await readFile(new URL(file, directory), "utf8"));
    await holder.query("INSERT INTO schema_migrations(filename) VALUES ($1)", [
      file,
    ]);
  }
  const org = randomUUID();
  await holder.query(
    "INSERT INTO organizations(id,name) VALUES ($1,'lock test')",
    [org],
  );
  const {
    rows: [event],
  } = await holder.query(
    "INSERT INTO events(organization_id,type,data) VALUES ($1,'test','{}') RETURNING id",
    [org],
  );

  // A cap must not loosen this smaller session budget. If it does, the
  // statement backstop fires first (57014) instead of the lock timeout (55P03).
  await migrator.query(
    "SET lock_timeout = '250ms'; SET statement_timeout = '2s'",
  );
  const client = await holder.connect();
  try {
    await client.query("BEGIN");
    // Compatible with the SELECT in 008, conflicts with CREATE INDEX in 009.
    await client.query("LOCK TABLE events IN ROW EXCLUSIVE MODE");
    await expect(migrate(migrator)).rejects.toMatchObject({ code: "55P03" });
    expect(
      (
        await migrator.query(
          "SELECT filename FROM schema_migrations WHERE filename >= '008'",
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await migrator.query(
          "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='deliveries' AND column_name='retry_until'",
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  expect(await migrate(migrator)).toEqual(pending);
  expect(await migrate(migrator)).toEqual([]);
  expect((await migrator.query("SELECT id FROM events")).rows).toEqual([event]);
  expect((await migrator.query("SHOW lock_timeout")).rows[0].lock_timeout).toBe(
    "250ms",
  );
});
