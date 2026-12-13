import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import request from "supertest";
import { it, expect, vi } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { migrate } from "../src/migrate.ts";

it("serializes final inventory slots, preserves recovery and pages tenant inventories", async () => {
  const schema = "inventory_" + randomUUID().replaceAll("-", "");
  const admin = new Pool(),
    db = new Pool({ options: "-c search_path=" + schema });
  try {
    await admin.query("CREATE SCHEMA " + schema);
    await migrate(db);
    vi.stubEnv("EVENTRELAY_MAX_ORGS", "2");
    vi.stubEnv("EVENTRELAY_MAX_OWNED_ORGS", "1");
    vi.stubEnv("EVENTRELAY_MAX_ACTIVE_KEYS", "1");
    vi.stubEnv("EVENTRELAY_KEYS_PER_MINUTE", "1");
    const origin = "http://127.0.0.1:3000",
      root = "/v1/organizations";
    const app = createApp(db, origin, randomBytes(32).toString("hex"), {
      allowSignup: true,
    });
    async function register() {
      const agent = request.agent(app);
      const { body } = await agent
        .post("/api/auth/sign-up/email")
        .set("Origin", origin)
        .send({
          name: "User",
          password: randomUUID(),
          email: randomUUID() + "@example.test",
        })
        .expect(200);
      const headers = {
        "X-EventRelay-Request": "1",
        "X-EventRelay-Expected-User": body.user.id,
      };
      return {
        id: body.user.id,
        agent,
        headers,
        create: () => agent.post(root).set(headers).send({ name: "Workspace" }),
      };
    }
    const a = await register(),
      b = await register(),
      c = await register();
    const requestId = randomUUID();
    await a.agent
      .post(root)
      .set("X-EventRelay-Request", "1")
      .set("Idempotency-Key", requestId)
      .send({ name: "Workspace" })
      .expect(412);
    const create = (name = "Workspace") =>
      a.agent
        .post(root)
        .set(a.headers)
        .set("Idempotency-Key", requestId)
        .send({ name });
    const race = await Promise.all([create(), create()]);
    expect(race.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(race[0].body.id).toBe(race[1].body.id);
    await create("Other").expect(409, { error: "idempotency_conflict" });
    await a.create().expect(409, { error: "organization_limit" });
    expect(
      (await Promise.all([b.create(), c.create()])).map((r) => r.status).sort(),
    ).toEqual([201, 409]);
    const org = race.find((r) => r.status === 201)!.body.id;
    const path = `${root}/${org}`;
    const add = (id: string, setup?: "https") =>
      a.agent
        .post(path + "/endpoints")
        .set(a.headers)
        .set("Idempotency-Key", id)
        .send({ type: "order", setup });
    const attempts = await Promise.all([add(requestId), add(requestId)]);
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(attempts[0].body).toEqual(attempts[1].body);
    await b.agent
      .post(path + "/endpoints")
      .set(a.headers)
      .set("Idempotency-Key", requestId)
      .send({ type: "order" })
      .expect(412);
    await b.agent
      .post(path + "/endpoints")
      .set(b.headers)
      .set("Idempotency-Key", requestId)
      .send({ type: "order" })
      .expect(404);
    await add(requestId, "https").expect(409, {
      error: "idempotency_conflict",
    });
    await add(randomUUID()).expect(201);
    await db.query(
      "SELECT create_receiver($1,'http://127.0.0.1:4000/webhooks','other') FROM generate_series(1,14)",
      [org],
    );
    await add(randomUUID()).expect(409);
    await add(requestId).expect(200, attempts[0].body);
    const event = await a.agent
      .post(path + "/events")
      .set(a.headers)
      .set("Idempotency-Key", randomUUID())
      .send({ type: "order", data: {} })
      .expect(202);
    expect(
      (
        await db.query("SELECT id FROM deliveries WHERE event_id=$1", [
          event.body.id,
        ])
      ).rowCount,
    ).toBe(2);
    const issue = (id: string) =>
      a.agent
        .put(`${path}/key-requests/${id}`)
        .set(a.headers)
        .send({ name: "Key", scope: "events:read" });
    const ids = [randomUUID(), randomUUID()];
    const keys = await Promise.all(ids.map(issue));
    expect(keys.map((r) => r.status).sort()).toEqual([201, 409]);
    const i = keys.findIndex((r) => r.status === 201);
    const id = keys[i].body.id;
    await issue(ids[i]).expect(200, { id, scope: "events:read" });
    await a.agent.delete(`${path}/keys/${id}`).set(a.headers).expect(204);
    await issue(randomUUID()).expect(429).expect("Retry-After", "60");
    await issue(ids[i]).expect(200, { id, scope: "events:read" });
    await db.query(
      `WITH orgs AS (INSERT INTO organizations(name) SELECT 'Seed' FROM generate_series(1,51) RETURNING id)
      INSERT INTO memberships(organization_id,user_id,role) SELECT id,$1,'member' FROM orgs`,
      [a.id],
    );
    await db.query(
      `INSERT INTO api_keys(organization_id,name,scope,token_hash,revoked_at)
      SELECT $1,'Seed','events:read',sha256(i::text::bytea),now() FROM generate_series(1,51) i`,
      [org],
    );
    for (const url of [root, path + "/keys"]) {
      const page = await a.agent.get(url).expect(200);
      const end = await a.agent
        .get(url)
        .query({ after: page.headers["x-eventrelay-next"] })
        .expect(200);
      expect(page.body).toHaveLength(50);
      expect(end.body).toHaveLength(2);
      expect(end.headers["x-eventrelay-next"]).toBeUndefined();
      expect(
        new Set([...page.body, ...end.body].map((row) => row.id)).size,
      ).toBe(52);
      await a.agent.get(url + "?after=no").expect(400);
    }
    await b.agent.get(path + "/keys?after=" + id).expect(404);
  } finally {
    vi.unstubAllEnvs();
    await db.end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  }
}, 30000);
