import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";
import { saveEvent } from "../src/records.ts";
import { changeMember } from "../src/memberships.ts";
import { createOrganization } from "../src/tenancy.ts";

const schema = "tenancy_" + randomUUID().replaceAll("-", "");
const admin = createPool();
const pool = new Pool({
  options: "-c search_path=" + schema,
  max: 5,
  connectionTimeoutMillis: 5000,
});
const origin = "http://127.0.0.1:3000";
const app = createApp(pool, origin, randomBytes(32).toString("hex"), {
  allowSignup: true,
});
const accounts = new Map<string, ReturnType<typeof request.agent>>();
let owner: string;
let ownerAccount: Awaited<ReturnType<typeof register>>;
let outsider: string;
let member: string;
const header = { "X-EventRelay-Request": "1" };

function client(user: string | null) {
  if (!user) return request(app);
  const agent = accounts.get(user);
  if (!agent) throw Error("Unknown fixture identity");
  return agent;
}

async function register() {
  const email = `test-${randomUUID()}@example.test`;
  const password = randomBytes(32).toString("hex");
  const agent = request.agent(app);
  const signup = await agent
    .post("/api/auth/sign-up/email")
    .set("Origin", origin)
    .send({ email, password, name: "Integration test" })
    .expect(200);
  const id: string = signup.body.user.id;
  expect(Object.keys(signup.body)).toEqual(["user"]);
  expect(Object.keys(signup.body.user)).toEqual(["id"]);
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
  return id;
}

const versionHeader = "X-EventRelay-Roster-Version";
const actorHeader = "X-EventRelay-Expected-User";
function reviewed(version: string, actor = owner) {
  return { [versionHeader]: version, [actorHeader]: actor };
}
async function rosterVersion(org: string, actor = owner): Promise<string> {
  const page = await client(actor)
    .get(`/v1/organizations/${org}/members`)
    .expect(200);
  return page.body.version;
}

beforeAll(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(pool);
  ownerAccount = await register();
  owner = ownerAccount.id;
  outsider = (await register()).id;
  member = (await register()).id;
});
afterAll(async () => {
  await pool.end();
  try {
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
  }
});

it("limits the dashboard to the newest 24 tenant events and resolves selected details independently", async () => {
  const org = await newOrg(owner);
  const otherOwner = (await register()).id;
  const other = await newOrg(otherOwner);
  const path = `/v1/organizations/${org}/dashboard`;
  const empty = await client(owner).get(path).expect(200);
  expect(empty.body).toEqual({
    viewerId: owner,
    viewerRole: "owner",
    events: [],
    endpoints: [],
    detail: null,
  });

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
  expect(latest.body.detail.id).toBe(newest);
  expect(latest.body.detail).not.toHaveProperty("data");
  const payload = (id: string) =>
    `/v1/organizations/${org}/events/${id}/payload`;
  await client(null).get(payload(newest)).expect(401);
  await client(owner).get(payload(newest)).expect(412);
  await client(owner).get(payload(newest)).set(actorHeader, member).expect(412);
  await client(owner)
    .get(payload(newest))
    .set(actorHeader, owner)
    .expect("Cache-Control", "no-store")
    .expect(200, { id: newest, data: { latest: true } });
  await client(otherOwner)
    .get(payload(newest))
    .set(actorHeader, otherOwner)
    .expect(404, { error: "not_found" });
  for (const id of [foreign, randomUUID(), "invalid"]) {
    await client(owner)
      .get(payload(id))
      .set(actorHeader, owner)
      .expect(404, { error: "not_found" });
  }

  const older = ordered[25];
  const selected = await client(owner)
    .get(path)
    .query({ event: older })
    .expect(200);
  expect(selected.body.events).toEqual(latest.body.events);
  expect(selected.body.detail.id).toBe(older);
  expect(selected.body.detail).not.toHaveProperty("data");
  await client(owner)
    .get(payload(older))
    .set(actorHeader, owner)
    .expect(200, { id: older, data: {} });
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
  expect(Object.keys(login.body)).toEqual(["user"]);
  expect(login.body.user).toEqual({ id });
  expect(cookies.some((cookie) => cookie.includes("HttpOnly"))).toBe(true);
  const replay = cookies.map((cookie) => cookie.split(";")[0]).join("; ");
  const session = await agent.get("/api/auth/get-session").expect(200);
  expect(Object.keys(session.body).sort()).toEqual(["session", "user"]);
  expect(session.body.user).toEqual({ id });
  expect(Object.keys(session.body.session).sort()).toEqual(["expiresAt", "id"]);
  await agent.get("/v1/organizations").expect(200);
  await agent
    .post("/api/auth/sign-out")
    .set("Origin", origin)
    .send({})
    .expect(200);
  await agent.get("/v1/organizations").expect(401);
  expect(
    (await agent.get("/api/auth/get-session").expect(200)).body,
  ).toBeNull();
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

it("keeps dashboard and payload reads cookie-free while allowing bounded interactive renewal", async () => {
  const { agent, id } = ownerAccount;
  const org = await newOrg(id);
  const event = await saveEvent(pool, org, "inspection", { order: 42 });
  const payload = `/v1/organizations/${org}/events/${event}/payload`;
  await pool.query(
    `UPDATE session SET "expiresAt" = now() + interval '1 hour' WHERE "userId" = $1`,
    [id],
  );
  const poll = await agent
    .get(`/v1/organizations/${org}/dashboard`)
    .expect(200);
  expect(poll.get("Set-Cookie")).toBeUndefined();
  // A delayed read must not replace a newer tab's cookie, even on refusal.
  for (const response of [
    await agent.get(payload).set(actorHeader, member).expect(412),
    await agent
      .get(payload)
      .set(actorHeader, id)
      .expect(200, {
        id: event,
        data: { order: 42 },
      }),
    await agent.get(`${payload}/`).set(actorHeader, id).expect(200),
    await agent
      .get(payload.replace(event, randomUUID()))
      .set(actorHeader, id)
      .expect(404),
  ]) {
    expect(response.get("Set-Cookie")).toBeUndefined();
  }
  // Renewal must still be due on the next interactive request.
  const renewed = await agent.get("/v1/organizations").expect(200);
  const cookies = renewed.get("Set-Cookie") ?? [];
  expect(
    cookies.some(
      (value) => value.includes("session_token=") && value.includes("HttpOnly"),
    ),
  ).toBe(true);
  const subsequent = await agent.get("/v1/organizations").expect(200);
  expect(subsequent.get("Set-Cookie")).toBeUndefined();
  await pool.query(
    `UPDATE session SET "createdAt"=now()-interval '167 hours' WHERE "userId"=$1`,
    [id],
  );
  await agent.get("/v1/organizations").expect(200);
  const { rows } = await pool.query(
    `SELECT "expiresAt"="createdAt"+interval '168 hours' AS capped FROM session WHERE "userId"=$1`,
    [id],
  );
  expect(rows[0].capped).toBe(true);
});

it("rejects a cookie for a session whose server-side expiry has passed", async () => {
  const { agent, id } = await register();
  await agent.get("/v1/organizations").expect(200);
  await pool.query(
    'UPDATE session SET "expiresAt" = now() - interval \'1 second\' WHERE "userId" = $1',
    [id],
  );
  const expired = await agent
    .get(`/v1/organizations/${randomUUID()}/events/${randomUUID()}/payload`)
    .set(actorHeader, id)
    .expect(401);
  expect(expired.get("Set-Cookie")).toBeUndefined();
  await agent.get("/v1/organizations").expect(401);
});

it("restricts organization visibility and membership administration", async () => {
  const org = await newOrg(owner);
  await client(owner)
    .post(`/v1/organizations/${org}/members`)
    .set(reviewed(await rosterVersion(org)))
    .set(header)
    .send({ userId: randomUUID() })
    .expect(404);
  await client(outsider)
    .post(`/v1/organizations/${org}/members`)
    .set(reviewed(randomUUID(), outsider))
    .set(header)
    .send({ userId: outsider })
    .expect(404);
  const invisible = await client(outsider).get("/v1/organizations").expect(200);
  expect(invisible.body).toEqual([]);
  await client(owner)
    .post(`/v1/organizations/${org}/members`)
    .set(reviewed(await rosterVersion(org)))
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

it("settles concurrent key requests once and never reissues a revoked token", async () => {
  const org = await newOrg(owner);
  const other = await newOrg(outsider);
  const requestId = randomUUID();
  const path = `/v1/organizations/${org}/key-requests/${requestId}`;
  const key = { name: "Reader", scope: "events:read" };
  const issue = () =>
    client(owner).put(path).set(header).set(actorHeader, owner);
  await client(owner).put(path).set(header).send(key).expect(412);
  await issue()
    .send({ ...key, name: " " })
    .expect(400);
  const responses = await Promise.all([issue().send(key), issue().send(key)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 201]);
  const { id } = responses.find((r) => r.status === 201)!.body;
  const receipt = { id, scope: key.scope };
  expect(responses.find((r) => r.status === 200)!.body).toEqual(receipt);
  await issue()
    .send({ ...key, name: "Changed" })
    .expect(409);
  await issue()
    .send({ ...key, scope: "events:publish" })
    .expect(409);
  await client(owner)
    .delete(`/v1/organizations/${org}/keys/${id}`)
    .set(header)
    .expect(204);
  await issue().send(key).expect(200, receipt);
  await client(owner)
    .post(`/v1/organizations/${org}/members`)
    .set(header)
    .set(reviewed(await rosterVersion(org)))
    .send({ userId: member })
    .expect(201);
  for (const actor of [member, outsider]) {
    await client(actor)
      .put(path)
      .set(header)
      .set(actorHeader, actor)
      .send(key)
      .expect(404);
  }
  const independent = await client(outsider)
    .put(`/v1/organizations/${other}/key-requests/${requestId}`)
    .set(header)
    .set(actorHeader, outsider)
    .send(key)
    .expect(201);
  expect(independent.body.id).not.toBe(id);
});

it("keeps key administration private to the target organization's owner", async () => {
  const org = await newOrg(owner);
  const other = await newOrg(outsider);
  const path = `/v1/organizations/${org}/keys`;
  await client(owner)
    .post(`/v1/organizations/${org}/members`)
    .set(reviewed(await rosterVersion(org)))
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
  await client(owner)
    .delete(`${path}/${read.body.id}`)
    .set(header)
    .set(actorHeader, outsider)
    .expect(412);
  const snapshot = await client(owner)
    .get(`/v1/organizations/${org}/dashboard`)
    .expect(200);
  expect(snapshot.body).toMatchObject({ viewerId: owner, viewerRole: "owner" });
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
    .set(reviewed(await rosterVersion(org)))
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
  const compact = `{"type":"invoice","data":{"amounts":[${Array(7500).fill("1e-6").join(",")}]}}`;
  expect(Buffer.byteLength(compact)).toBeLessThan(65536);
  await send()
    .set(publisher)
    .set("Idempotency-Key", "sample")
    .type("json")
    .send(compact)
    .expect(413, { error: "invalid_request" });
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

it("pages a delivery's attempts with their replays across new writes and rechecks read access", async () => {
  const org = await newOrg(owner);
  const root = `/v1/organizations/${org}`;
  for (let i = 0; i < 2; i++)
    await client(owner)
      .post(`${root}/endpoints`)
      .set(header)
      .send({ type: "invoice" })
      .expect(201);
  async function key(user: string, tenant: string, scope: string) {
    const { body } = await client(user)
      .post(`/v1/organizations/${tenant}/keys`)
      .set(header)
      .send({ name: "History test", scope })
      .expect(201);
    return { id: body.id, auth: { Authorization: "Bearer " + body.token } };
  }
  const reader = await key(owner, org, "events:read");
  const publisher = await key(owner, org, "events:publish");
  const foreign = await key(outsider, await newOrg(outsider), "events:read");
  async function publish() {
    const { body } = await request(app)
      .post("/v1/events")
      .set(publisher.auth)
      .set("Idempotency-Key", randomUUID())
      .send({ type: "invoice", data: {} })
      .expect(202);
    return `/v1/events/${body.id}/deliveries`;
  }
  const path = await publish();
  const get = (after: string) => request(app).get(path).query({ after });
  const initial = await request(app).get(path).set(reader.auth).expect(200);
  const [first, sibling] = initial.body.deliveries;
  async function append(from: number, to: number) {
    await pool.query(
      `INSERT INTO delivery_attempts(delivery_id,number,outcome,http_status,finished_at)
       SELECT $1,n,'failed',410,now() FROM generate_series($2::int,$3::int) n`,
      [first.id, from, to],
    );
    await pool.query(
      `INSERT INTO delivery_replays(delivery_id,after_attempt)
       SELECT $1,n FROM generate_series($2::int,$3::int) n`,
      [first.id, from, to],
    );
    await pool.query(
      "UPDATE deliveries SET attempt_count=$2,cycle_start=$2 WHERE id=$1",
      [first.id, to],
    );
  }
  await append(1, 75);
  const latest = await request(app).get(path).set(reader.auth).expect(200);
  expect(latest.body.deliveries[1]).toEqual(sibling);
  const newest = latest.body.deliveries[0];
  expect(newest.attempts).toHaveLength(25);
  expect(newest.nextCursor).toEqual(expect.any(String));
  await append(76, 78);
  const older = await get(newest.nextCursor).set(reader.auth).expect(200);
  expect(older.body.deliveries).toHaveLength(1);
  const middle = older.body.deliveries[0];
  const oldest = (await get(middle.nextCursor).set(reader.auth).expect(200))
    .body.deliveries[0];
  expect(oldest.nextCursor).toBeNull();
  for (const [i, page] of [oldest, middle, newest].entries()) {
    const numbers = Array.from({ length: 25 }, (_, n) => 25 * i + n + 1);
    expect(page.id).toBe(first.id);
    expect(page.attempts.map((a: { number: number }) => a.number)).toEqual(
      numbers,
    );
    expect(
      page.replays.map((r: { afterAttempt: number }) => r.afterAttempt),
    ).toEqual(numbers);
  }
  const cursor = newest.nextCursor;
  await get(cursor).set(publisher.auth).expect(403);
  await get(cursor).set(foreign.auth).expect(404);
  await request(app)
    .get(await publish())
    .query({ after: cursor })
    .set(reader.auth)
    .expect(404);
  for (const after of [
    "",
    "bad",
    `${first.id}:0`,
    `${first.id}:2147483648`,
    [cursor, cursor],
  ]) {
    await request(app).get(path).query({ after }).set(reader.auth).expect(400);
  }
  await client(owner)
    .delete(`${root}/keys/${reader.id}`)
    .set(header)
    .expect(204);
  await get(cursor).set(reader.auth).expect(401);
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

it("orders an in-flight publish and key revocation by which holds the credential first", async () => {
  const org = await newOrg(owner);
  const path = `/v1/organizations/${org}/keys`;
  const issue = async () =>
    (
      await client(owner)
        .post(path)
        .set(header)
        .send({ name: "Publisher", scope: "events:publish" })
        .expect(201)
    ).body;
  const send = (token: string, key: string) =>
    request(app)
      .post("/v1/events")
      .set("Authorization", "Bearer " + token)
      .set("Idempotency-Key", key)
      .send({ type: "order", data: {} })
      .then((r) => r.status);
  const holder = await pool.connect();
  const {
    rows: [{ pid }],
  } = await holder.query("SELECT pg_backend_pid() AS pid");
  const waiting = (depth: number) =>
    expect
      .poll(
        async () =>
          (
            await admin.query(
              `WITH RECURSIVE chain AS (SELECT $1::int AS pid, 0 AS depth UNION ALL
     SELECT a.pid,c.depth+1 FROM pg_stat_activity a JOIN chain c ON c.pid=ANY(pg_blocking_pids(a.pid))
     WHERE c.depth<2) SELECT max(depth) AS depth FROM chain`,
              [pid],
            )
          ).rows[0].depth,
        { timeout: 3000 },
      )
      .toBe(depth);
  try {
    const first = await issue();
    await holder.query("BEGIN");
    await holder.query("UPDATE api_keys SET revoked_at=now() WHERE id=$1", [
      first.id,
    ]);
    const refused = send(first.token, "refused");
    await waiting(1);
    await holder.query("COMMIT");
    expect(await refused).toBe(401);
    const second = await issue();
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE events IN SHARE MODE");
    const accepted = send(second.token, "accepted");
    await waiting(1);
    const revoked = client(owner)
      .delete(`${path}/${second.id}`)
      .set(header)
      .then((r) => r.status);
    await waiting(2);
    await holder.query("COMMIT");
    expect(await accepted).toBe(202);
    expect(await revoked).toBe(204);
    expect(await send(second.token, "later")).toBe(401);
    expect(
      (
        await pool.query(
          "SELECT idempotency_key FROM events WHERE organization_id=$1",
          [org],
        )
      ).rows,
    ).toEqual([{ idempotency_key: "accepted" }]);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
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

it("offboards only the selected membership and audits committed changes without revoking shared keys", async () => {
  const org = await newOrg(owner),
    other = await newOrg(member);
  const root = `/v1/organizations/${org}`,
    roster = root + "/members";
  let version = await rosterVersion(org);
  const add = () =>
    client(owner)
      .post(roster)
      .set(header)
      .set(reviewed(version))
      .send({ userId: member });
  const remove = (actor: string | null) =>
    client(actor)
      .delete(`${roster}/${member}`)
      .set(header)
      .set(reviewed(version, actor ?? owner));
  const event = await saveEvent(pool, org, "team.test", {});
  const { body: key } = await client(owner)
    .post(root + "/keys")
    .set(header)
    .send({ name: "Shared reader", scope: "events:read" })
    .expect(201);
  const sharedRead = () =>
    client(null)
      .get(`/v1/events/${event}`)
      .set("Authorization", "Bearer " + key.token);
  await add().expect(201);
  version = await rosterVersion(org);
  await add().expect(404);
  await client(null).get(roster).expect(401);
  await remove(null).expect(401);
  for (const actor of [member, outsider]) {
    await client(actor).get(roster).expect(404);
    await remove(actor).expect(404);
    await client(actor)
      .post(roster)
      .set(reviewed(version, actor))
      .set(header)
      .send({ userId: outsider })
      .expect(404);
  }
  const { body: page } = await client(owner)
    .get(roster)
    .expect("Cache-Control", "no-store")
    .expect(200);
  expect(page.nextAfter).toBeNull();
  expect(page.items).toHaveLength(2);
  expect(page.items).toEqual(
    expect.arrayContaining([
      { userId: owner, name: "Integration test", role: "owner" },
      { userId: member, name: "Integration test", role: "member" },
    ]),
  );
  await client(owner).delete(`${roster}/${member}`).expect(403);
  await client(member)
    .get(root + "/dashboard")
    .expect(200);
  const readPayload = () =>
    client(member)
      .get(`${root}/events/${event}/payload`)
      .set(actorHeader, member);
  await readPayload().expect(200, { id: event, data: {} });
  await remove(owner).expect(204);
  await readPayload().expect(404);
  await client(member)
    .get(root + "/dashboard")
    .expect(404);
  await client(member)
    .get(root + "/deliveries")
    .expect(404);
  await client(member).get(`/v1/organizations/${other}/dashboard`).expect(200);
  const { body: orgs } = await client(member)
    .get("/v1/organizations")
    .expect(200);
  expect(orgs.map((o: { id: string }) => o.id)).not.toContain(org);
  version = await rosterVersion(org);
  await remove(owner).expect(404);
  await sharedRead().expect(200);
  await client(owner).delete(`${root}/keys/${key.id}`).set(header).expect(204);
  await sharedRead().expect(401);
  const { rows } = await pool.query(
    `SELECT actor_id,target_id,action,role,recorded_at FROM membership_audit WHERE organization_id=$1 ORDER BY id`,
    [org],
  );
  expect(rows).toEqual([
    {
      actor_id: owner,
      target_id: owner,
      action: "added",
      role: "owner",
      recorded_at: expect.any(Date),
    },
    {
      actor_id: owner,
      target_id: member,
      action: "added",
      role: "member",
      recorded_at: expect.any(Date),
    },
    {
      actor_id: owner,
      target_id: member,
      action: "removed",
      role: "member",
      recorded_at: expect.any(Date),
    },
  ]);
});

it("rolls back membership and founder changes when audit storage rejects a write", async () => {
  const org = await newOrg(owner);
  expect(
    await changeMember(
      pool,
      org,
      owner,
      member,
      "added",
      await rosterVersion(org),
    ),
  ).toBe(201);
  const version = await rosterVersion(org);
  const name = randomUUID();
  // Inject a failure only in this suite's schema, after existing audit rows.
  await pool.query(
    "ALTER TABLE membership_audit ADD CONSTRAINT test_reject_audit CHECK (false) NOT VALID",
  );
  try {
    await expect(
      changeMember(pool, org, owner, member, "removed", version),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      changeMember(pool, org, owner, outsider, "added", version),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(createOrganization(pool, name, owner)).rejects.toMatchObject({
      code: "23514",
    });
  } finally {
    await pool.query(
      "ALTER TABLE membership_audit DROP CONSTRAINT test_reject_audit",
    );
  }
  expect(
    (await pool.query("SELECT id FROM organizations WHERE name=$1", [name]))
      .rowCount,
  ).toBe(0);
  const { body } = await client(owner)
    .get(`/v1/organizations/${org}/members`)
    .expect(200);
  expect(body.items.map((m: { userId: string }) => m.userId).sort()).toEqual(
    [owner, member].sort(),
  );
  expect(body.version).toBe(version);
  expect(
    (
      await pool.query(
        "SELECT id FROM membership_audit WHERE organization_id=$1",
        [org],
      )
    ).rowCount,
  ).toBe(2);
});

it("rejects delayed add and remove retries even after the roster looks the same again", async () => {
  const org = await newOrg(owner);
  const path = `/v1/organizations/${org}/members`;
  const add = (version: string) =>
    client(owner)
      .post(path)
      .set(header)
      .set(reviewed(version))
      .send({ userId: member });
  const remove = (version: string) =>
    client(owner)
      .delete(`${path}/${member}`)
      .set(header)
      .set(reviewed(version));
  await client(owner)
    .post(path)
    .set(header)
    .set(actorHeader, owner)
    .send({ userId: member })
    .expect(428);
  await client(owner)
    .delete(`${path}/${member}`)
    .set(header)
    .set(actorHeader, owner)
    .expect(428);
  await add("not-a-version").expect(400);
  const initial = await rosterVersion(org);
  await add(initial).expect(201); // Treat this response as lost.
  const granted = await rosterVersion(org);
  await remove(granted).expect(204);
  await add(initial).expect(412, { error: "roster_changed" });
  await client(member).get(`/v1/organizations/${org}/dashboard`).expect(404);
  await add(await rosterVersion(org)).expect(201); // A new, intentional grant.
  await remove(granted).expect(412, { error: "roster_changed" });
  await client(member).get(`/v1/organizations/${org}/dashboard`).expect(200);
  expect(
    (
      await pool.query(
        "SELECT id FROM membership_audit WHERE organization_id=$1",
        [org],
      )
    ).rowCount,
  ).toBe(4);
});

it("refuses another owner's roster decision without changing membership, version or audit", async () => {
  const org = await newOrg(owner);
  await pool.query("INSERT INTO memberships VALUES ($1,$2,'owner')", [
    org,
    outsider,
  ]);
  const path = `/v1/organizations/${org}/members`;
  const before = (await client(owner).get(path).expect(200)).body;
  const audit = async () =>
    (
      await pool.query(
        "SELECT * FROM membership_audit WHERE organization_id=$1 ORDER BY id",
        [org],
      )
    ).rows;
  const records = await audit();
  // Both sessions can administer this exact version. Without the actor check,
  // either decision is valid: member is absent and owner is not the last owner.
  for (const expected of [undefined, owner]) {
    const headers = {
      ...header,
      [versionHeader]: before.version,
      ...(expected && { [actorHeader]: expected }),
    };
    await client(outsider)
      .post(path)
      .set(headers)
      .send({ userId: member })
      .expect(412, { error: "session_account_mismatch" });
    await client(outsider)
      .delete(`${path}/${owner}`)
      .set(headers)
      .expect(412, { error: "session_account_mismatch" });
  }
  expect((await client(outsider).get(path).expect(200)).body).toEqual(before);
  expect(await audit()).toEqual(records);
  await client(outsider)
    .post(path)
    .set(header)
    .set(reviewed(before.version, outsider))
    .send({ userId: member })
    .expect(201);
  expect((await audit()).at(-1)).toMatchObject({
    actor_id: outsider,
    target_id: member,
    action: "added",
  });
});

it("orders in-flight key issuance and owner removal before the post-removal inventory", async () => {
  const org = await newOrg(owner);
  await pool.query("INSERT INTO memberships VALUES ($1,$2,'owner')", [
    org,
    outsider,
  ]);
  const root = `/v1/organizations/${org}`;
  const version = await rosterVersion(org);
  const issue = () =>
    client(outsider)
      .post(root + "/keys")
      .set(header)
      .send({ name: "Shared", scope: "events:read" });
  const remove = () =>
    client(owner)
      .delete(`${root}/members/${outsider}`)
      .set(header)
      .set(reviewed(version));
  const holder = await pool.connect();
  const {
    rows: [{ pid }],
  } = await holder.query("SELECT pg_backend_pid() AS pid");
  const waiting = () =>
    expect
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
      .toBe(1);
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE api_keys IN SHARE MODE");
    const issuing = issue().then((r) => r);
    await waiting();
    await remove().expect("Retry-After", "1").expect(429);
    await holder.query("COMMIT");
    const key = await issuing;
    expect(key.status).toBe(201);

    await holder.query("BEGIN");
    await holder.query("LOCK TABLE membership_audit IN SHARE MODE");
    const removing = remove().then((r) => r);
    await waiting();
    await issue().expect("Retry-After", "1").expect(429);
    await holder.query("COMMIT");
    expect((await removing).status).toBe(204);
    await issue().expect(404);
    const list = await client(owner)
      .get(root + "/keys")
      .expect(200);
    expect(list.body.map((k: { id: string }) => k.id)).toEqual([key.body.id]);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
});

it("bounds roster pages and checks ownership even for an exhausted cursor", async () => {
  const org = await newOrg(owner),
    roster = `/v1/organizations/${org}/members`;
  await pool.query(
    `WITH users AS (
      INSERT INTO "user"(id,name,email,"emailVerified")
      SELECT 'roster-'||i,'Roster','roster-'||i||'@example.test',false FROM generate_series(1,52) i RETURNING id
    ) INSERT INTO memberships SELECT $1,id,'member' FROM users`,
    [org],
  );
  const { body: first } = await client(owner).get(roster).expect(200);
  expect(first.items).toHaveLength(50);
  expect(first.nextAfter).toBe(first.items.at(-1).userId);
  const { body: second } = await client(owner)
    .get(roster)
    .query({ after: first.nextAfter })
    .expect(200);
  expect(second.items).toHaveLength(3);
  expect(second.nextAfter).toBeNull();
  expect(
    new Set([...first.items, ...second.items].map((m) => m.userId)).size,
  ).toBe(53);
  const end = { after: second.items.at(-1).userId };
  await client(owner)
    .get(roster)
    .query(end)
    .expect(200, { items: [], nextAfter: null, version: first.version });
  await client(outsider).get(roster).query(end).expect(404);
  await client(owner)
    .get(roster)
    .query({ after: "x".repeat(129) })
    .expect(400);
});

it("keeps a last owner when two owners concurrently remove their own memberships", async () => {
  const org = await newOrg(owner),
    roster = `/v1/organizations/${org}/members`;
  // No supported role-promotion API: seed the two-owner starting condition.
  await pool.query("INSERT INTO memberships VALUES ($1,$2,'owner')", [
    org,
    outsider,
  ]);
  let version = await rosterVersion(org);
  const leave = (actor: string) =>
    client(actor)
      .delete(`${roster}/${actor}`)
      .set(header)
      .set(reviewed(version, actor));
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM organizations WHERE id=$1 FOR NO KEY UPDATE",
      [org],
    );
    await leave(owner)
      .expect("Retry-After", "1")
      .expect(429, { error: "admission_busy" });
    await leave(member).expect(404);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  const actors = [owner, outsider];
  const responses = await Promise.all(actors.map(leave));
  for (const [i, r] of responses.entries()) {
    if (r.status === 429) responses[i] = await leave(actors[i]);
  }
  expect(responses.map((r) => r.status).sort()).toEqual([204, 412]);
  const remaining = actors[responses.findIndex((r) => r.status === 412)];
  version = await rosterVersion(org, remaining);
  await leave(remaining).expect(409, { error: "last_owner" });
  const removed = actors.find((a) => a !== remaining)!;
  await client(removed)
    .delete(`${roster}/${remaining}`)
    .set(reviewed(version, removed))
    .set(header)
    .expect(404);
  const { body: page } = await client(remaining).get(roster).expect(200);
  expect(page.items).toEqual([
    { userId: remaining, name: "Integration test", role: "owner" },
  ]);
  expect(
    (
      await pool.query(
        "SELECT actor_id,target_id,role FROM membership_audit WHERE organization_id=$1 AND action='removed'",
        [org],
      )
    ).rows,
  ).toEqual([{ actor_id: removed, target_id: removed, role: "owner" }]);
});
