import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  claimDelivery,
  finishDelivery,
  replayDelivery,
} from "../src/deliveries.ts";
import { publishEvent } from "../src/ingestion.ts";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";
import { retentionBatch, retentionCycle } from "../src/retention.ts";

const schema = "retention_" + randomUUID().replaceAll("-", "");
const admin = createPool();
const db = new Pool({
  options: "-c search_path=" + schema,
  application_name: schema,
  connectionTimeoutMillis: 5000,
});
const org = randomUUID(),
  other = randomUUID(),
  owner = randomUUID();
const endpoints: string[] = [];
beforeAll(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(db);
  await db.query(
    "INSERT INTO organizations(id,name) VALUES ($1,'owner'),($2,'other')",
    [org, other],
  );
  await db.query(
    `INSERT INTO "user"(id,name,email,"emailVerified") VALUES ($1,'Owner','owner@example.test',false)`,
    [owner],
  );
  await db.query("INSERT INTO memberships VALUES ($1,$2,'owner')", [
    org,
    owner,
  ]);
  for (let i = 0; i < 2; i++) {
    const r = await db.query(
      "SELECT create_receiver($1,'http://127.0.0.1:4000/webhooks','fixture') AS id",
      [org],
    );
    endpoints.push(r.rows[0].id);
  }
});
beforeEach(async () => {
  await db.query("TRUNCATE events CASCADE");
});
afterAll(async () => {
  await db.end();
  try {
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
  }
});

// Backdate only fixture rows, never the cutoff used by the cleaner.
async function oldEvent() {
  return (
    await db.query<{ id: string }>(
      `INSERT INTO events(organization_id,type,data,created_at,retention_check_at)
     VALUES ($1,'fixture','{}',now()-interval '40 days',now()-interval '10 days') RETURNING id`,
      [org],
    )
  ).rows[0].id;
}
async function oldDelivery(
  event: string,
  state: string,
  endpoint = endpoints[0],
) {
  return (
    await db.query<{ id: string }>(
      `INSERT INTO deliveries(organization_id,event_id,endpoint_id,destination_revision,state,state_changed_at)
     VALUES ($1,$2,$3,1,$4,now()-interval '35 days') RETURNING id`,
      [org, event, endpoint, state],
    )
  ).rows[0].id;
}
async function oldDeadLetter() {
  const event = await oldEvent();
  const id = await oldDelivery(event, "dead_letter");
  await db.query("UPDATE deliveries SET attempt_count=1 WHERE id=$1", [id]);
  await db.query(
    `INSERT INTO delivery_attempts(delivery_id,number,started_at,finished_at,outcome,http_status)
    VALUES($1,1,now()-interval '35 days',now()-interval '35 days','failed',410)`,
    [id],
  );
  return { event, id };
}
async function eventIds() {
  return (
    await db.query<{ id: string }>("SELECT id FROM events ORDER BY id")
  ).rows.map((r) => r.id);
}

it("catches up across bounded transactions, reports overdue work and respects stop", async () => {
  const stop = new AbortController();
  await db.query(
    `INSERT INTO events(organization_id,type,data,created_at,retention_check_at)
    SELECT $1,'old','{}',now()-interval '31 days',now()-interval '1 hour' FROM generate_series(1,310)`,
    [org],
  );
  const first = await retentionCycle(db, stop.signal);
  expect(first).toMatchObject({ batches: 6, deleted: 300, due: 10 });
  expect(first.oldestSeconds).toBeGreaterThanOrEqual(3600);
  stop.abort();
  expect(await retentionCycle(db, stop.signal)).toMatchObject({
    deleted: 0,
    due: 10,
  });
  expect(await retentionCycle(db, new AbortController().signal)).toMatchObject({
    batches: 1,
    deleted: 10,
    due: 0,
    oldestSeconds: 0,
  });
});

it("previews without writes, caps each batch and does not release another tenant's key", async () => {
  const publish = (tenant: string) =>
    publishEvent(db, tenant, "same", "no.subscribers", { amount: 7 });
  const first = await publish(org);
  const foreign = await publish(other);
  await db.query(
    "UPDATE events SET created_at=now()-interval '31 days',retention_check_at=now()-interval '1 day' WHERE id=$1",
    [first.id],
  );
  await db.query(
    `INSERT INTO events(organization_id,type,data,created_at,retention_check_at)
    SELECT $1,'old','{}',now()-interval '31 days',now() FROM generate_series(1,54)`,
    [org],
  );
  const before = await eventIds();
  expect(await retentionBatch(db, "preview")).toEqual({
    examined: 50,
    eligible: 50,
    deleted: 0,
  });
  expect(await eventIds()).toEqual(before);
  expect(await publish(org)).toEqual({ status: 200, id: first.id });
  expect((await retentionBatch(db, "apply")).deleted).toBe(50);
  expect((await retentionBatch(db, "apply")).deleted).toBe(5);
  expect(await eventIds()).toEqual([foreign.id]);
  expect((await retentionBatch(db, "apply")).examined).toBe(0);
  const again = await publish(org);
  expect(again.status).toBe(202);
  expect(again.id).not.toBe(first.id);
  expect(await publish(other)).toEqual({ status: 200, id: foreign.id });
});

it("keeps the entire event for every active sibling or recent terminal transition", async () => {
  const keep = [];
  for (const state of ["pending", "processing", "retry_wait"]) {
    const event = await oldEvent();
    await oldDelivery(event, "delivered");
    await oldDelivery(event, state, endpoints[1]);
    keep.push(event);
  }
  for (const terminal of ["delivered", "canceled", "dead_letter"]) {
    const old = await oldEvent();
    await oldDelivery(old, terminal);
    const recent = await oldEvent();
    const id = await oldDelivery(recent, "pending");
    await db.query("UPDATE deliveries SET state=$2 WHERE id=$1", [
      id,
      terminal,
    ]);
    keep.push(recent);
  }
  expect(await retentionBatch(db, "apply")).toEqual({
    examined: 9,
    eligible: 3,
    deleted: 3,
  });
  expect(await eventIds()).toEqual(keep.sort());
  expect(
    (await db.query("SELECT count(*)::int AS n FROM deliveries")).rows[0].n,
  ).toBe(9);
  expect((await retentionBatch(db, "apply")).examined).toBe(0);
});

it("uses 720 elapsed hours rather than a calendar date or the eligibility index alone", async () => {
  const zeroSubscribers = await oldEvent();
  await db.query(
    "UPDATE events SET created_at=now()-interval '719 hours 59 minutes' WHERE id=$1",
    [zeroSubscribers],
  );
  const beforeCutoff = await oldEvent();
  const afterCutoff = await oldEvent();
  const early = await oldDelivery(beforeCutoff, "delivered");
  const late = await oldDelivery(afterCutoff, "delivered");
  await db.query(
    "UPDATE deliveries SET state_changed_at=now()-interval '720 hours 1 minute' WHERE id=$1",
    [early],
  );
  await db.query(
    "UPDATE deliveries SET state_changed_at=now()-interval '719 hours 59 minutes' WHERE id=$1",
    [late],
  );
  expect((await retentionBatch(db, "apply")).deleted).toBe(1);
  expect(await eventIds()).toEqual([zeroSubscribers, afterCutoff].sort());
});

it("rolls the whole batch back if cascading an attempt fails, then retries cleanly", async () => {
  const { id, event } = await oldDeadLetter();
  await db.query(
    "INSERT INTO delivery_replays(delivery_id,after_attempt,requested_at) VALUES($1,1,now()-interval '35 days')",
    [id],
  );
  const sibling = await oldEvent();
  await db.query(`CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture failure'; END $$;
    CREATE TRIGGER refuse_delete BEFORE DELETE ON delivery_attempts FOR EACH ROW EXECUTE FUNCTION refuse_delete()`);
  try {
    await expect(retentionBatch(db, "apply")).rejects.toThrow(
      "fixture failure",
    );
    expect(await eventIds()).toEqual([event, sibling].sort());
    for (const table of ["deliveries", "delivery_attempts", "delivery_replays"])
      expect((await db.query(`SELECT 1 FROM ${table}`)).rowCount).toBe(1);
  } finally {
    await db.query("DROP TRIGGER refuse_delete ON delivery_attempts");
  }
  expect((await retentionBatch(db, "apply")).deleted).toBe(2);
  for (const table of [
    "events",
    "deliveries",
    "delivery_attempts",
    "delivery_replays",
  ])
    expect((await db.query(`SELECT 1 FROM ${table}`)).rowCount).toBe(0);
  expect((await db.query("SELECT 1 FROM endpoints")).rowCount).toBe(2);
  expect((await db.query("SELECT 1 FROM memberships")).rowCount).toBe(1);
});

// Pause the real operation inside its transaction, after it owns its row locks.
async function holdOperation(
  table: "events" | "deliveries",
  operation: () => Promise<unknown>,
  during: () => Promise<void>,
) {
  const conn = await db.connect();
  let running: Promise<unknown> | undefined;
  try {
    const {
      rows: [{ pid }],
    } = await conn.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await conn.query("SELECT pg_advisory_lock($1::bigint)", [pid]);
    const trigger =
      table === "events" ? "BEFORE DELETE" : "AFTER UPDATE OF state";
    await db.query(`CREATE OR REPLACE FUNCTION pause_retention_test() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(${pid}::bigint); RETURN OLD; END $$;
      CREATE TRIGGER pause_retention_test ${trigger} ON ${table} FOR EACH ROW EXECUTE FUNCTION pause_retention_test()`);
    running = operation();
    await expect
      .poll(
        async () =>
          (
            await db.query(
              "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
              [pid],
            )
          ).rowCount,
      )
      .toBe(1);
    await during();
  } finally {
    try {
      await conn.query("SELECT pg_advisory_unlock_all()");
      await running;
    } finally {
      conn.release();
      await db.query(`DROP TRIGGER IF EXISTS pause_retention_test ON ${table}`);
    }
  }
}

it("preserves an uncommitted replay, its attempts and its new terminal window", async () => {
  const { event, id } = await oldDeadLetter();
  await oldDelivery(event, "delivered", endpoints[1]);
  await oldEvent(); // Unrelated eligible work still progresses.
  await holdOperation(
    "deliveries",
    async () => expect(await replayDelivery(db, org, id, owner, 1)).toBe(202),
    async () =>
      expect(await retentionBatch(db, "apply")).toEqual({
        examined: 2,
        eligible: 1,
        deleted: 1,
      }),
  );
  const claim = await claimDelivery(db);
  expect(claim?.id).toBe(id);
  expect(await finishDelivery(db, claim!, 200)).toBe(true);
  await db.query("UPDATE events SET retention_check_at=now() WHERE id=$1", [
    event,
  ]);
  expect((await retentionBatch(db, "apply")).deleted).toBe(0);
  expect(
    (await db.query("SELECT outcome FROM delivery_attempts ORDER BY number"))
      .rows,
  ).toEqual([{ outcome: "failed" }, { outcome: "delivered" }]);
  expect((await db.query("SELECT 1 FROM delivery_replays")).rowCount).toBe(1);
});

it("never acknowledges a replay of a delivery that cleanup has already locked for deletion", async () => {
  const { id } = await oldDeadLetter();
  let replay: Promise<number> | undefined;
  await holdOperation(
    "events",
    async () => expect((await retentionBatch(db, "apply")).deleted).toBe(1),
    async () => {
      expect((await retentionBatch(db, "apply")).examined).toBe(0);
      replay = replayDelivery(db, org, id, owner, 1);
      await expect
        .poll(
          async () =>
            (
              await db.query(
                "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND query LIKE 'WITH owned AS MATERIALIZED (%' AND wait_event_type='Lock'",
                [schema],
              )
            ).rowCount,
        )
        .toBeGreaterThan(0);
    },
  );
  expect(await replay).toBe(404);
  expect(await eventIds()).toEqual([]);
});
