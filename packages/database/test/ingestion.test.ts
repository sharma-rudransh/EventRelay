import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { app as receiver } from "../../../apps/mock-receiver/src/app.ts";
import { deliverOne } from "../../../apps/worker/src/worker.ts";
import { claimDelivery, finishDelivery } from "../src/deliveries.ts";
import {
  deliveryHistory,
  mockEndpoint,
  publishEvent,
} from "../src/ingestion.ts";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";

const schema = "ingestion_" + randomUUID().replaceAll("-", "");
const admin = createPool();
const options = "-c search_path=" + schema;
const db = new Pool({ options, max: 5, connectionTimeoutMillis: 5000 });
const org = randomUUID();
const other = randomUUID();
beforeAll(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(db);
  await db.query(
    "INSERT INTO organizations(id,name) VALUES ($1,'publisher'),($2,'other')",
    [org, other],
  );
});
beforeEach(async () => {
  await db.query("TRUNCATE events, endpoints, deliveries, delivery_attempts");
});
afterAll(async () => {
  await db.end();
  try {
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
  }
});

async function subscribe(tenant = org, type = "order.created") {
  await db.query(
    "INSERT INTO endpoints(organization_id, url, event_type) VALUES ($1,$2,$3)",
    [tenant, mockEndpoint, type],
  );
}
function publish(key: string, tenant = org) {
  return publishEvent(db, tenant, key, "order.created", {
    order: 1,
    paid: true,
  });
}

it("serializes concurrent replays and fans out only once to matching tenant subscriptions", async () => {
  await subscribe();
  await subscribe();
  await subscribe(other);
  await subscribe(org, "order.updated");
  const results = await Promise.all([publish("one"), publish("one")]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 202]);
  const id = results[0].id!;
  expect(results[1].id).toBe(id);
  expect((await deliveryHistory(db, org, id))?.deliveries).toHaveLength(2);
  expect(await deliveryHistory(db, other, id)).toBeUndefined();
  expect(
    await publishEvent(db, org, "one", "order.created", {
      paid: true,
      order: 1,
    }),
  ).toEqual({ status: 200, id });
  expect(
    await publishEvent(db, org, "one", "order.created", { order: 2 }),
  ).toEqual({ status: 409 });
  expect(
    await publishEvent(db, org, "one", "order.updated", {
      paid: true,
      order: 1,
    }),
  ).toEqual({ status: 409 });
  expect((await publish("one", other)).id).not.toBe(id);
});

it("accepts an event without subscriptions and keeps its original fan-out on replay", async () => {
  const event = await publish("no-subscribers");
  expect(event.status).toBe(202);
  await subscribe();
  expect(await publish("no-subscribers")).toEqual({
    status: 200,
    id: event.id,
  });
  expect(await deliveryHistory(db, org, event.id!)).toEqual({ deliveries: [] });
});

it("rolls back the event and idempotency key when a matching delivery cannot be inserted", async () => {
  await subscribe();
  await db.query(
    "ALTER TABLE deliveries ADD CONSTRAINT inject_failure CHECK (false)",
  );
  try {
    await expect(publish("retry")).rejects.toMatchObject({ code: "23514" });
  } finally {
    await db.query("ALTER TABLE deliveries DROP CONSTRAINT inject_failure");
  }
  expect((await db.query("SELECT id FROM events")).rowCount).toBe(0);
  expect((await db.query("SELECT id FROM deliveries")).rowCount).toBe(0);
  expect((await publish("retry")).status).toBe(202);
});

it("recovers after a claiming process exits and records both attempts", async () => {
  await subscribe();
  const event = await publish("recovery");
  const child = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import {createPool} from './packages/database/src/pool.ts'; import {claimDelivery} from './packages/database/src/deliveries.ts'; const pool=createPool(); console.log(JSON.stringify(await claimDelivery(pool))); process.exit(0);",
    ],
    { env: { ...process.env, PGOPTIONS: options }, timeout: 8000 },
  );
  const abandoned = JSON.parse(child.stdout);
  expect(abandoned.event_id).toBe(event.id);
  expect(await claimDelivery(db)).toBeUndefined();
  // Let the production lease elapse on the database clock without modifying the row.
  await db.query(
    "SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM available_at - clock_timestamp()))) FROM deliveries WHERE id=$1",
    [abandoned.id],
  );
  expect(await finishDelivery(db, abandoned, 200)).toBe(false);
  const server = receiver.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    expect(await deliverOne(db, `http://127.0.0.1:${port}/webhooks`)).toBe(
      true,
    );
    expect(await finishDelivery(db, abandoned, 500)).toBe(false);
    expect(await deliverOne(db)).toBe(false);
    expect(
      (await deliveryHistory(db, org, event.id!))?.deliveries,
    ).toMatchObject([
      {
        id: abandoned.id,
        state: "delivered",
        attempts: [
          { number: 1, outcome: "abandoned", httpStatus: null },
          { number: 2, outcome: "delivered", httpStatus: 200 },
        ],
      },
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 45000);

it("drains a shared backlog with three independent workers and one live claim per worker", async () => {
  await subscribe();
  const total = 12;
  await Promise.all(
    Array.from({ length: total }, (_, i) => publish("concurrent-" + i)),
  );
  const expected = await db.query<{ id: string }>("SELECT id FROM deliveries");
  expect(expected.rowCount).toBe(total);

  const received: string[] = [];
  const gate = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    req.resume();
    received.push(String(req.headers["x-eventrelay-delivery-id"]));
    await gate.promise;
    res.writeHead(204).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const fixture = fileURLToPath(
    new URL("./fixtures/drain-worker.ts", import.meta.url),
  );
  const workers = Array.from({ length: 3 }, () =>
    promisify(execFile)(
      process.execPath,
      [fixture, `http://127.0.0.1:${port}/webhooks`],
      { env: { ...process.env, PGOPTIONS: options }, timeout: 15000 },
    ),
  );
  // Observe overlap before allowing any receiver response or completion.
  const results = Promise.allSettled(workers);
  try {
    await expect
      .poll(() => received.length, { timeout: 4500, interval: 20 })
      .toBe(3);
    const states = await db.query(
      "SELECT state, count(*)::int AS count FROM deliveries GROUP BY state ORDER BY state",
    );
    expect(states.rows).toEqual([
      { state: "pending", count: 9 },
      { state: "processing", count: 3 },
    ]);
    gate.resolve();
    const completed = (await Promise.all(workers)).map((child) =>
      JSON.parse(child.stdout),
    );
    expect(new Set(completed.map((child) => child.pid)).size).toBe(3);
    expect(completed.every((child) => child.processed > 0)).toBe(true);
    expect(received.sort()).toEqual(expected.rows.map((row) => row.id).sort());
    const successes =
      await db.query(`SELECT d.id FROM deliveries d JOIN delivery_attempts a ON a.delivery_id=d.id
      WHERE d.state='delivered' AND d.attempt_count=1 AND a.number=1 AND a.outcome='delivered' AND a.http_status=204`);
    expect(successes.rowCount).toBe(total);
  } finally {
    gate.resolve();
    await results;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 20000);

it("records a receiver error and leaves it available in delivery history", async () => {
  await subscribe();
  const event = await publish("failure");
  const server = receiver.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    await deliverOne(db, `http://127.0.0.1:${port}/missing`);
    expect(
      (await deliveryHistory(db, org, event.id!))?.deliveries,
    ).toMatchObject([
      {
        state: "failed",
        attempts: [{ outcome: "failed", httpStatus: 404 }],
      },
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("rejects a completion that entered before expiry but acquired the row lock afterwards", async () => {
  await subscribe();
  const event = await publish("waiting-finish");
  const first = (await claimDelivery(db))!;
  // Shorten only this fixture's lease. Do not change its row while the finisher waits.
  await db.query(
    "UPDATE deliveries SET available_at = clock_timestamp() + interval '2 seconds' WHERE id=$1",
    [first.id],
  );
  const holder = await db.connect();
  let finishing: Promise<boolean> | undefined;
  try {
    await holder.query("BEGIN");
    const locked = await holder.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid FROM deliveries WHERE id=$1 FOR UPDATE",
      [first.id],
    );
    finishing = finishDelivery(db, first, 500);
    // Confirm the completion arrived before expiry; release the unmodified row after expiry.
    const deadline = Date.now() + 3000;
    while (true) {
      const waiters = await db.query(
        "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
        [locked.rows[0].pid],
      );
      if (waiters.rowCount) break;
      if (Date.now() > deadline)
        throw Error("Completion did not wait for the locked delivery");
      await delay(10);
    }
    const lease = await holder.query(
      "SELECT available_at > clock_timestamp() AS live FROM deliveries WHERE id=$1",
      [first.id],
    );
    expect(lease.rows[0].live).toBe(true);
    await holder.query(
      "SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM available_at - clock_timestamp()))) FROM deliveries WHERE id=$1",
      [first.id],
    );
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  expect(await finishing).toBe(false);
  const next = (await claimDelivery(db))!;
  expect(next.attempt_count).toBe(first.attempt_count + 1);
  expect(await finishDelivery(db, first, 200)).toBe(false);
  expect(await finishDelivery(db, next, 204)).toBe(true);
  expect(await finishDelivery(db, first, 500)).toBe(false);
  expect((await deliveryHistory(db, org, event.id!))?.deliveries).toMatchObject(
    [
      {
        id: first.id,
        state: "delivered",
        attempts: [
          { number: 1, outcome: "abandoned", httpStatus: null },
          { number: 2, outcome: "delivered", httpStatus: 204 },
        ],
      },
    ],
  );
}, 10000);

it("skips a locked delivery and claims other ready work", async () => {
  await subscribe();
  const first = await publish("first");
  const second = await publish("second");
  const holder = await db.connect();
  const contender = new Pool({
    options,
    max: 1,
    statement_timeout: 2500,
    connectionTimeoutMillis: 3000,
  });
  try {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM deliveries WHERE event_id=$1 FOR UPDATE",
      [first.id],
    );
    const otherClaim = await claimDelivery(contender);
    expect(otherClaim?.event_id).toBe(second.id);
    expect(await claimDelivery(contender)).toBeUndefined();
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await contender.end();
  }
  expect((await claimDelivery(db))?.event_id).toBe(first.id);
});
