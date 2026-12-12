import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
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
import {
  provisionWorker,
  reactivateWorkerLogin,
  retireWorkerLogin,
} from "../../packages/database/src/provision-worker.ts";
import { withCluster } from "../restore/postgres.ts";
import { installBefore } from "./previous-schema.ts";

it("upgrades queued work to the restricted login and retries a signed delivery", async () => {
  await withCluster(async (db) => {
    await installBefore(db, "022");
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
      await expect(retireWorkerLogin(db)).rejects.toThrow("not registered");
      await expect(reactivateWorkerLogin(db)).rejects.toThrow("not registered");
      await db.query(
        "ALTER ROLE eventrelay_worker RENAME TO fixture_unrelated_role",
      );
      await expect(reactivateWorkerLogin(db)).rejects.toThrow(
        "Expected a retired",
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

it("retires the worker login on a retained cluster and resumes its signed retry with a fresh credential", async () => {
  await withCluster(async (db) => {
    await migrate(db);
    const org = randomUUID();
    await db.query(
      "INSERT INTO organizations(id,name) VALUES ($1,'Rollback')",
      [org],
    );
    await db.query("SELECT create_receiver($1,$2,'rollback')", [
      org,
      mockEndpoint,
    ]);
    const event = await publishEvent(db, org, "retained", "rollback", {});
    expect(event.status).toBe(202);
    await db.query("UPDATE events SET lab_scenario='retry_once' WHERE id=$1", [
      event.id,
    ]);
    const original = randomBytes(32).toString("hex");
    const fresh = randomBytes(32).toString("hex");
    const workerPool = (password: string) =>
      new Pool({
        ...db.options,
        user: "eventrelay_worker",
        password,
        idleTimeoutMillis: 0,
      });
    const old = workerPool(original),
      next = workerPool(fresh);
    const key = randomBytes(32);
    using store = new DatabaseSync(":memory:");
    const server = createReceiver(key, store).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks`;
      vi.stubEnv("WORKER_DB_PASSWORD", original);
      await provisionWorker(db);
      const login = async () =>
        (
          await db.query(`SELECT oid,rolcanlogin,rolpassword IS NULL AS cleared
        FROM pg_authid WHERE rolname='eventrelay_worker'`)
        ).rows[0];
      const { oid } = await login();
      await expect(reactivateWorkerLogin(db)).rejects.toThrow(
        "Expected a retired",
      );
      await db.query("GRANT eventrelay_worker TO postgres");
      await expect(retireWorkerLogin(db)).rejects.toThrow("memberships");
      await db.query("REVOKE eventrelay_worker FROM postgres");
      expect(await deliverOne(old, url, key)).toBe(true);
      const {
        rows: [{ id }],
      } = await db.query<{ id: string }>(
        "SELECT id FROM deliveries WHERE event_id=$1",
        [event.id],
      );
      const history = async () =>
        (await deliveryHistory(db, org, event.id!))!.deliveries;
      const [delivery] = await history();
      expect(delivery).toMatchObject({
        id,
        state: "retry_wait",
        attempts: [{ httpStatus: 503 }],
      });
      const stale = workerPool(original);
      try {
        // Existing connections survive NOLOGIN and must be closed separately.
        await expect(retireWorkerLogin(db)).rejects.toThrow(
          "remaining worker sessions",
        );
        expect(await login()).toEqual({
          oid,
          rolcanlogin: false,
          cleared: true,
        });
        await old.query("SELECT 1");
        await expect(stale.query("SELECT 1")).rejects.toMatchObject({
          code: "28P01",
        });
        vi.stubEnv("WORKER_DB_PASSWORD", fresh);
        await expect(reactivateWorkerLogin(db)).rejects.toThrow(
          "no open sessions",
        );
      } finally {
        await stale.end();
      }
      await old.end();
      await retireWorkerLogin(db);
      await expect(provisionWorker(db)).rejects.toThrow("unexpected authority");
      await db.query("ALTER ROLE eventrelay_worker VALID UNTIL '2000-01-01'");
      await expect(reactivateWorkerLogin(db)).rejects.toThrow(
        "unexpected authority",
      );
      await db.query("ALTER ROLE eventrelay_worker VALID UNTIL 'infinity'");
      await db.query("ALTER TABLE public.endpoints DROP COLUMN worker_lock");
      await expect(reactivateWorkerLogin(db)).rejects.toThrow("missing grants");
      await db.query(
        "ALTER TABLE public.endpoints ADD COLUMN worker_lock boolean GENERATED ALWAYS AS (true) VIRTUAL",
      );
      await db.query(
        "GRANT UPDATE(worker_lock) ON public.endpoints TO eventrelay_worker",
      );
      await db.query("GRANT SELECT ON public.session TO eventrelay_worker");
      await expect(reactivateWorkerLogin(db)).rejects.toThrow(
        "unexpected authority",
      );
      await db.query("REVOKE SELECT ON public.session FROM eventrelay_worker");
      expect(await login()).toEqual({ oid, rolcanlogin: false, cleared: true });
      expect(await history()).toEqual([delivery]);
      await reactivateWorkerLogin(db);
      expect(await login()).toEqual({ oid, rolcanlogin: true, cleared: false });
      const rejected = workerPool(original);
      try {
        await expect(rejected.query("SELECT 1")).rejects.toMatchObject({
          code: "28P01",
        });
      } finally {
        await rejected.end();
      }
      await expect
        .poll(() => deliverOne(next, url, key), { timeout: 6000 })
        .toBe(true);
      expect(await history()).toMatchObject([
        {
          id,
          state: "delivered",
          attempts: [{ httpStatus: 503 }, { httpStatus: 200 }],
        },
      ]);
      expect(store.prepare("SELECT delivery_id FROM receipts").all()).toEqual([
        { delivery_id: id },
      ]);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      if (!old.ending) await old.end();
      await next.end();
    }
  });
}, 120000);
