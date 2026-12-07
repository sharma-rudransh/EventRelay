import { randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";
import { saveEvent } from "../src/records.ts";

const pool = createPool();
const origin = "http://127.0.0.1:3000";
const app = createApp(pool, origin, randomBytes(32).toString("hex"), {
  allowSignup: true,
});
const accounts = new Map<string, ReturnType<typeof request.agent>>();
const emails: string[] = [];
let owner: string;
let ownerAccount: Awaited<ReturnType<typeof register>>;
let outsider: string;
let member: string;
const header = { "X-EventRelay-Request": "1" };
const organizations: string[] = [];

function client(user: string | null) {
  if (!user) return request(app);
  const agent = accounts.get(user);
  if (!agent) throw Error("Unknown fixture identity");
  return agent;
}

async function register() {
  const email = `test-${randomUUID()}@example.test`;
  const password = randomBytes(32).toString("hex");
  emails.push(email);
  const agent = request.agent(app);
  const signup = await agent
    .post("/api/auth/sign-up/email")
    .set("Origin", origin)
    .send({ email, password, name: "Integration test" })
    .expect(200);
  const id: string = signup.body.user.id;
  accounts.set(id, agent);
  return { id, email, password, agent };
}

async function newOrg(user: string) {
  const result = await client(user)
    .post("/v1/organizations")
    .set(header)
    .send({ name: "Test org" })
    .expect(201);
  const id: string = result.body.id;
  organizations.push(id);
  return id;
}

beforeAll(async () => {
  await migrate(pool);
  ownerAccount = await register();
  owner = ownerAccount.id;
  outsider = (await register()).id;
  member = (await register()).id;
});
afterAll(async () => {
  try {
    await pool.query(
      "DELETE FROM events WHERE organization_id = ANY($1::uuid[])",
      [organizations],
    );
    await pool.query(
      "DELETE FROM endpoints WHERE organization_id = ANY($1::uuid[])",
      [organizations],
    );
    await pool.query("DELETE FROM organizations WHERE id = ANY($1::uuid[])", [
      organizations,
    ]);
    await pool.query('DELETE FROM "user" WHERE email = ANY($1::text[])', [
      emails,
    ]);
  } finally {
    await pool.end();
  }
});

it("limits the dashboard to the newest 24 tenant events and resolves selected details independently", async () => {
  const org = await newOrg(owner);
  const otherOwner = (await register()).id;
  const other = await newOrg(otherOwner);
  const path = `/v1/organizations/${org}/dashboard`;
  const empty = await client(owner).get(path).expect(200);
  expect(empty.body).toEqual({ events: [], endpoints: [], detail: null });

  const ids = Array.from({ length: 26 }, () => randomUUID());
  await pool.query(
    `INSERT INTO events(id,organization_id,type,data,created_at)
     SELECT id,$1,'batch','{}',statement_timestamp()-interval '1 day'
     FROM unnest($2::uuid[]) AS batch(id)`,
    [org, ids],
  );
  const newest = await saveEvent(pool, org, "latest", { latest: true });
  const foreign = await saveEvent(pool, other, "private", { private: true });
  const ordered = ids.sort().reverse();
  const expected = [newest, ...ordered.slice(0, 23)];
  const latest = await client(owner).get(path).expect(200);
  expect(latest.body.events.map((e: { id: string }) => e.id)).toEqual(expected);
  expect(latest.body.detail).toMatchObject({
    id: newest,
    data: { latest: true },
  });

  const older = ordered[25];
  const selected = await client(owner)
    .get(path)
    .query({ event: older })
    .expect(200);
  expect(selected.body.events).toEqual(latest.body.events);
  expect(selected.body.detail.id).toBe(older);
  const crossTenant = await client(owner)
    .get(path)
    .query({ event: foreign })
    .expect(200);
  expect(crossTenant.body.events).toEqual(latest.body.events);
  expect(crossTenant.body.detail).toBeNull();
  await client(otherOwner).get(path).query({ event: newest }).expect(404);
});

it("signs in with a password and invalidates the old cookie on sign-out", async () => {
  const { email, password, id } = ownerAccount;
  const agent = request.agent(app);
  await agent
    .post("/api/auth/sign-in/email")
    .set("Origin", origin)
    .send({ email, password: "wrong-password" })
    .expect(401);
  await agent.get("/v1/organizations").expect(401);
  const login = await agent
    .post("/api/auth/sign-in/email")
    .set("Origin", origin)
    .send({ email, password })
    .expect(200);
  const cookies: string[] = login.get("Set-Cookie") ?? [];
  expect(cookies.some((cookie) => cookie.includes("HttpOnly"))).toBe(true);
  const replay = cookies.map((cookie) => cookie.split(";")[0]).join("; ");
  const session = await agent.get("/api/auth/get-session").expect(200);
  expect(session.body.user.id).toBe(id);
  await agent.get("/v1/organizations").expect(200);
  await agent
    .post("/api/auth/sign-out")
    .set("Origin", origin)
    .send({})
    .expect(200);
  await agent.get("/v1/organizations").expect(401);
  await request(app).get("/v1/organizations").set("Cookie", replay).expect(401);
});

it("requires a session and an explicit same-origin request header for administration", async () => {
  await client(null).get("/v1/organizations").expect(401);
  await client(owner)
    .post("/v1/organizations")
    .send({ name: "test" })
    .expect(403);
  await client(null)
    .get("/v1/events/" + randomUUID())
    .expect(401);
});

it("forwards the session cookie on renewal through an organization route", async () => {
  const { agent, id } = ownerAccount;
  await pool.query(
    `UPDATE session SET "expiresAt" = now() + interval '1 hour' WHERE "userId" = $1`,
    [id],
  );
  const renewed = await agent.get("/v1/organizations").expect(200);
  const cookies = renewed.get("Set-Cookie") ?? [];
  expect(
    cookies.some(
      (value) => value.includes("session_token=") && value.includes("HttpOnly"),
    ),
  ).toBe(true);
  const subsequent = await agent.get("/v1/organizations").expect(200);
  expect(subsequent.get("Set-Cookie")).toBeUndefined();
});

it("rejects a cookie for a session whose server-side expiry has passed", async () => {
  const { agent, id } = await register();
  await agent.get("/v1/organizations").expect(200);
  await pool.query(
    'UPDATE session SET "expiresAt" = now() - interval \'1 second\' WHERE "userId" = $1',
    [id],
  );
  await agent.get("/v1/organizations").expect(401);
});

it("restricts organization visibility and membership administration", async () => {
  const org = await newOrg(owner);
  await client(owner)
    .post(`/v1/organizations/${org}/members`)
    .set(header)
    .send({ userId: randomUUID() })
    .expect(404);
  await client(outsider)
    .post(`/v1/organizations/${org}/members`)
    .set(header)
    .send({ userId: outsider })
    .expect(404);
  const invisible = await client(outsider).get("/v1/organizations").expect(200);
  expect(invisible.body).toEqual([]);
  await client(owner)
    .post(`/v1/organizations/${org}/members`)
    .set(header)
    .send({ userId: member })
    .expect(201);
  const visible = await client(member).get("/v1/organizations").expect(200);
  expect(visible.body).toEqual([{ id: org, name: "Test org", role: "member" }]);
  await client(member)
    .post(`/v1/organizations/${org}/keys`)
    .set(header)
    .send({ name: "unauthorized", scope: "events:read" })
    .expect(404);
});

it("lists owner key metadata before issuance, after issuance and after revocation", async () => {
  const org = await newOrg(owner);
  const path = `/v1/organizations/${org}/keys`;
  await client(owner).get(path).expect(200, []);
  const created = await client(owner)
    .post(path)
    .set(header)
    .send({ name: "Order reader", scope: "events:read" })
    .expect(201);
  const list = await client(owner)
    .get(path)
    .expect("Cache-Control", "no-store")
    .expect(200);
  expect(list.body).toEqual([
    {
      id: created.body.id,
      name: "Order reader",
      scope: "events:read",
      createdAt: expect.any(String),
      revokedAt: null,
    },
  ]);
  await client(owner)
    .delete(`${path}/${created.body.id}`)
    .set(header)
    .expect(204);
  const revoked = await client(owner).get(path).expect(200);
  expect(revoked.body).toEqual([
    { ...list.body[0], revokedAt: expect.any(String) },
  ]);
});

it("keeps key administration private to the target organization's owner", async () => {
  const org = await newOrg(owner);
  const other = await newOrg(outsider);
  const path = `/v1/organizations/${org}/keys`;
  await client(owner)
    .post(`/v1/organizations/${org}/members`)
    .set(header)
    .send({ userId: member })
    .expect(201);
  const key = { name: "Private reader", scope: "events:read" };
  const created = await client(owner)
    .post(path)
    .set(header)
    .send(key)
    .expect(201);
  await client(null).get(path).expect(401);
  for (const actor of [member, outsider]) {
    await client(actor).get(path).expect(404);
    await client(actor).post(path).set(header).send(key).expect(404);
    await client(actor)
      .delete(`${path}/${created.body.id}`)
      .set(header)
      .expect(404);
  }
  await client(outsider).get(`/v1/organizations/${other}/keys`).expect(200, []);
  const list = await client(owner).get(path).expect(200);
  expect(list.body).toMatchObject([{ id: created.body.id, revokedAt: null }]);
});

it("enforces key scope, organization isolation and immediate revocation", async () => {
  const org = await newOrg(owner);
  const other = await newOrg(outsider);
  const event = await saveEvent(pool, org, "order.created", {});
  const foreignEvent = await saveEvent(pool, other, "order.created", {});
  const path = `/v1/organizations/${org}/keys`;
  await client(outsider)
    .post(path)
    .set(header)
    .send({ name: "foreign", scope: "events:read" })
    .expect(404);
  const read = await client(owner)
    .post(path)
    .set(header)
    .send({ name: "reader", scope: "events:read" })
    .expect(201);
  const publish = await client(owner)
    .post(path)
    .set(header)
    .send({ name: "publisher", scope: "events:publish" })
    .expect(201);
  const auth = { Authorization: `Bearer ${read.body.token}` };
  await client(null).get(`/v1/events/${event}`).set(auth).expect(200);
  await client(null).get(`/v1/events/${foreignEvent}`).set(auth).expect(404);
  await client(null)
    .get(`/v1/events/${event}`)
    .set("Authorization", `Bearer ${publish.body.token}`)
    .expect(403);
  await client(null).get("/v1/organizations").set(auth).expect(401);
  await client(outsider)
    .delete(`/v1/organizations/${other}/keys/${read.body.id}`)
    .set(header)
    .expect(404);
  await client(owner).delete(`${path}/${read.body.id}`).set(header).expect(204);
  await client(null).get(`/v1/events/${event}`).set(auth).expect(401);
});

it("publishes from an owner session with normal fan-out, duplicate handling and shared rate limits", async () => {
  const org = await newOrg(owner);
  const root = `/v1/organizations/${org}`;
  const key = randomUUID();
  const payload = { type: "order.created", data: { note: "x".repeat(9000) } };
  const send = (user: string | null, id = key) =>
    client(user)
      .post(`${root}/events`)
      .set(header)
      .set("Idempotency-Key", id)
      .set("X-EventRelay-Expected-User", user ?? owner);
  await client(owner)
    .post(`${root}/members`)
    .set(header)
    .send({ userId: member })
    .expect(201);
  for (let i = 0; i < 2; i++)
    await client(owner)
      .post(`${root}/endpoints`)
      .set(header)
      .send({ type: payload.type })
      .expect(201);
  await send(null).send(payload).expect(401);
  await client(owner).post(`${root}/events`).send(payload).expect(403);
  // A valid session, including a second owner of the same org, cannot use a
  // draft composed by a different account. Check both new and settled keys.
  await pool.query(
    "INSERT INTO memberships (organization_id,user_id,role) VALUES ($1,$2,'owner')",
    [org, outsider],
  );
  await client(owner)
    .post(`${root}/events`)
    .set(header)
    .set("Idempotency-Key", key)
    .send(payload)
    .expect(412);
  const stale = () =>
    send(outsider)
      .set("X-EventRelay-Expected-User", owner)
      .send(payload)
      .expect(412, { error: "session_account_mismatch" });
  await stale();
  const accepted = await send(owner).send(payload).expect(202);
  await stale();
  await send(outsider).send(payload).expect(200, accepted.body);
  await pool.query(
    "DELETE FROM memberships WHERE organization_id=$1 AND user_id=$2",
    [org, outsider],
  );
  await send(owner).send(payload).expect(200, accepted.body);
  await send(owner)
    .send({ ...payload, data: {} })
    .expect(409);
  for (const actor of [member, outsider]) {
    await send(actor).send(payload).expect(404);
    await send(actor)
      .send({ ...payload, data: {} })
      .expect(404);
    await send(actor, randomUUID()).send(payload).expect(404);
  }
  const snapshot = await client(owner).get(`${root}/dashboard`).expect(200);
  expect(snapshot.body.events).toMatchObject([
    { id: accepted.body.id, total: 2 },
  ]);
  const token = await client(owner)
    .post(`${root}/keys`)
    .set(header)
    .send({ name: "publisher", scope: "events:publish" })
    .expect(201);
  const bearer = (id: string) =>
    client(null)
      .post("/v1/events")
      .set("Authorization", `Bearer ${token.body.token}`)
      .set("Idempotency-Key", id);
  await bearer(key).send(payload).expect(200, accepted.body);
  await pool.query(
    "INSERT INTO events(organization_id,type,data) SELECT $1,'fixture','{}' FROM generate_series(1,59)",
    [org],
  );
  for (const req of [send(owner, randomUUID()), bearer(randomUUID())]) {
    await req
      .send(payload)
      .expect("Retry-After", "60")
      .expect(429, { error: "publish_rate_limited" });
  }
  await send(owner).send(payload).expect(200, accepted.body);
});

it("publishes through a scoped key and exposes delivery history only to the tenant's readers", async () => {
  const org = await newOrg(owner);
  const other = await newOrg(outsider);
  const endpointPath = `/v1/organizations/${org}/endpoints`;
  await client(outsider)
    .post(endpointPath)
    .set(header)
    .send({ type: "invoice" })
    .expect(404);
  await client(owner)
    .post(endpointPath)
    .set(header)
    .send({ type: "invoice", url: "https://example.test" })
    .expect(400);
  const ep = await client(owner)
    .post(endpointPath)
    .set(header)
    .send({ type: "invoice" })
    .expect(201);
  async function credential(user: string, tenant: string, scope: string) {
    const key = await client(user)
      .post(`/v1/organizations/${tenant}/keys`)
      .set(header)
      .send({ name: "test", scope })
      .expect(201);
    return { Authorization: "Bearer " + key.body.token };
  }
  const publisher = await credential(owner, org, "events:publish");
  const reader = await credential(owner, org, "events:read");
  const foreign = await credential(outsider, other, "events:read");
  const send = () => request(app).post("/v1/events");
  const payload = { type: "invoice", data: { id: 23 } };
  await send().send(payload).expect(401);
  await send().set(reader).send(payload).expect(403);
  await send().set(publisher).send(payload).expect(400);
  await send()
    .set(publisher)
    .set("Idempotency-Key", "sample")
    .type("text")
    .send("invoice")
    .expect(415);
  await send()
    .set(publisher)
    .set("Idempotency-Key", "sample")
    .send({ type: "invoice", data: { large: "x".repeat(65536) } })
    .expect(413);
  await send()
    .set(publisher)
    .set("Idempotency-Key", "sample")
    .type("json")
    .send('{"type":"invoice","data":{"amount":1e400}}')
    .expect(400);
  await send()
    .set(publisher)
    .set("Idempotency-Key", "sample")
    .send({ type: "invoice", data: { text: "\u0000" } })
    .expect(400);
  await send()
    .set(publisher)
    .set("Idempotency-Key", "sample")
    .send({ type: "invoice", data: [] })
    .expect(400);
  const accepted = await send()
    .set(publisher)
    .set("Idempotency-Key", "sample")
    .send(payload)
    .expect(202);
  const replay = await send()
    .set(publisher)
    .set("Idempotency-Key", "sample")
    .send(payload)
    .expect(200);
  expect(replay.body).toEqual(accepted.body);
  await send()
    .set(publisher)
    .set("Idempotency-Key", "sample")
    .send({ ...payload, data: { id: 24 } })
    .expect(409);
  const history = `/v1/events/${accepted.body.id}/deliveries`;
  await request(app).get(history).set(publisher).expect(403);
  await request(app).get(history).set(foreign).expect(404);
  const response = await request(app).get(history).set(reader).expect(200);
  expect(response.body.deliveries).toMatchObject([
    { endpointId: ep.body.id, state: "pending", attempts: [] },
  ]);
});

it("returns backpressure across a tenant's keys and admits a new event when the window clears", async () => {
  const org = await newOrg(owner);
  async function publisher() {
    const key = await client(owner)
      .post(`/v1/organizations/${org}/keys`)
      .set(header)
      .send({ name: "publisher", scope: "events:publish" })
      .expect(201);
    return "Bearer " + key.body.token;
  }
  const keys = await Promise.all([publisher(), publisher()]);
  const send = (i: number) =>
    request(app)
      .post("/v1/events")
      .set("Authorization", keys[i % 2])
      .set("Idempotency-Key", String(i))
      .send({ type: "burst", data: {} });
  await pool.query(
    "INSERT INTO events(organization_id,type,data) SELECT $1,'seed','{}' FROM generate_series(1,59)",
    [org],
  );
  const results = await Promise.all(
    Array.from({ length: 4 }, (_, i) => send(i)),
  );
  expect(results.map((r) => r.status).sort()).toEqual([202, 429, 429, 429]);
  const denied = results.findIndex((r) => r.status === 429);
  expect(results[denied].headers["retry-after"]).toBe("60");
  expect(results[denied].body.error).toBe("publish_rate_limited");
  await send(results.findIndex((r) => r.status === 202)).expect(200);
  await pool.query(
    "UPDATE events SET created_at=now()-interval '61 seconds' WHERE organization_id=$1 AND type='seed'",
    [org],
  );
  await send(denied).expect(202);
});

it("serves settled publishes and returns retry guidance for a busy organization", async () => {
  const org = await newOrg(owner);
  const token = await client(owner)
    .post(`/v1/organizations/${org}/keys`)
    .set(header)
    .send({ name: "publisher", scope: "events:publish" })
    .expect(201);
  const send = (key: string) =>
    request(app)
      .post("/v1/events")
      .set("Authorization", "Bearer " + token.body.token)
      .set("Idempotency-Key", key)
      .send({ type: "busy", data: {} });
  const first = await send("settled").expect(202);
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM organizations WHERE id=$1 FOR NO KEY UPDATE",
      [org],
    );
    await send("settled").expect(200, first.body);
    await send("new")
      .timeout(2000)
      .expect("Retry-After", "1")
      .expect(429, { error: "admission_busy" });
    await client(outsider)
      .post(`/v1/organizations/${org}/endpoints`)
      .set(header)
      .send({ type: "busy" })
      .expect(404);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  await send("new").expect(202);
});

it("allows only one subscription into the final slot without exposing the limit to other tenants", async () => {
  const org = await newOrg(owner);
  await pool.query(
    "SELECT create_receiver($1,'http://127.0.0.1:4000/webhooks','seed') FROM generate_series(1,15)",
    [org],
  );
  const add = (user: string) =>
    client(user)
      .post(`/v1/organizations/${org}/endpoints`)
      .set(header)
      .send({ type: "seed" });
  const results = await Promise.all([add(owner), add(owner)]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  await add(outsider).expect(404);
});

it("bounds retained endpoints under concurrent creation and preserves retirement receipts at the cap", async () => {
  const org = await newOrg(owner);
  const root = `/v1/organizations/${org}`;
  await pool.query(
    "SELECT create_receiver($1,'http://127.0.0.1:4000/webhooks','archived') FROM generate_series(1,63)",
    [org],
  );
  await pool.query(
    `UPDATE endpoints SET enabled=false,retired_at=now(),retirement_receipt='{"canceled":[],"inFlight":[]}' WHERE organization_id=$1`,
    [org],
  );
  const add = (actor: string) =>
    client(actor)
      .post(root + "/endpoints")
      .set(header)
      .send({ type: "last" });
  const responses = await Promise.all([add(owner), add(owner)]);
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(responses.find((r) => r.status === 409)?.body.error).toBe(
    "endpoint_inventory_limit",
  );
  await add(outsider).expect(404);
  const ep = responses.find((r) => r.status === 201)!.body.id;
  const event = await client(owner)
    .post(root + "/events")
    .set(header)
    .set("Idempotency-Key", randomUUID())
    .set("X-EventRelay-Expected-User", owner)
    .send({ type: "last", data: {} })
    .expect(202);
  const path = `${root}/endpoints/${ep}`;
  const { body: receipt } = await client(owner)
    .post(path + "/retire")
    .set(header)
    .send({})
    .expect(200);
  expect(receipt).toEqual({
    canceled: [{ id: expect.any(String), event: event.body.id }],
    inFlight: [],
  });
  await add(owner).expect(409);
  expect((await client(owner).get(path).expect(200)).body.receipt).toEqual(
    receipt,
  );
  const other = await newOrg(outsider);
  await client(outsider)
    .post(`/v1/organizations/${other}/endpoints`)
    .set(header)
    .send({ type: "first" })
    .expect(201);
});
