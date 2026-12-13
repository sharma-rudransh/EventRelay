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
    rotation: (
      action: string,
      expectedRevision: number,
      rotationId: string,
      agent = owner,
    ) =>
      agent
        .post(path)
        .set(header)
        .send({ action, expectedRevision, rotationId }),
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
  await owner.get(a.path).expect(200, {
    revision: 0,
    state: "none",
    changedAt: null,
    rotation: null,
  });
  const issue = await a
    .command("issue", 0)
    .expect(201)
    .expect("cache-control", "no-store");
  const other = (await b.command("issue", 0).expect(201)).body;
  const current = await owner.get(a.path).expect(200);
  expect(Object.keys(current.body).sort()).toEqual([
    "changedAt",
    "revision",
    "rotation",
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
  await owner.get(a.path).expect(200, {
    revision: 0,
    state: "none",
    changedAt: null,
    rotation: null,
  });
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

it("prepares and samples a replacement without interrupting the current key, then promotes exactly once", async () => {
  const a = await endpoint(),
    b = await endpoint();
  const old = (await a.command("issue", 0).expect(201)).body.secret;
  const neighbor = (await b.command("issue", 0).expect(201)).body.secret;
  const prep = (await a.command("prepare", 1).expect(201)).body;
  const id = prep.rotationId;
  await a.command("prepare", 1).expect(409, { error: "rotation_pending" });
  const metadata = (await owner.get(a.path).expect(200)).body;
  expect(metadata).toMatchObject({
    revision: 1,
    rotation: { id, state: "prepared" },
  });
  expect(JSON.stringify(metadata)).not.toContain(prep.secret);
  const current = (await a.command("sample", 1).expect(200)).body;
  const candidate = (await a.rotation("sample-prepared", 1, id).expect(200))
    .body;
  expect(verifies(current, old)).toBe(true);
  for (const sample of [current, candidate])
    expect(JSON.parse(sample.body).control).toBe("signing-sample");
  expect(verifies(candidate, prep.secret)).toBe(true);
  expect(verifies(current, prep.secret)).toBe(false);
  expect(verifies(candidate, old)).toBe(false);
  await b.rotation("promote", 1, id).expect(409);
  for (const who of [member, stranger]) {
    await a.command("prepare", 1, who).expect(404);
    for (const action of ["sample-prepared", "promote", "cancel"])
      await a.rotation(action, 1, id, who).expect(404);
  }
  await a.command("promote", 1).expect(400);
  await Promise.all([
    a.rotation("promote", 1, id),
    a.rotation("promote", 1, id),
  ]).then(async (results) => {
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const other = results.find((r) => r.status !== 200)!;
    expect([409, 429]).toContain(other.status);
    if (other.status === 429) await a.rotation("promote", 1, id).expect(409);
  });
  expect((await owner.get(a.path)).body).toMatchObject({
    revision: 2,
    rotation: null,
  });
  const after = (await a.command("sample", 2).expect(200)).body;
  expect(verifies(after, prep.secret)).toBe(true);
  expect(verifies(after, old)).toBe(false);
  expect(verifies(after, neighbor)).toBe(false);
  expect(
    verifies((await b.command("sample", 1).expect(200)).body, neighbor),
  ).toBe(true);
});

it("expires or cancels only the identified candidate and recovers from a lost preparation response", async () => {
  const a = await endpoint();
  const old = (await a.command("issue", 0).expect(201)).body.secret;
  await a.command("prepare", 1).expect(201); // response lost
  const lost = (await owner.get(a.path)).body.rotation.id;
  await a.rotation("cancel", 1, lost).expect(200);
  const next = (await a.command("prepare", 1).expect(201)).body;
  await a.rotation("cancel", 1, lost).expect(409);
  await a.rotation("promote", 1, lost).expect(409);
  await db.query(
    "UPDATE endpoint_key_rotations SET expires_at=clock_timestamp() WHERE endpoint_id=$1",
    [a.id],
  );
  expect((await owner.get(a.path)).body.rotation.state).toBe("expired");
  for (const action of ["promote", "sample-prepared"])
    await a.rotation(action, 1, next.rotationId).expect(409);
  expect(verifies((await a.command("sample", 1).expect(200)).body, old)).toBe(
    true,
  );
  const fresh = (await a.command("prepare", 1).expect(201)).body;
  await a.rotation("promote", 1, next.rotationId).expect(409);
  await a.command("revoke", 1).expect(200);
  await a.rotation("promote", 1, fresh.rotationId).expect(409);
  expect((await owner.get(a.path)).body).toMatchObject({
    state: "revoked",
    rotation: null,
  });
  await a.command("issue", 2).expect(201);
  await a.command("prepare", 3).expect(201);
  await a.retire().expect(200);
  expect(
    (
      await db.query(
        "SELECT 1 FROM endpoint_key_rotations WHERE endpoint_id=$1",
        [a.id],
      )
    ).rowCount,
  ).toBe(0);
});

it("rejects an envelope copied from a canceled rotation at the same revision without disturbing the current key", async () => {
  const a = await endpoint();
  const current = (await a.command("issue", 0).expect(201)).body.secret;
  const first = (await a.command("prepare", 1).expect(201)).body;
  const copy = (
    await db.query(
      "SELECT sealed FROM endpoint_key_rotations WHERE endpoint_id=$1",
      [a.id],
    )
  ).rows[0].sealed;
  await a.rotation("cancel", 1, first.rotationId).expect(200);
  const replacement = (await a.command("prepare", 1).expect(201)).body;
  await db.query(
    "UPDATE endpoint_key_rotations SET sealed=$2 WHERE endpoint_id=$1",
    [a.id, copy],
  );
  for (const action of ["sample-prepared", "promote"])
    await a
      .rotation(action, 1, replacement.rotationId)
      .expect(503, { error: "signing_key_unavailable" });
  expect(
    verifies((await a.command("sample", 1).expect(200)).body, current),
  ).toBe(true);
  await a.command("issue", 1).expect(201);
  expect((await owner.get(a.path)).body.rotation).toBeNull();
  await a.rotation("promote", 1, replacement.rotationId).expect(409);
});
