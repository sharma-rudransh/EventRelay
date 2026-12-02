import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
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
  await db.query(
    "UPDATE deliveries SET available_at = now() - interval '1 second' WHERE id=$1",
    [abandoned.id],
  );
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
});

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
