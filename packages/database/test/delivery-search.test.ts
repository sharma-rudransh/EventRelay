import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { deliverOne } from "../../../apps/worker/src/worker.ts";
import { migrate } from "../src/migrate.ts";
import { publishEvent } from "../src/ingestion.ts";

const schema = "search_" + randomUUID().replaceAll("-", "");
const admin = new Pool(),
  db = new Pool({ max: 5, options: "-c search_path=" + schema });
const origin = "http://127.0.0.1:3000",
  app = createApp(db, origin, randomBytes(32).toString("hex"), {
    allowSignup: true,
  });
const owner = request.agent(app),
  member = request.agent(app),
  outside = request.agent(app);
const header = { "X-EventRelay-Request": "1" };
let org: string, foreign: string, root: string, outsideUser: string;
async function register(agent: typeof owner) {
  return (
    await agent
      .post("/api/auth/sign-up/email")
      .set("Origin", origin)
      .send({
        email: randomUUID() + "@example.test",
        password: randomBytes(32).toString("hex"),
        name: "Fixture",
      })
      .expect(200)
  ).body.user.id;
}
beforeAll(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(db);
  const ownerId = await register(owner);
  const user = await register(member);
  outsideUser = await register(outside);
  const create = (agent: typeof owner) =>
    agent
      .post("/v1/organizations")
      .set(header)
      .send({ name: "Fixture" })
      .expect(201);
  org = (await create(owner)).body.id;
  foreign = (await create(outside)).body.id;
  root = `/v1/organizations/${org}`;
  await owner
    .post(root + "/members")
    .set("X-EventRelay-Expected-User", ownerId)
    .set(
      "X-EventRelay-Roster-Version",
      (await owner.get(root + "/members").expect(200)).body.version,
    )
    .set(header)
    .send({ userId: user })
    .expect(201);
});
beforeEach(async () => {
  // No pending work from another scenario may be claimed by the real worker.
  await db.query("DELETE FROM events");
});
afterAll(async () => {
  await db.end();
  try {
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
  }
});

it("finds an older failure, shows a scheduled retry, and preserves attempts through owner replay", async () => {
  const path = root + "/deliveries";
  const endpointId = (
    await owner
      .post(root + "/endpoints")
      .set(header)
      .send({ type: "invoice.failed" })
      .expect(201)
  ).body.id;
  const eventId = (
    await publishEvent(db, org, randomUUID(), "invoice.failed", {
      private: "payload",
    })
  ).id!;
  const from = "2026-01-01T12:00:00.123456Z",
    until = "2026-01-01T12:00:00.123457Z";
  await db.query("UPDATE events SET created_at=$2 WHERE id=$1", [
    eventId,
    from,
  ]);
  await db.query(
    `INSERT INTO events(organization_id,type,data,created_at)
    SELECT $1,'later','{}',$2 FROM generate_series(1,25)`,
    [org, until],
  );
  const recent = (await member.get(root + "/dashboard").expect(200)).body
    .events;
  expect(recent).toHaveLength(24);
  expect(recent.map((r: { id: string }) => r.id)).not.toContain(eventId);
  let status = 503;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(status).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const key = randomBytes(32),
    run = () =>
      deliverOne(
        db,
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
        key,
      );
  try {
    await run();
    const filters = { endpointId, eventType: "invoice.failed", from, until };
    const retry = (
      await member
        .get(path)
        .query({ ...filters, status: "retry_wait" })
        .expect(200)
    ).body;
    expect(retry.items).toEqual([
      {
        id: expect.any(String),
        endpointId,
        eventId,
        eventType: "invoice.failed",
        eventCreatedAt: from,
        state: "retry_wait",
        attemptCount: 1,
        lastAttempt: { number: 1, outcome: "failed", httpStatus: 503 },
        nextAttemptAt: expect.any(String),
      },
    ]);
    const id = retry.items[0].id;
    for (const q of [
      { from: until },
      { until: from },
      { eventType: "other" },
      { endpointId: randomUUID() },
      { status: "dead_letter" },
    ]) {
      expect(
        (await member.get(path).query(q).expect(200)).body.items,
      ).not.toContainEqual(expect.objectContaining({ id }));
    }
    status = 410;
    await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
      id,
    ]);
    await run();
    const dead = (
      await member
        .get(path)
        .query({ ...filters, status: "dead_letter" })
        .expect(200)
    ).body.items[0];
    expect(dead).toMatchObject({
      id,
      attemptCount: 2,
      nextAttemptAt: null,
      lastAttempt: { number: 2, outcome: "failed", httpStatus: 410 },
    });
    await request(app).get(path).expect(401);
    await outside.get(path).query({ deliveryId: id }).expect(404);
    await outside
      .get(`/v1/organizations/${foreign}/deliveries`)
      .query({ deliveryId: id })
      .expect(200, { items: [], nextCursor: null });
    const replay = (agent: typeof member) =>
      agent
        .post(`${path}/${id}/replay`)
        .set(header)
        .send({ afterAttempt: dead.attemptCount });
    await replay(member).expect(404);
    await replay(outside).expect(404);
    await replay(owner).expect(202);
    status = 204;
    await run();
    expect(
      (await member.get(path).query({ deliveryId: id }).expect(200)).body.items,
    ).toMatchObject([
      {
        id,
        eventId,
        state: "delivered",
        attemptCount: 3,
        lastAttempt: { number: 3, httpStatus: 204 },
      },
    ]);
    const detail = (
      await member
        .get(root + "/dashboard")
        .query({ event: eventId })
        .expect(200)
    ).body.detail;
    expect(detail.deliveries[0]).toMatchObject({
      id,
      replayed: true,
      attempts: [
        { http_status: 204 },
        { http_status: 410 },
        { http_status: 503 },
      ],
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

it("rejects excess search before pool checkout and lets another organization publish while searches are blocked", async () => {
  const path = root + "/deliveries",
    foreignRoot = `/v1/organizations/${foreign}`;
  await outside
    .post(foreignRoot + "/endpoints")
    .set(header)
    .send({ type: "foreign.order" })
    .expect(201);
  const holder = await admin.connect();
  const pending: Promise<number>[] = [];
  try {
    await holder.query("BEGIN");
    // Only the history query needs the attempt table; publishing can proceed.
    await holder.query(
      `LOCK TABLE ${schema}.delivery_attempts IN ACCESS EXCLUSIVE MODE`,
    );
    const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0]
      .pid;
    for (let i = 0; i < 2; i++)
      pending.push(member.get(path).then((r) => r.status));
    await expect
      .poll(
        async () =>
          (
            await admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
              [pid],
            )
          ).rowCount,
        { timeout: 3000 },
      )
      .toBe(2);

    let checkouts = 0;
    const count = () => {
      checkouts++;
    };
    db.on("acquire", count);
    try {
      await outside
        .get(foreignRoot + "/deliveries")
        .timeout(2000)
        .expect("Retry-After", "1")
        .expect(429, { error: "delivery_search_busy" });
      expect(checkouts).toBe(0);
    } finally {
      db.off("acquire", count);
    }
    const accepted = await outside
      .post(foreignRoot + "/events")
      .set(header)
      .set("X-EventRelay-Expected-User", outsideUser)
      .set("Idempotency-Key", randomUUID())
      .send({ type: "foreign.order", data: {} })
      .timeout(2000)
      .expect(202);
    expect(
      (
        await admin.query(
          `SELECT state FROM ${schema}.deliveries WHERE organization_id=$1 AND event_id=$2`,
          [foreign, accepted.body.id],
        )
      ).rows,
    ).toEqual([{ state: "pending" }]);
  } finally {
    try {
      await holder.query("ROLLBACK");
    } finally {
      holder.release();
    }
    await Promise.allSettled(pending);
  }
  expect(await Promise.all(pending)).toEqual([200, 200]);
  await outside.get(foreignRoot + "/deliveries").expect(200);
});

it("pages across tied events and fan-out at microsecond precision without repeating after a newer publish", async () => {
  const type = "batch",
    path = root + "/deliveries";
  for (let i = 0; i < 2; i++)
    await owner
      .post(root + "/endpoints")
      .set(header)
      .send({ type })
      .expect(201);
  for (let i = 0; i < 3; i++) {
    const { id } = await publishEvent(db, org, randomUUID(), type, {});
    await db.query("UPDATE events SET created_at=$2 WHERE id=$1", [
      id,
      i === 0 ? "2026-01-01T00:00:00.000001Z" : "2026-01-01T00:00:00.000002Z",
    ]);
  }
  const expected = (
    await db.query(
      `SELECT d.id FROM deliveries d JOIN events e ON e.id=d.event_id
    WHERE e.organization_id=$1 AND e.type=$2 ORDER BY e.created_at DESC,e.id DESC,d.id DESC`,
      [org, type],
    )
  ).rows.map((r) => r.id);
  const first = (
    await member.get(path).query({ eventType: type, limit: 1 }).expect(200)
  ).body;
  expect(first.items[0]).toMatchObject({
    state: "pending",
    lastAttempt: null,
    nextAttemptAt: null,
  });
  await publishEvent(db, org, randomUUID(), type, {});
  const ids = [first.items[0].id];
  let next = first.nextCursor;
  for (let page = 0; next && page < 4; page++) {
    const body = (
      await member
        .get(path)
        .query({ eventType: type, limit: 2, after: next })
        .expect(200)
    ).body;
    ids.push(...body.items.map((r: { id: string }) => r.id));
    next = body.nextCursor;
  }
  expect(next).toBeNull();
  expect(ids).toEqual(expected);
  await member
    .get(path)
    .query({ after: first.nextCursor, status: "processing" })
    .expect(400);
  await outside
    .get(path)
    .query({ after: first.nextCursor, eventType: type })
    .expect(404);
  await outside
    .get(`/v1/organizations/${foreign}/deliveries`)
    .query({ after: first.nextCursor, eventType: type })
    .expect(400);
  for (const invalid of [
    { limit: "101" },
    { limit: "0" },
    { after: "garbage" },
    { endpointId: "bad" },
    { status: "unknown" },
    { from: "2026-02-30T00:00:00Z" },
    { from: "2026-12-02T00:00:00Z", until: "2026-12-01T00:00:00Z" },
    { eventType: ["a", "b"] },
    { unknown: "x" },
  ])
    await member.get(path).query(invalid).expect(400);
});
