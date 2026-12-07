import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { verifySignature } from "../../webhooks/signatures.ts";
import { migrate } from "../src/migrate.ts";

const schema = "signing_" + randomUUID().replaceAll("-", "");
const admin = new Pool();
const db = new Pool({ options: "-c search_path=" + schema });
const origin = "http://127.0.0.1:3000";
const header = { "X-EventRelay-Request": "1" };
const master = randomBytes(32).toString("hex");
let owner: ReturnType<typeof request.agent>,
  member: typeof owner,
  stranger: typeof owner;
let org: string;
let app: ReturnType<typeof createApp>;
beforeAll(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(db);
  vi.stubEnv("EVENTRELAY_ENDPOINT_MASTER_KEYS", "first:" + master);
  app = createApp(db, origin, randomBytes(32).toString("hex"), {
    allowSignup: true,
  });
  async function register() {
    const agent = request.agent(app);
    const { body } = await agent
      .post("/api/auth/sign-up/email")
      .set("Origin", origin)
      .send({
        name: "Fixture",
        email: randomUUID() + "@example.test",
        password: randomBytes(32).toString("hex"),
      })
      .expect(200);
    return { agent, id: body.user.id };
  }
  owner = (await register()).agent;
  const m = await register();
  member = m.agent;
  stranger = (await register()).agent;
  org = (
    await owner
      .post("/v1/organizations")
      .set(header)
      .send({ name: "Signing fixture" })
      .expect(201)
  ).body.id;
  await db.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'member')",
    [org, m.id],
  );
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db.end();
  try {
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
  }
});
async function endpoint() {
  const base = `/v1/organizations/${org}/endpoints`;
  const {
    body: { id },
  } = await owner
    .post(base)
    .set(header)
    .send({ type: randomUUID() })
    .expect(201);
  const path = `${base}/${id}/signing-key`;
  return {
    id,
    path,
    retire: () => owner.post(`${base}/${id}/retire`).set(header).send({}),
    command: (action: string, expectedRevision: number, agent = owner) =>
      agent.post(path).set(header).send({ action, expectedRevision }),
  };
}
function verifies(
  sample: { body: string; headers: Record<string, string> },
  secret: string,
) {
  return verifySignature(
    Buffer.from(secret, "hex"),
    (h) => sample.headers[h],
    Buffer.from(sample.body),
  );
}
it("isolates endpoint samples through one-time setup, uncertain replacement, revocation and retirement", async () => {
  const a = await endpoint(),
    b = await endpoint();
  await owner
    .get(a.path)
    .expect(200, { revision: 0, state: "none", changedAt: null });
  const issue = await a
    .command("issue", 0)
    .expect(201)
    .expect("cache-control", "no-store");
  const other = (await b.command("issue", 0).expect(201)).body;
  const current = await owner.get(a.path).expect(200);
  expect(Object.keys(current.body).sort()).toEqual([
    "changedAt",
    "revision",
    "state",
  ]);
  const initial = (await a.command("sample", 1).expect(200)).body;
  expect(verifies(initial, issue.body.secret)).toBe(true);
  expect(verifies(initial, other.secret)).toBe(false);
  const envelope = (
    await db.query(
      "SELECT sealed FROM endpoint_signing_keys WHERE endpoint_id=$1",
      [a.id],
    )
  ).rows[0].sealed;
  expect(envelope.length).toBe(60);
  expect(envelope.includes(Buffer.from(issue.body.secret, "hex"))).toBe(false);
  // A lost issue response cannot be repeated with the same revision; two
  // owners/tabs that both observed revision 1 cannot overwrite one another.
  await a.command("issue", 0).expect(409);
  const race = await Promise.all([
    a.command("issue", current.body.revision),
    a.command("issue", current.body.revision),
  ]);
  expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
  const sample = (await a.command("sample", 2).expect(200)).body;
  expect(
    verifies(sample, race.find((r) => r.status === 201)!.body.secret),
  ).toBe(true);
  expect(verifies(sample, issue.body.secret)).toBe(false);
  await a.command("revoke", 1).expect(409);
  await a.command("revoke", 2).expect(200, { revision: 3, state: "revoked" });
  await a.command("sample", 3).expect(409);
  expect(
    (
      await db.query(
        "SELECT sealed,master_id FROM endpoint_signing_keys WHERE endpoint_id=$1",
        [a.id],
      )
    ).rows,
  ).toEqual([{ sealed: null, master_id: null }]);
  expect(
    verifies((await b.command("sample", 1).expect(200)).body, other.secret),
  ).toBe(true);
  await a.command("issue", 3).expect(201);
  await a.retire().expect(200);
  await a.command("issue", 0).expect(404);
  expect(
    (
      await db.query(
        "SELECT 1 FROM endpoint_signing_keys WHERE endpoint_id=$1",
        [a.id],
      )
    ).rowCount,
  ).toBe(0);
});
it("requires the owner session and mutation header; rejects caller-supplied sample contents", async () => {
  const a = await endpoint();
  await request(app)
    .post(a.path)
    .set(header)
    .send({ action: "issue", expectedRevision: 0 })
    .expect(401);
  await owner
    .post(a.path)
    .send({ action: "issue", expectedRevision: 0 })
    .expect(403);
  for (const actor of [member, stranger]) {
    await actor.get(a.path).expect(404);
    for (const action of ["issue", "sample", "revoke"])
      await a.command(action, 0, actor).expect(404);
  }
  await owner
    .post(a.path)
    .set(header)
    .send({ action: "sample", expectedRevision: 0, body: "custom" })
    .expect(400);
  await owner
    .get(a.path)
    .expect(200, { revision: 0, state: "none", changedAt: null });
});
it("fails closed on a transplanted envelope while allowing replacement", async () => {
  const a = await endpoint(),
    b = await endpoint();
  await a.command("issue", 0).expect(201);
  await b.command("issue", 0).expect(201);
  await db.query(
    "UPDATE endpoint_signing_keys SET sealed=(SELECT sealed FROM endpoint_signing_keys WHERE endpoint_id=$1) WHERE endpoint_id=$2",
    [a.id, b.id],
  );
  await b
    .command("sample", 1)
    .expect(503, { error: "signing_key_unavailable" });
  await a.command("sample", 1).expect(200);
  await b.command("issue", 1).expect(201);
  await b.command("sample", 2).expect(200);
});
