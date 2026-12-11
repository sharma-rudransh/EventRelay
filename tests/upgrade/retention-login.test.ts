import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { migrate } from "../../packages/database/src/migrate.ts";
import { provisionRetention } from "../../packages/database/src/provision-retention.ts";
import { retentionBatch } from "../../packages/database/src/retention.ts";
import { replayDelivery } from "../../packages/database/src/deliveries.ts";
import { withCluster } from "../restore/postgres.ts";
import { installBefore } from "./previous-schema.ts";

it("upgrades populated retention, skips busy and replayed work, and denies unrelated access", async () => {
  await withCluster(async (db) => {
    await installBefore(db, "024");
    const org = randomUUID(),
      owner = randomUUID();
    await db.query(
      "INSERT INTO organizations(id,name) VALUES ($1,'Retention upgrade')",
      [org],
    );
    await db.query(
      `INSERT INTO "user"(id,name,email,"emailVerified") VALUES ($1,'Owner','owner@example.test',false)`,
      [owner],
    );
    await db.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES ($1,$2,'owner')",
      [org, owner],
    );
    const endpoint = (
      await db.query(
        "SELECT create_receiver($1,'http://127.0.0.1:4000/webhooks','old') AS id",
        [org],
      )
    ).rows[0].id;
    const events = await db.query<{ id: string }>(
      `INSERT INTO events(organization_id,type,data,created_at,retention_check_at)
      SELECT $1,'old','{}',now()-interval '40 days',now()-interval '10 days' FROM generate_series(1,4) RETURNING id`,
      [org],
    );
    const [expired, active, locked, replayed] = events.rows.map(({ id }) => id);
    for (const event of [expired, active, locked, replayed]) {
      await db.query(
        `INSERT INTO deliveries(organization_id,event_id,endpoint_id,destination_revision,state,state_changed_at,attempt_count)
        VALUES ($1,$2,$3,1,$4,now()-interval '35 days',1)`,
        [org, event, endpoint, event === active ? "retry_wait" : "dead_letter"],
      );
    }
    expect(await migrate(db)).toContain("024_retention_login.sql");
    const password = randomBytes(32).toString("hex");
    const cleaner = new Pool({
      ...db.options,
      user: "eventrelay_retention",
      password,
    });
    try {
      vi.stubEnv("RETENTION_DB_PASSWORD", password);
      await provisionRetention(db);
      await provisionRetention(db);
      expect(
        (await cleaner.query("SELECT current_user")).rows[0].current_user,
      ).toBe("eventrelay_retention");
      for (const sql of [
        "SELECT data FROM events LIMIT 0",
        "SELECT id FROM session LIMIT 0",
        "SELECT sealed FROM endpoint_signing_keys LIMIT 0",
        "UPDATE deliveries SET state='delivered' WHERE false",
        "DELETE FROM delivery_attempts WHERE false",
        "CREATE TABLE public.retention_ddl_check(id integer)",
      ])
        await expect(cleaner.query(sql)).rejects.toMatchObject({
          code: "42501",
        });
      const id = (
        await db.query("SELECT id FROM deliveries WHERE event_id=$1", [
          replayed,
        ])
      ).rows[0].id;
      expect(await replayDelivery(db, org, id, owner, 1)).toBe(202);
      const expected = { examined: 4, eligible: 2, deleted: 0 };
      expect(await retentionBatch(cleaner, "preview")).toEqual(expected);
      expect(await retentionBatch(cleaner, "preview")).toEqual(expected);
      const lock = await db.connect();
      try {
        await lock.query("BEGIN");
        await lock.query(
          "SELECT id FROM deliveries WHERE event_id=$1 FOR UPDATE",
          [locked],
        );
        expect(await retentionBatch(cleaner, "apply")).toEqual({
          examined: 4,
          eligible: 1,
          deleted: 1,
        });
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
      expect(
        (await db.query("SELECT id FROM events")).rows.map((r) => r.id).sort(),
      ).toEqual([active, locked, replayed].sort());
      expect(
        (
          await db.query(
            "SELECT count(*)::int AS n FROM delivery_replays WHERE delivery_id=$1",
            [id],
          )
        ).rows[0].n,
      ).toBe(1);
      expect(
        (
          await db.query("SELECT id FROM deliveries WHERE event_id=$1", [
            expired,
          ])
        ).rowCount,
      ).toBe(0);
      expect((await retentionBatch(cleaner, "apply")).examined).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      await cleaner.end();
    }
  });
}, 120000);
