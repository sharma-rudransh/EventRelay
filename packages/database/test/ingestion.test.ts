import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { createReceiver } from "../../../apps/mock-receiver/src/app.ts";
import {
  deliverOne,
  SigningNotReady,
  verifiedWorker,
} from "../../../apps/worker/src/worker.ts";
import { admissionTransaction, AdmissionBusy } from "../src/admission.ts";
import {
  claimDelivery,
  finishDelivery,
  replayDelivery,
} from "../src/deliveries.ts";
import {
  endpointDetail,
  retireEndpoint,
  listEndpoints,
} from "../src/endpoints.ts";
import {
  deliveryHistory,
  addSubscription,
  mockEndpoint,
  publishEvent,
} from "../src/ingestion.ts";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";
import { queueStatus } from "../src/queue-status.ts";
import { queueDetails } from "../src/queue-details.ts";

const schema = "ingestion_" + randomUUID().replaceAll("-", "");
const admin = createPool();
const options = "-c search_path=" + schema;
const db = new Pool({ options, max: 5, connectionTimeoutMillis: 5000 });
const org = randomUUID();
const other = randomUUID();
const key = randomBytes(32);
const receiptDb = new DatabaseSync(":memory:");
const receiver = createReceiver(key, receiptDb);
beforeAll(async () => {
  process.env.WEBHOOK_SIGNING_KEY = key.toString("hex");
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(db);
  await db.query(
    "INSERT INTO organizations(id,name) VALUES ($1,'publisher'),($2,'other')",
    [org, other],
  );
});
beforeEach(async () => {
  await db.query(
    "TRUNCATE events, endpoints, deliveries, delivery_attempts, delivery_replays, subscriptions, destination_revisions, receiver_proofs, endpoint_signing_keys, endpoint_key_rotations",
  );
});
afterAll(async () => {
  receiptDb.close();
  await db.end();
  try {
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
  }
});

async function subscribe(tenant = org, type = "order.created") {
  await db.query("SELECT create_receiver($1,$2,$3)", [
    tenant,
    mockEndpoint,
    type,
  ]);
}
function publish(key: string, tenant = org) {
  return publishEvent(db, tenant, key, "order.created", {
    order: 1,
    paid: true,
  });
}

it("fits the controlled receiver exactly at the serialized UTF-8 limit", async () => {
  await subscribe();
  const type = "order.created";
  const data = { price: 0.000001, note: "é" };
  data.note += "a".repeat(
    65536 - Buffer.byteLength(JSON.stringify({ type, data })),
  );
  expect(
    (
      await publishEvent(db, org, "limit", type, {
        ...data,
        note: data.note + "a",
      })
    ).status,
  ).toBe(413);
  expect((await publishEvent(db, org, "limit", type, data)).status).toBe(202);
  const server = receiver.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    await deliverOne(
      db,
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks`,
      key,
    );
    expect((await db.query("SELECT state FROM deliveries")).rows).toEqual([
      { state: "delivered" },
    ]);
  } finally {
    server.close();
  }
});

it("pins the recipient across retry and replay, then retires only outstanding work and keeps an exact receipt", async () => {
  const owner = randomUUID(),
    member = randomUUID();
  for (const [id, role] of [
    [owner, "owner"],
    [member, "member"],
  ]) {
    await db.query(
      `INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,'test',$2,false)`,
      [id, id + "@example.test"],
    );
    await db.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
      [org, id, role],
    );
  }
  await subscribe();
  const ep = (await db.query("SELECT id FROM endpoints")).rows[0].id;
  expect(await addSubscription(db, org, member, ep, "invoice")).toBe(404);
  expect(await addSubscription(db, org, owner, ep, "invoice")).toBe(201);
  expect(await addSubscription(db, org, owner, ep, "invoice")).toBe(200);
  const first = await publishEvent(db, org, "v1", "invoice", {});
  await db.query(
    `INSERT INTO destination_revisions VALUES($1,$2,2,'https://unapproved.invalid/new')`,
    [org, ep],
  );
  await db.query("UPDATE endpoints SET current_revision=2 WHERE id=$1", [ep]);
  const original = (await claimDelivery(db))!;
  expect(original.url).toBe(mockEndpoint);
  await finishDelivery(db, original, 503);
  await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
    original.id,
  ]);
  const retry = (await claimDelivery(db))!;
  expect(retry.url).toBe(mockEndpoint);
  await finishDelivery(db, retry, 410);
  expect(await replayDelivery(db, org, original.id, owner, 2)).toBe(409);
  expect(await replayDelivery(db, org, original.id, owner, 2, 2)).toBe(202);
  expect(await replayDelivery(db, org, original.id, owner, 2)).toBe(200);
  const replay = (await claimDelivery(db))!;
  expect(replay.url).toBe(mockEndpoint);
  await finishDelivery(db, replay, 200);
  const active = async (key: string) => {
    await publish(key);
    const claim = (await claimDelivery(db))!;
    expect(claim.url).toBe("https://unapproved.invalid/new");
    return claim;
  };
  const rejected = await active("permanent-failure");
  await finishDelivery(db, rejected, 410);
  const delayed = await active("retrying");
  await finishDelivery(db, delayed, 503, false, "900");
  const lost = await active("lost-flight"),
    failed = await active("failed-flight");
  await publish("successful-flight");
  expect(await retireEndpoint(db, org, member, ep)).toBeNull();
  expect(await retireEndpoint(db, other, owner, ep)).toBeNull();
  const holder = await db.connect();
  const { live, pending, receipt } = await (async () => {
    // The worker has chosen a delivery, but its claim is not committed when
    // the owner retires. The receipt must reflect the committed claim.
    try {
      await holder.query("BEGIN");
      const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0]
        .pid;
      const live = (await claimDelivery(holder))!;
      const pending = await publish("waiting");
      const retiring = retireEndpoint(db, org, owner, ep);
      try {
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
      } finally {
        await holder.query("COMMIT");
      }
      return { live, pending, receipt: await retiring };
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  })();
  expect(receipt?.inFlight.map((e) => e.id).sort()).toEqual(
    [live.id, lost.id, failed.id].sort(),
  );
  expect(receipt?.canceled.map((e) => e.event).sort()).toEqual(
    [delayed.event_id, pending.id].sort(),
  );
  expect(await finishDelivery(db, live, 200)).toBe(true);
  expect(await finishDelivery(db, failed, 503)).toBe(true);
  await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
    lost.id,
  ]);
  expect(await claimDelivery(db)).toBeNull();
  expect(await claimDelivery(db)).toBeUndefined();
  for (const [event, state, outcome] of [
    [live.event_id, "delivered", "delivered"],
    [failed.event_id, "canceled", "failed"],
    [lost.event_id, "canceled", "abandoned"],
  ]) {
    expect((await deliveryHistory(db, org, event))?.deliveries).toMatchObject([
      { state, attempts: [{ number: 1, outcome }] },
    ]);
  }
  expect((await deliveryHistory(db, org, first.id!))?.deliveries).toMatchObject(
    [{ state: "delivered" }],
  );
  expect(await replayDelivery(db, org, failed.id, owner, 1)).toBe(409);
  expect(await replayDelivery(db, org, rejected.id, owner, 1)).toBe(409);
  expect(
    (await deliveryHistory(db, org, (await publish("after")).id!))?.deliveries,
  ).toEqual([]);
  expect(await retireEndpoint(db, org, owner, ep)).toEqual(receipt);
  expect((await endpointDetail(db, org, member, ep)).receipt).toEqual(receipt);
  expect(await endpointDetail(db, other, member, ep)).toBeUndefined();
  expect(
    (await listEndpoints(db, org, member, true, null)).items,
  ).toMatchObject([{ id: ep, enabled: false }]);
});

it("correlates concurrent tenant and auth 500s when PostgreSQL cannot see the application tables", async () => {
  const isolated = new Pool({ options: "-c search_path=pg_catalog" });
  const error = vi.fn();
  const origin = "http://127.0.0.1:3000";
  const app = createApp(isolated, origin, randomBytes(32).toString("hex"), {
    logger: { error, warn: vi.fn() },
  });
  try {
    const [tenant, auth] = await Promise.all([
      request(app)
        .get(`/v1/events/${randomUUID()}/deliveries?secret=private-query`)
        .set(
          "Authorization",
          "Bearer er_" + randomBytes(32).toString("base64url"),
        )
        .expect(500, { error: "internal_error" }),
      request(app)
        .post("/api/auth/sign-in/email")
        .set("Origin", origin)
        .send({ email: "private@example.test", password: "private-password" })
        .expect(500, { error: "internal_error" }),
    ]);
    const ids = [tenant, auth].map(
      (response) => response.headers["x-request-id"],
    );
    expect(ids.every((id) => typeof id === "string" && id.length === 36)).toBe(
      true,
    );
    expect(ids[0]).not.toBe(ids[1]);
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith({
      event: "api_request_error",
      method: "GET",
      route: "/v1/events/:id/deliveries",
      code: "db_missing_relation",
      requestId: ids[0],
    });
    expect(error).toHaveBeenCalledWith({
      event: "api_request_error",
      method: "POST",
      route: "/api/auth/*splat",
      code: "internal_error",
      requestId: ids[1],
    });
  } finally {
    await isolated.end();
  }
});

it("keeps liveness available and bounds readiness checks while the API pool is exhausted", async () => {
  const small = new Pool({ options, max: 1, connectionTimeoutMillis: 5000 });
  const app = createApp(
    small,
    "http://127.0.0.1:3000",
    randomBytes(32).toString("hex"),
  );
  try {
    const held = await small.connect();
    try {
      const burst = Promise.all(
        Array.from({ length: 8 }, () =>
          request(app)
            .get("/ready")
            .expect("Cache-Control", "no-store")
            .expect(503, { status: "unavailable" }),
        ),
      );
      await request(app).get("/health").expect(200, { status: "ok" });
      await burst;
      // The HTTP budget elapsed first. All callers shared one outstanding checkout.
      expect(small.waitingCount).toBe(1);
    } finally {
      held.release();
    }
    await expect
      .poll(async () => (await request(app).get("/ready")).status)
      .toBe(200);
  } finally {
    await small.end();
  }
});

it("reports age since work was due, including expired leases but not future retries or terminal work", async () => {
  expect(await queueStatus(db)).toEqual({ oldestDueAgeMs: null });
  await subscribe();
  await publish("delayed");
  const retry = (await claimDelivery(db))!;
  await finishDelivery(db, retry, 503, false, "300");
  await publish("lease");
  const lease = (await claimDelivery(db))!;
  expect(await queueStatus(db)).toEqual({ oldestDueAgeMs: null });
  await db.query(
    "UPDATE deliveries SET available_at=statement_timestamp()-interval '10 seconds' WHERE id=$1",
    [retry.id],
  );
  expect((await queueStatus(db)).oldestDueAgeMs).toBeGreaterThanOrEqual(10000);
  await db.query(
    "UPDATE deliveries SET available_at=statement_timestamp()-interval '30 seconds' WHERE id=$1",
    [lease.id],
  );
  expect((await queueStatus(db)).oldestDueAgeMs).toBeGreaterThanOrEqual(30000);
  const reclaimed = (await claimDelivery(db))!;
  expect(reclaimed.id).toBe(lease.id);
  await finishDelivery(db, reclaimed, 410);
  await finishDelivery(db, (await claimDelivery(db))!, 200);
  await db.query("UPDATE deliveries SET available_at=now()-interval '1 day'");
  expect(await queueStatus(db)).toEqual({ oldestDueAgeMs: null });
});

it("shows the operator a scheduled 503 retry, a due retry and its recovery", async () => {
  const cli = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["packages/database/src/queue-status-cli.ts", ...args],
      { env: { ...process.env, PGOPTIONS: options }, timeout: 8000 },
    );
  expect(JSON.parse((await cli()).stdout)).toEqual({ oldestDueAgeMs: null });
  const outcomes = { delivered: 0, failed: 0, abandoned: 0, unfinished: 0 };
  const empty = {
    asOf: expect.any(String),
    oldestDueAgeMs: null,
    retries: { due: 0, scheduled: 0 },
    firstAttemptWait: { samples: 0, p95Ms: null },
    attemptsLast15Minutes: outcomes,
    endpointsWithFailures: [],
  };
  const report = async () => JSON.parse((await cli("--details")).stdout);
  expect(await report()).toEqual(empty);
  await subscribe();
  const endpointId = (await db.query("SELECT id FROM endpoints")).rows[0].id;
  await publish("operator-check");
  let requests = 0;
  const server = createServer((req, res) => {
    if (++requests === 1) res.writeHead(503, { "Retry-After": "900" }).end();
    else receiver(req, res);
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks`;
    expect(await deliverOne(db, url, key)).toBe(true);
    const failed = {
      ...empty,
      retries: { due: 0, scheduled: 1 },
      firstAttemptWait: { samples: 1, p95Ms: expect.any(Number) },
      attemptsLast15Minutes: { ...outcomes, failed: 1 },
      endpointsWithFailures: [{ endpointId, failedAttempts: 1 }],
    };
    expect(await report()).toEqual(failed);
    await db.query(
      "UPDATE deliveries SET available_at=now() WHERE state='retry_wait'",
    );
    expect(await report()).toEqual({
      ...failed,
      oldestDueAgeMs: expect.any(Number),
      retries: { due: 1, scheduled: 0 },
    });
    expect(await deliverOne(db, url, key)).toBe(true);
    expect(await report()).toEqual({
      ...failed,
      retries: empty.retries,
      attemptsLast15Minutes: { ...outcomes, failed: 1, delivered: 1 },
    });
    expect(requests).toBe(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await expect(
    promisify(execFile)(
      process.execPath,
      ["packages/database/src/queue-status-cli.ts", "--details"],
      {
        env: { ...process.env, PGDATABASE: `absent_${schema}` },
        timeout: 8000,
      },
    ),
  ).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringMatching(/^Queue status unavailable\s*$/),
  });
}, 20000);

it("limits the endpoint list without truncating the totals and excludes older attempts", async () => {
  for (let i = 0; i < 12; i++) await subscribe();
  await publish("many-endpoints");
  // All twelve have one observed failure; age one attempt out of the window.
  for (let i = 0; i < 12; i++)
    await finishDelivery(db, (await claimDelivery(db))!, 410);
  await db.query(`UPDATE delivery_attempts SET started_at=now()-interval '16 minutes'
    WHERE delivery_id=(SELECT id FROM deliveries ORDER BY endpoint_id DESC LIMIT 1)`);
  // The remaining eleven first attempts started exactly two seconds after publication.
  await db.query("UPDATE events SET created_at=now()-interval '30 seconds'");
  await db.query(`UPDATE delivery_attempts a SET started_at=e.created_at+interval '2 seconds'
    FROM deliveries d JOIN events e ON e.id=d.event_id
    WHERE a.delivery_id=d.id AND a.started_at >= now()-interval '15 minutes'`);
  const details = await queueDetails(db);
  expect(details.attemptsLast15Minutes.failed).toBe(11);
  expect(details.firstAttemptWait).toEqual({ samples: 11, p95Ms: 2000 });
  expect(details.endpointsWithFailures).toEqual(
    (
      await db.query(
        'SELECT id AS "endpointId", 1 AS "failedAttempts" FROM endpoints ORDER BY id LIMIT 10',
      )
    ).rows,
  );
});

it("pauses before claiming with mismatched keys and checks again after a receiver key change", async () => {
  const mismatched = createReceiver(randomBytes(32), receiptDb);
  let destination = mismatched;
  const server = createServer((req, res) => destination(req, res)).listen(
    0,
    "127.0.0.1",
  );
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks`;
    const poll = verifiedWorker(db, url, key);
    await subscribe();
    const history = async (id: string) =>
      (await deliveryHistory(db, org, id))?.deliveries;
    const first = await publish("before-start");
    await expect(poll()).rejects.toBeInstanceOf(SigningNotReady);
    expect(await history(first.id!)).toMatchObject([
      { state: "pending", attempts: [] },
    ]);
    destination = receiver;
    expect(await poll()).toBe(true);
    expect(await history(first.id!)).toMatchObject([
      { state: "delivered", attempts: [{ number: 1, httpStatus: 200 }] },
    ]);
    destination = mismatched;
    const second = await publish("in-flight");
    await poll();
    expect(await history(second.id!)).toMatchObject([
      { state: "dead_letter", attempts: [{ httpStatus: 401 }] },
    ]);
    const third = await publish("after-change");
    await expect(poll()).rejects.toBeInstanceOf(SigningNotReady);
    expect(await history(third.id!)).toMatchObject([
      { state: "pending", attempts: [] },
    ]);
    destination = receiver;
    await poll();
    expect(await history(third.id!)).toMatchObject([
      { state: "delivered", attempts: [{ number: 1, httpStatus: 200 }] },
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("expires a waiting admission without checking out a database client", async () => {
  const small = new Pool({ options, max: 2, connectionTimeoutMillis: 500 });
  const entered = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const holder = admissionTransaction(small, org, async () => {
    entered.resolve();
    await done.promise;
  });
  try {
    await entered.promise;
    const waiting = admissionTransaction(small, org, async () => {
      throw Error("expired operation ran");
    });
    const expired = expect(waiting).rejects.toBeInstanceOf(AdmissionBusy);
    expect(
      (await publishEvent(small, other, "independent", "check", {})).status,
    ).toBe(202);
    await expired;
  } finally {
    done.resolve();
    await holder;
    await small.end();
  }
});

it("limits concurrent fan-out per tenant and admits a rejected publish after space is freed", async () => {
  for (let i = 0; i < 16; i++) await subscribe();
  await subscribe(other);
  const results = await Promise.all(
    Array.from({ length: 7 }, (_, i) => publish("burst-" + i)),
  );
  expect(results.map((r) => r.status).sort()).toEqual([
    202, 202, 202, 202, 429, 429, 429,
  ]);
  const rejected = results.findIndex((r) => r.status === 429);
  expect(
    (await publish("burst-" + results.findIndex((r) => r.status === 202)))
      .status,
  ).toBe(200);
  expect((await publish("unaffected", other)).status).toBe(202);
  expect(
    (
      await db.query("SELECT id FROM deliveries WHERE organization_id=$1", [
        org,
      ])
    ).rowCount,
  ).toBe(64);
  await db.query("UPDATE deliveries SET state='delivered' WHERE event_id=$1", [
    results.find((r) => r.status === 202)!.id,
  ]);
  expect((await publish("burst-" + rejected)).status).toBe(202);
});

it("dead-letters an unapproved stored destination without sending a request", async () => {
  await subscribe();
  await db.query(
    `WITH added AS (INSERT INTO destination_revisions SELECT organization_id,id,2,'https://unapproved.invalid/webhooks' FROM endpoints RETURNING endpoint_id)
     UPDATE endpoints SET current_revision=2 FROM added WHERE id=added.endpoint_id`,
  );
  const event = await publish("blocked");
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.writeHead(204).end();
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    await deliverOne(
      db,
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks`,
    );
    expect(hits).toBe(0);
    expect(
      (await deliveryHistory(db, org, event.id!))?.deliveries,
    ).toMatchObject([
      { state: "dead_letter", attempts: [{ httpStatus: null }] },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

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
  // Seed the backlog before exercising worker concurrency. Concurrent fixture
  // publishes can hit tenant admission backpressure before any worker starts.
  for (let i = 0; i < total; i++) await publish("concurrent-" + i);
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
      .poll(() => received.length, { timeout: 10000, interval: 20 })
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
        state: "dead_letter",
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

it("gives a ready neighbor a worker during repeated 503s and uses spare workers after the neighbor drains", async () => {
  await subscribe();
  await subscribe(other);
  const original = await publish("first-failure");
  const arrivals: string[] = [];
  let hold: Promise<void> | undefined;
  let healthy: string | undefined;
  const server = createServer(async (req, res) => {
    const event = String(req.headers["x-eventrelay-event-id"]);
    arrivals.push(event);
    await hold;
    if (event === healthy) receiver(req, res);
    else res.writeHead(503, { "retry-after": "900" }).end();
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks`;
    const poll = () => deliverOne(db, url, key);
    expect(await poll()).toBe(true);
    expect(arrivals).toEqual([original.id]);
    // Make this controlled retry due again ahead of the rest of the burst.
    await db.query(
      "UPDATE deliveries SET available_at=now() WHERE event_id=$1 AND state='retry_wait'",
      [original.id],
    );
    for (let n = 0; n < 6; n++) await publish(`older-${n}`);
    healthy = (await publish("neighbor", other)).id!;

    async function wave() {
      arrivals.length = 0;
      const gate = Promise.withResolvers<void>();
      hold = gate.promise;
      const workers = Promise.allSettled([poll(), poll(), poll()]);
      try {
        await expect.poll(() => arrivals.length).toBe(3);
        expect(new Set(arrivals).size).toBe(3);
        return [...arrivals];
      } finally {
        gate.resolve();
        expect(await workers).toEqual(
          Array(3).fill({ status: "fulfilled", value: true }),
        );
      }
    }
    const mixed = await wave();
    expect(mixed).toContain(healthy);
    expect(mixed).toContain(original.id);
    expect(
      (await deliveryHistory(db, org, original.id!))?.deliveries,
    ).toMatchObject([
      {
        state: "retry_wait",
        attempts: [{ httpStatus: 503 }, { httpStatus: 503 }],
      },
    ]);
    expect(
      (await deliveryHistory(db, other, healthy))?.deliveries,
    ).toMatchObject([{ state: "delivered", attempts: [{ httpStatus: 200 }] }]);
    // No hard per-tenant cap or reserved idle slot when only one tenant is due.
    expect(await wave()).not.toContain(healthy);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 15000);

it("claims beyond a fully locked fairness window without stealing a locked lease", async () => {
  await subscribe();
  await subscribe(other);
  // Seed a full 64+1 eligible prefix without relying on publisher rate limits.
  await db.query(`WITH events_added AS (
      INSERT INTO events(organization_id,type,data)
      SELECT e.organization_id,'order.created','{}'::jsonb FROM endpoints e, generate_series(1,33)
      RETURNING organization_id,id
    ) INSERT INTO deliveries(organization_id,event_id,endpoint_id,destination_revision)
      SELECT a.organization_id,a.id,e.id,e.current_revision FROM events_added a
      JOIN endpoints e ON e.organization_id=a.organization_id`);
  const holder = await db.connect();
  try {
    await holder.query("BEGIN");
    const locked = await holder.query(
      "SELECT id FROM deliveries ORDER BY available_at,id LIMIT 65 FOR UPDATE",
    );
    const claim = await claimDelivery(db);
    expect(claim?.id).toEqual(expect.any(String));
    expect(locked.rows.map((r) => r.id)).not.toContain(claim!.id);
    expect(await claimDelivery(db)).toBeUndefined();
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
});

it("retries a lost response after its scheduled time and preserves the receiver's deduplication key", async () => {
  await subscribe();
  const event = await publish("lost-response");
  const ids: string[] = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* Receive the complete event before losing the response. */
    }
    ids.push(String(req.headers["x-eventrelay-delivery-id"]));
    if (ids.length === 1) req.socket.destroy();
    else if (ids.length === 2) res.writeHead(503).end();
    else res.writeHead(204).end();
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    expect(await deliverOne(db, url)).toBe(true);
    expect(
      (await deliveryHistory(db, org, event.id!))?.deliveries,
    ).toMatchObject([
      {
        state: "retry_wait",
        nextAttemptAt: expect.any(String),
        attempts: [{ number: 1, outcome: "failed", httpStatus: null }],
      },
    ]);
    expect(await deliverOne(db, url)).toBe(false);
    await expect
      .poll(() => deliverOne(db, url), { timeout: 4000, interval: 50 })
      .toBe(true);
    await expect
      .poll(() => deliverOne(db, url), { timeout: 5000, interval: 50 })
      .toBe(true);
    expect(ids).toEqual([expect.any(String), ids[0], ids[0]]);
    expect(
      (await deliveryHistory(db, org, event.id!))?.deliveries,
    ).toMatchObject([
      {
        id: ids[0],
        state: "delivered",
        nextAttemptAt: null,
        attempts: [
          { number: 1, outcome: "failed" },
          { number: 2, outcome: "failed", httpStatus: 503 },
          { number: 3, outcome: "delivered", httpStatus: 204 },
        ],
      },
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 10000);

it("applies one durable receiver effect when the first acknowledgement is lost", async () => {
  await subscribe();
  const event = await publish("receiver-commit-lost-ack");
  const dir = await mkdtemp(join(tmpdir(), "eventrelay-receipts-"));
  const file = join(dir, "receipts.sqlite");
  let store = new DatabaseSync(file);
  let app = createReceiver(key, store);
  const ids: string[] = [];
  const server = createServer((req, res) => {
    ids.push(String(req.headers["x-eventrelay-delivery-id"]));
    if (ids.length === 1) {
      // Drop the real receiver's acknowledgement at the transport boundary,
      // after its transaction but before headers or body reach the worker.
      res.end = () => {
        res.destroy();
        return res;
      };
    }
    app(req, res);
  }).listen(0, "127.0.0.1");
  const count = () =>
    store
      .prepare("SELECT accepted FROM event_counts WHERE event_type=?")
      .get("order.created");
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks`;
    expect(await deliverOne(db, url, key)).toBe(true);
    expect(count()).toEqual({ accepted: 1 });
    expect(
      (await deliveryHistory(db, org, event.id!))?.deliveries,
    ).toMatchObject([
      { state: "retry_wait", attempts: [{ number: 1, httpStatus: null }] },
    ]);
    store.close();
    store = new DatabaseSync(file);
    app = createReceiver(key, store);
    await expect
      .poll(() => deliverOne(db, url, key), { timeout: 4000, interval: 50 })
      .toBe(true);
    expect(
      (await deliveryHistory(db, org, event.id!))?.deliveries,
    ).toMatchObject([
      {
        id: ids[0],
        state: "delivered",
        attempts: [
          { number: 1, httpStatus: null },
          { number: 2, httpStatus: 200 },
        ],
      },
    ]);
    expect(ids).toEqual([expect.any(String), ids[0]]);
    expect(count()).toEqual({ accepted: 1 });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 10000);

it("respects receiver pacing across worker polls without letting a header extend the window", async () => {
  await subscribe();
  await publish("receiver-pacing");
  const date = (
    await db.query(
      "SELECT date_trunc('second',now()) + interval '8 minutes' AS t",
    )
  ).rows[0].t as Date;
  const farFuture = new Date(date.getTime() + 86_400_000).toUTCString();
  const headers = [
    "60",
    date.toUTCString(),
    "-1",
    "9".repeat(100),
    farFuture,
    "60",
  ];
  const server = createServer((req, res) => {
    req.resume();
    res
      .writeHead(headers.length === 6 ? 429 : 503, {
        "Retry-After": headers.shift()!,
      })
      .end();
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const schedule = async () =>
      (
        await db.query(`SELECT d.state,available_at,retry_until,
      extract(epoch FROM available_at-a.finished_at)::float8 AS seconds
      FROM deliveries d JOIN delivery_attempts a ON a.delivery_id=d.id AND a.number=d.attempt_count`)
      ).rows[0];
    const makeDue = () => db.query("UPDATE deliveries SET available_at=now()");
    expect(await deliverOne(db, url)).toBe(true);
    const first = await schedule();
    expect(first.state).toBe("retry_wait");
    expect(first.seconds).toBeCloseTo(60, 1);
    // A fresh process must read the persisted due time and deadline.
    const pollFromNewProcess = async () => {
      const child = await promisify(execFile)(
        process.execPath,
        [
          fileURLToPath(new URL("./fixtures/drain-worker.ts", import.meta.url)),
          url,
        ],
        { env: { ...process.env, PGOPTIONS: options }, timeout: 5000 },
      );
      return JSON.parse(child.stdout).processed;
    };
    expect(await pollFromNewProcess()).toBe(0);
    expect(await schedule()).toEqual(first);
    await makeDue();
    expect(await pollFromNewProcess()).toBe(1);
    expect((await schedule()).available_at).toEqual(date);
    await makeDue();
    await deliverOne(db, url);
    const third = await schedule();
    expect(third.state).toBe("retry_wait");
    expect(third.seconds).toBeGreaterThan(1.9);
    expect(third.seconds).toBeLessThanOrEqual(4);
    for (let i = 0; i < 2; i++) {
      await makeDue();
      await deliverOne(db, url);
      const capped = await schedule();
      expect(capped.state).toBe("retry_wait");
      expect(capped.seconds).toBeCloseTo(900, 1);
    }
    await db.query(
      "UPDATE deliveries SET available_at=now(),retry_until=now()+interval '30 seconds'",
    );
    const remaining = (await schedule()).retry_until;
    await deliverOne(db, url);
    expect(await schedule()).toMatchObject({
      state: "dead_letter",
      retry_until: remaining,
    });
    expect(headers).toHaveLength(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 15000);

it("keeps repeated temporary failures eligible within the window and caps ordinary waits at five minutes", async () => {
  await subscribe();
  const event = await publish("long-outage");
  const {
    rows: [initial],
  } = await db.query(
    `SELECT retry_until,
    extract(epoch FROM retry_until-e.created_at)::float8 AS window_seconds
    FROM deliveries d JOIN events e ON e.id=d.event_id WHERE event_id=$1`,
    [event.id],
  );
  expect(initial.window_seconds).toBeCloseTo(7200, 0);
  for (let n = 1; n <= 12; n++) {
    const claim = (await claimDelivery(db))!;
    expect(claim.cycle_attempt).toBe(n);
    await finishDelivery(db, claim, null);
    const {
      rows: [next],
    } = await db.query(
      `SELECT state,retry_until,extract(epoch FROM available_at-finished_at)::float8 AS seconds
      FROM deliveries JOIN delivery_attempts ON delivery_id=id WHERE id=$1 AND number=$2`,
      [claim.id, n],
    );
    const cap = Math.min(2 ** (n - 1), 300);
    expect(next.state).toBe("retry_wait");
    expect(next.retry_until).toEqual(initial.retry_until);
    expect(next.seconds).toBeGreaterThan(cap / 2 - 0.05);
    expect(next.seconds).toBeLessThanOrEqual(cap);
    await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
      claim.id,
    ]);
  }
  // Time passes while the worker is stopped. Don't send a queued retry after expiry.
  await db.query("UPDATE deliveries SET retry_until=now() WHERE event_id=$1", [
    event.id,
  ]);
  expect(await claimDelivery(db)).toBeNull();
  expect(
    (await deliveryHistory(db, org, event.id!))!.deliveries[0],
  ).toMatchObject({ state: "dead_letter" });
  expect(
    (await db.query("SELECT count(*)::int AS n FROM delivery_attempts")).rows[0]
      .n,
  ).toBe(12);
});

it("releases an expired waiting retry on a full tenant's next publish without a worker sweep", async () => {
  for (let i = 0; i < 16; i++) await subscribe();
  for (let i = 0; i < 4; i++)
    expect((await publish(`batch-${i}`)).status).toBe(202);
  const victim = (await claimDelivery(db))!;
  for (let i = 0; i < 64; i++) {
    const claim = i === 0 ? victim : (await claimDelivery(db))!;
    expect(await finishDelivery(db, claim, 503, false, "300")).toBe(true);
  }
  // One of those slots is now in-flight. Its retry window can end before its
  // lease; publishers must leave the live claim for its worker to finish.
  await db.query(
    `UPDATE deliveries SET available_at=now() WHERE id=(
    SELECT id FROM deliveries WHERE id<>$1 AND organization_id=$2 LIMIT 1)`,
    [victim.id, org],
  );
  const live = (await claimDelivery(db))!;
  await db.query("UPDATE deliveries SET retry_until=now() WHERE id=$1", [
    live.id,
  ]);
  await subscribe(other);
  expect((await publish("foreign", other)).status).toBe(202);
  const foreign = (await claimDelivery(db))!;
  expect(await finishDelivery(db, foreign, 503, false, "300")).toBe(true);
  await db.query(
    "UPDATE deliveries SET retry_until=now()-interval '1 minute',available_at=now() WHERE id=$1",
    [foreign.id],
  );
  // One new publish needs just one slot. First prove that a valid waiting
  // retry retains it. Then advance only the fixture to just before expiry.
  await db.query(
    `UPDATE endpoints SET enabled=false WHERE organization_id=$1
    AND id<>(SELECT endpoint_id FROM deliveries WHERE id=$2)`,
    [org, victim.id],
  );
  expect(await publish("needs-slot")).toMatchObject({
    status: 429,
    error: "delivery_queue_full",
  });
  await db.query(
    `UPDATE deliveries SET available_at=now(),retry_until=now()+interval '100 milliseconds' WHERE id=$1`,
    [victim.id],
  );
  await db.query(
    `SELECT pg_sleep(greatest(0, extract(epoch FROM retry_until-clock_timestamp()))) FROM deliveries WHERE id=$1`,
    [victim.id],
  );
  // A contending worker can already hold this row. Admission must not wait
  // indefinitely or count the locked slot as free.
  const holder = await db.connect();
  const contender = new Pool({ options, statement_timeout: 2000 });
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM deliveries WHERE id=$1 FOR UPDATE", [
      victim.id,
    ]);
    expect(
      await publishEvent(contender, org, "locked-slot", "order.created", {}),
    ).toMatchObject({ status: 429, error: "delivery_queue_full" });
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await contender.end();
  }
  // No worker polls. Two publishers race for exactly one expired slot.
  const results = await Promise.all([
    publish("needs-slot"),
    publish("also-needs-slot"),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([202, 429]);
  expect(
    (
      await db.query(
        `SELECT state, attempt_count, outcome,http_status FROM deliveries d
    JOIN delivery_attempts a ON a.delivery_id=d.id AND a.number=d.attempt_count WHERE d.id=$1`,
        [victim.id],
      )
    ).rows,
  ).toEqual([
    {
      state: "dead_letter",
      attempt_count: 1,
      outcome: "failed",
      http_status: 503,
    },
  ]);
  expect(
    (
      await db.query(
        `SELECT state,count(*)::int AS count FROM deliveries WHERE organization_id=$1 GROUP BY state ORDER BY state`,
        [org],
      )
    ).rows,
  ).toEqual([
    { state: "dead_letter", count: 1 },
    { state: "pending", count: 1 },
    { state: "processing", count: 1 },
    { state: "retry_wait", count: 62 },
  ]);
  expect(
    (await db.query("SELECT state FROM deliveries WHERE id=$1", [foreign.id]))
      .rows[0].state,
  ).toBe("retry_wait");
  expect(await finishDelivery(db, live, 204)).toBe(true);
}, 15000);

it("accepts a successful in-flight claim that outlives the retry window but still owns its lease", async () => {
  await subscribe();
  const event = await publish("in-flight");
  const claim = (await claimDelivery(db))!;
  await db.query("UPDATE deliveries SET retry_until=now() WHERE id=$1", [
    claim.id,
  ]);
  expect(await finishDelivery(db, claim, 204)).toBe(true);
  expect((await deliveryHistory(db, org, event.id!))?.deliveries).toMatchObject(
    [{ state: "delivered" }],
  );
});

it("enforces the HTTP deadline and schedules a retry for a silent receiver", async () => {
  await subscribe();
  const event = await publish("deadline");
  const server = createServer((req) => req.resume()).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    expect(await deliverOne(db, url)).toBe(true);
    expect(
      (await deliveryHistory(db, org, event.id!))?.deliveries,
    ).toMatchObject([
      {
        state: "retry_wait",
        attempts: [{ outcome: "failed", httpStatus: null }],
      },
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 10000);

it("reclaims expired leases beyond three attempts and retires them when the retry window closes", async () => {
  await subscribe();
  const event = await publish("abandon-budget");
  for (let attempt = 1; attempt <= 4; attempt++) {
    const claim = (await claimDelivery(db))!;
    expect(claim.cycle_attempt).toBe(attempt);
    await db.query("UPDATE deliveries SET available_at = now() WHERE id = $1", [
      claim.id,
    ]);
    expect(await finishDelivery(db, claim, 200)).toBe(false);
  }
  await db.query("UPDATE deliveries SET retry_until=now() WHERE event_id=$1", [
    event.id,
  ]);
  await subscribe(other);
  const waiting = await publish("next-in-queue", other);
  expect(await deliverOne(db)).toBe(true);
  const next = (await claimDelivery(db))!;
  expect(next.event_id).toBe(waiting.id);
  expect(await finishDelivery(db, next, 204)).toBe(true);
  expect(await deliverOne(db)).toBe(false);
  expect((await deliveryHistory(db, org, event.id!))?.deliveries).toMatchObject(
    [
      {
        state: "dead_letter",
        attempts: [1, 2, 3, 4].map((number) => ({
          number,
          outcome: "abandoned",
        })),
      },
    ],
  );
});

it.each([301, 400, 401, 410])(
  "dead-letters HTTP %i immediately",
  async (status) => {
    await subscribe();
    const event = await publish("permanent");
    await finishDelivery(db, (await claimDelivery(db))!, status);
    expect(await claimDelivery(db)).toBeUndefined();
    expect(
      (await deliveryHistory(db, org, event.id!))?.deliveries,
    ).toMatchObject([
      {
        state: "dead_letter",
        attempts: [{ number: 1, outcome: "failed", httpStatus: status }],
      },
    ]);
  },
);

it("exhausts retries, restricts replay to the owning tenant's owner, and preserves the audit trail", async () => {
  const origin = "http://127.0.0.1:3000";
  const app = createApp(db, origin, randomBytes(32).toString("hex"), {
    allowSignup: true,
  });
  async function register() {
    const agent = request.agent(app);
    const signup = await agent
      .post("/api/auth/sign-up/email")
      .set("Origin", origin)
      .send({
        email: randomUUID() + "@example.test",
        password: randomBytes(24).toString("hex"),
        name: "Test",
      })
      .expect(200);
    return { agent, id: signup.body.user.id as string };
  }
  const owner = await register();
  const member = await register();
  const outsider = await register();
  await db.query(
    "INSERT INTO memberships (organization_id,user_id,role) VALUES ($1,$3,'owner'),($1,$4,'member'),($2,$5,'owner')",
    [org, other, owner.id, member.id, outsider.id],
  );
  const header = { "X-EventRelay-Request": "1" };
  await subscribe();
  const event = await publish("replay-budget");
  const first = (await claimDelivery(db))!;
  const path = `/v1/organizations/${org}/deliveries/${first.id}/replay`;
  const replay = (afterAttempt = 3) =>
    owner.agent.post(path).set(header).send({ afterAttempt });
  await replay(1).expect(409);
  for (const [i, status] of [429, 503, 408].entries()) {
    const claim = i === 0 ? first : (await claimDelivery(db))!;
    if (i === 2)
      await db.query("UPDATE deliveries SET retry_until=now() WHERE id=$1", [
        claim.id,
      ]);
    expect(await finishDelivery(db, claim, status)).toBe(true);
    if (i < 2) {
      const timing = await db.query(
        `SELECT EXTRACT(EPOCH FROM (available_at - finished_at))::float8 AS seconds
        FROM deliveries JOIN delivery_attempts ON delivery_id = id WHERE id=$1 AND number=$2 AND state='retry_wait'`,
        [first.id, i + 1],
      );
      expect(timing.rows[0].seconds).toBeGreaterThanOrEqual(
        0.5 * (i + 1) - 0.05,
      );
      expect(timing.rows[0].seconds).toBeLessThanOrEqual(i + 1);
      await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
        first.id,
      ]);
    }
  }
  expect(await claimDelivery(db)).toBeUndefined();
  const history = async () =>
    (await deliveryHistory(db, org, event.id!))!.deliveries[0];
  const before = await history();
  expect(before).toMatchObject({
    state: "dead_letter",
    replays: [],
    attempts: [429, 503, 408].map((httpStatus, i) => ({
      number: i + 1,
      outcome: "failed",
      httpStatus,
    })),
  });
  const key = await owner.agent
    .post(`/v1/organizations/${org}/keys`)
    .set(header)
    .send({ name: "reader", scope: "events:read" })
    .expect(201);
  await request(app).post(path).set(header).expect(401);
  await request(app)
    .post(path)
    .set(header)
    .set("Authorization", "Bearer " + key.body.token)
    .expect(401);
  await owner.agent.post(path).expect(403);
  await owner.agent.post(path).set(header).expect(400);
  await replay(2).expect(409);
  await member.agent
    .post(path)
    .set(header)
    .send({ afterAttempt: 3 })
    .expect(404);
  await outsider.agent
    .post(path)
    .set(header)
    .send({ afterAttempt: 3 })
    .expect(404);
  await outsider.agent
    .post(path.replace(org, other))
    .set(header)
    .send({ afterAttempt: 3 })
    .expect(404);
  expect(await history()).toEqual(before);
  // A manual replay must reserve a queue slot, just like a new publish.
  for (let i = 1; i < 16; i++) await subscribe();
  const backlog = await Promise.all(
    Array.from({ length: 4 }, (_, i) => publish("fill-" + i)),
  );
  for (let i = 0; i < 64; i++) {
    const queued = (await claimDelivery(db))!;
    expect(await finishDelivery(db, queued, 503, false, "300")).toBe(true);
  }
  // Publishing now needs exactly one slot, the 65th.
  await db.query(
    "UPDATE endpoints SET enabled=false WHERE organization_id=$1 AND id<>(SELECT endpoint_id FROM deliveries WHERE id=$2)",
    [org, first.id],
  );
  expect(await publish("over-capacity")).toMatchObject({
    status: 429,
    error: "delivery_queue_full",
  });
  await replay().expect("Retry-After", "1").expect(429);
  expect(await history()).toEqual(before);
  await db.query(
    "UPDATE deliveries SET state='delivered' WHERE event_id = ANY($1::uuid[])",
    [backlog.map((r) => r.id)],
  );
  const responses = await Promise.all([replay(), replay()]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 202]);
  const next = (await claimDelivery(db))!;
  expect(next).toMatchObject({
    id: first.id,
    attempt_count: 4,
    cycle_attempt: 1,
  });
  expect(await finishDelivery(db, first, 204)).toBe(false);
  const {
    rows: [window],
  } = await db.query(
    "SELECT extract(epoch FROM retry_until-now())::float8 AS remaining FROM deliveries WHERE id=$1",
    [first.id],
  );
  expect(window.remaining).toBeGreaterThan(7190);
  expect(window.remaining).toBeLessThanOrEqual(7200);
  await finishDelivery(db, next, 425);
  await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
    first.id,
  ]);
  expect(await finishDelivery(db, (await claimDelivery(db))!, 410)).toBe(true);
  // The first response was lost. The original request must not replay a newer dead letter.
  await replay(3).expect(200, { id: first.id });
  expect(await claimDelivery(db)).toBeUndefined();
  expect(await history()).toMatchObject({
    state: "dead_letter",
    replays: [{ afterAttempt: 3 }],
  });
  await outsider.agent
    .post(path)
    .set(header)
    .send({ afterAttempt: 3 })
    .expect(404);
  await replay(5).expect(202);
  expect(await finishDelivery(db, (await claimDelivery(db))!, 204)).toBe(true);
  await replay(5).expect(200);
  await replay(6).expect(409);
  const result = await request(app)
    .get(`/v1/events/${event.id}/deliveries`)
    .set("Authorization", "Bearer " + key.body.token)
    .expect(200);
  expect(result.body.deliveries).toMatchObject([
    {
      id: first.id,
      state: "delivered",
      replays: [3, 5].map((afterAttempt) => ({
        afterAttempt,
        requestedAt: expect.any(String),
      })),
      attempts: [429, 503, 408, 425, 410, 204].map((httpStatus, i) => ({
        number: i + 1,
        httpStatus,
      })),
    },
  ]);
  expect(
    (
      await db.query(
        "SELECT requested_by FROM delivery_replays WHERE delivery_id=$1",
        [first.id],
      )
    ).rows,
  ).toEqual([{ requested_by: owner.id }, { requested_by: owner.id }]);
  // Expiry before the first send in a new cycle is terminal, but must
  // not reuse the previous owner's replay decision or fabricate HTTP receipt.
  const unsent = await publish("expired-before-claim");
  await db.query("UPDATE deliveries SET retry_until=now() WHERE event_id=$1", [
    unsent.id,
  ]);
  expect(await claimDelivery(db)).toBeNull();
  const {
    rows: [expired],
  } = await db.query(
    "SELECT d.id, a.number, a.outcome,a.http_status FROM deliveries d JOIN delivery_attempts a ON a.delivery_id=d.id WHERE event_id=$1 AND d.state='dead_letter'",
    [unsent.id],
  );
  expect(expired).toMatchObject({
    number: 1,
    outcome: "abandoned",
    http_status: null,
  });
  const expiredPath = path.replace(first.id, expired.id);
  await owner.agent
    .post(expiredPath)
    .set(header)
    .send({ afterAttempt: 1 })
    .expect(202);
  await db.query("UPDATE deliveries SET retry_until=now() WHERE id=$1", [
    expired.id,
  ]);
  expect(await claimDelivery(db)).toBeNull();
  await owner.agent
    .post(expiredPath)
    .set(header)
    .send({ afterAttempt: 1 })
    .expect(200);
  await owner.agent
    .post(expiredPath)
    .set(header)
    .send({ afterAttempt: 2 })
    .expect(202);
}, 15000);
