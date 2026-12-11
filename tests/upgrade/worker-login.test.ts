import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { createReceiver } from "../../apps/mock-receiver/src/app.ts";
import { deliverOne } from "../../apps/worker/src/worker.ts";
import {
  deliveryHistory,
  mockEndpoint,
  publishEvent,
} from "../../packages/database/src/ingestion.ts";
import { migrate } from "../../packages/database/src/migrate.ts";
import { provisionWorker } from "../../packages/database/src/provision-worker.ts";
import { withCluster } from "../restore/postgres.ts";

it("upgrades queued work to the restricted login and retries a signed delivery", async () => {
  await withCluster(async (db) => {
    // Install the previous schema before creating data. Use files from this
    // checkout so the upgrade test also runs in CI's shallow clone.
    const migrations = new URL(
      "../../packages/database/migrations/",
      import.meta.url,
    );
    await db.query(
      `CREATE TABLE schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    for (const file of (await readdir(migrations))
      .filter((f) => f.endsWith(".sql") && f < "022")
      .sort()) {
      await db.query(await readFile(new URL(file, migrations), "utf8"));
      await db.query("INSERT INTO schema_migrations(filename) VALUES($1)", [
        file,
      ]);
    }
    const org = randomUUID();
    await db.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Worker upgrade')",
      [org],
    );
    await db.query("SELECT create_receiver($1,$2,'upgrade')", [
      org,
      mockEndpoint,
    ]);
    const published = await publishEvent(
      db,
      org,
      "before-upgrade",
      "upgrade",
      {},
    );
    expect(published.status).toBe(202);
    // The stock receiver verifies both signatures before exercising its 503→200 scenario.
    await db.query("UPDATE events SET lab_scenario='retry_once' WHERE id=$1", [
      published.id,
    ]);
    const before = (
      await db.query<{ id: string }>(
        "SELECT id FROM deliveries WHERE event_id=$1",
        [published.id],
      )
    ).rows[0].id;
    expect(await migrate(db)).toContain("022_worker_login.sql");

    const password = randomBytes(32).toString("hex");
    const worker = new Pool({
      ...db.options,
      user: "eventrelay_worker",
      password,
    });
    const key = randomBytes(32);
    using store = new DatabaseSync(":memory:");
    const receiver = createReceiver(key, store);
    const server = receiver.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      vi.stubEnv("WORKER_DB_PASSWORD", password);
      await db.query("CREATE ROLE eventrelay_worker NOLOGIN");
      await expect(provisionWorker(db)).rejects.toThrow("not registered");
      await db.query(
        "ALTER ROLE eventrelay_worker RENAME TO fixture_unrelated_role",
      );
      await provisionWorker(db);
      await provisionWorker(db);
      // Drift must reject rotation before changing the registered login's password.
      vi.stubEnv("WORKER_DB_PASSWORD", randomBytes(32).toString("hex"));
      await db.query("GRANT SELECT(id) ON public.session TO PUBLIC");
      await expect(provisionWorker(db)).rejects.toThrow("unexpected authority");
      await db.query("REVOKE SELECT(id) ON public.session FROM PUBLIC");
      expect(
        (await worker.query("SELECT current_user")).rows[0].current_user,
      ).toBe("eventrelay_worker");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks`;
      expect(await deliverOne(worker, url, key)).toBe(true);
      await expect
        .poll(() => deliverOne(worker, url, key), { timeout: 6000 })
        .toBe(true);
      expect(
        (await deliveryHistory(db, org, published.id!))?.deliveries,
      ).toMatchObject([
        {
          id: before,
          state: "delivered",
          attempts: [{ httpStatus: 503 }, { httpStatus: 200 }],
        },
      ]);
      expect(store.prepare("SELECT delivery_id FROM receipts").all()).toEqual([
        { delivery_id: before },
      ]);
      await provisionWorker(db);
      const rotated = new Pool({
        ...db.options,
        user: "eventrelay_worker",
        password: process.env.WORKER_DB_PASSWORD,
      });
      const stale = new Pool({
        ...db.options,
        user: "eventrelay_worker",
        password,
      });
      try {
        expect(
          (await rotated.query("SELECT current_user")).rows[0].current_user,
        ).toBe("eventrelay_worker");
        await expect(stale.query("SELECT 1")).rejects.toMatchObject({
          code: "28P01",
        });
      } finally {
        await rotated.end();
        await stale.end();
      }
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      await worker.end();
    }
  });
}, 120000);
