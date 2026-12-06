import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { admissionTransaction } from "../src/admission.ts";
import { claimDelivery, finishDelivery } from "../src/deliveries.ts";
import { publishEvent, mockEndpoint } from "../src/ingestion.ts";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";

const schema = "timeouts_" + randomUUID().replaceAll("-", "");
const org = randomUUID();
const admin = createPool();
const api = createPool("api");
const worker = createPool("worker");
beforeAll(async () => {
  // Give even a misconfigured test pool a backstop against held locks.
  vi.stubEnv("PGOPTIONS", `-c search_path=${schema} -c statement_timeout=12s`);
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(admin);
  await admin.query(
    "INSERT INTO organizations(id,name) VALUES ($1,'timeouts')",
    [org],
  );
  await admin.query(
    "INSERT INTO endpoints(organization_id,url,event_type) VALUES ($1,$2,'test')",
    [org, mockEndpoint],
  );
});
afterAll(async () => {
  try {
    await Promise.all([api.end(), worker.end()]);
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
    vi.unstubAllEnvs();
  }
});

it("applies separate server-side budgets without changing maintenance sessions", async () => {
  const settings = async (pool: Pool) =>
    (
      await pool.query(`SELECT
    current_setting('statement_timeout') AS statement,
    current_setting('lock_timeout') AS lock,
    current_setting('idle_in_transaction_session_timeout') AS idle`)
    ).rows[0];
  expect(await settings(api)).toEqual({
    statement: "3s",
    lock: "750ms",
    idle: "5s",
  });
  expect(await settings(worker)).toEqual({
    statement: "5s",
    lock: "1500ms",
    idle: "10s",
  });
  const inherited = new Pool();
  try {
    expect(await settings(admin)).toEqual(await settings(inherited));
  } finally {
    await inherited.end();
  }
});

it("rolls back a publish when fan-out is locked and accepts the same key after release", async () => {
  const key = randomUUID();
  const publish = () => publishEvent(api, org, key, "test", {});
  const holder = await admin.connect();
  try {
    await holder.query("BEGIN");
    // Readers can count the queue, but the final fan-out INSERT must wait.
    await holder.query("LOCK TABLE deliveries IN SHARE MODE");
    await expect(publish()).rejects.toMatchObject({ code: "55P03" });
    expect(
      (
        await admin.query("SELECT id FROM events WHERE idempotency_key=$1", [
          key,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  const accepted = await publish();
  expect(accepted.status).toBe(202);
  expect(await publish()).toEqual({ status: 200, id: accepted.id });
  expect(
    (
      await admin.query("SELECT id FROM deliveries WHERE event_id=$1", [
        accepted.id,
      ])
    ).rowCount,
  ).toBe(1);
  await admin.query("DELETE FROM events WHERE id=$1", [accepted.id]);
});

it("keeps a timed-out worker completion and its attempt atomic, then recovers the lease", async () => {
  const event = await publishEvent(api, org, randomUUID(), "test", {});
  const claim = (await claimDelivery(worker))!;
  expect(claim.event_id).toBe(event.id);
  const holder = await admin.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT 1 FROM delivery_attempts WHERE delivery_id=$1 FOR UPDATE",
      [claim.id],
    );
    await expect(finishDelivery(worker, claim, 200)).rejects.toMatchObject({
      code: "55P03",
    });
    expect(
      (
        await admin.query(
          `SELECT state,outcome FROM deliveries d JOIN delivery_attempts a ON a.delivery_id=d.id WHERE d.id=$1`,
          [claim.id],
        )
      ).rows,
    ).toEqual([{ state: "processing", outcome: null }]);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  await admin.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
    claim.id,
  ]);
  const retry = (await claimDelivery(worker))!;
  expect(retry).toMatchObject({ id: claim.id, attempt_count: 2 });
  expect(await finishDelivery(worker, retry, 200)).toBe(true);
  expect(
    (
      await admin.query(
        "SELECT outcome FROM delivery_attempts WHERE delivery_id=$1 ORDER BY number",
        [claim.id],
      )
    ).rows,
  ).toEqual([{ outcome: "abandoned" }, { outcome: "delivered" }]);
});

it("cancels an executing statement and rolls back prior writes in its transaction", async () => {
  const id = randomUUID();
  await expect(
    admissionTransaction(api, id, async (tx) => {
      await tx.query(
        "INSERT INTO organizations(id,name) VALUES ($1,'interrupted')",
        [id],
      );
      await tx.query("SELECT pg_sleep(6)");
    }),
  ).rejects.toMatchObject({ code: "57014" });
  expect(
    (await admin.query("SELECT id FROM organizations WHERE id=$1", [id]))
      .rowCount,
  ).toBe(0);
  expect(
    await admissionTransaction(
      api,
      id,
      async (tx) => (await tx.query("SELECT 1")).rowCount,
    ),
  ).toBe(1);
}, 10000);

it("survives server termination of an idle transaction and gets a usable replacement connection", async () => {
  const id = randomUUID();
  await expect(
    admissionTransaction(api, id, async (tx) => {
      await tx.query("INSERT INTO organizations(id,name) VALUES ($1,'idle')", [
        id,
      ]);
      const closed = new Promise<void>((resolve) => tx.once("end", resolve));
      // Exercise the real idle timeout without pausing CI for the full budget.
      await tx.query("SET LOCAL idle_in_transaction_session_timeout='200ms'");
      await closed;
    }),
  ).rejects.toThrow();
  expect(
    (await api.query("SELECT id FROM organizations WHERE id=$1", [id]))
      .rowCount,
  ).toBe(0);
});
