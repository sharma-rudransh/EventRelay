import { randomUUID, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ClientRequest } from "node:http";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { localTLS } from "../../../tests/fixtures/https-receiver.ts";
import { migrate } from "../src/migrate.ts";
import { mockEndpoint, publishEvent } from "../src/ingestion.ts";

const schema = "proof_" + randomUUID().replaceAll("-", "");
const admin = new Pool(),
  db = new Pool({ options: "-c search_path=" + schema });
const origin = "http://127.0.0.1:3000";
const header = { "X-EventRelay-Request": "1" };
let app: ReturnType<typeof createApp>,
  fixture: Awaited<ReturnType<typeof localTLS>>;
let owner: ReturnType<typeof request.agent>,
  member: typeof owner,
  outsider: typeof owner;
let org: string,
  proof = "",
  reads = 0;
let entered: (() => void) | undefined, release: (() => void) | undefined;
const observations: {
  method: string;
  path: string;
  headers: string[];
  body: string;
}[] = [];
beforeAll(async () => {
  fixture = await localTLS(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    observations.push({
      method: req.method!,
      path: req.url!,
      headers: Object.keys(req.headers),
      body: Buffer.concat(chunks).toString(),
    });
    reads++;
    const reply = proof;
    if (req.url === "/held")
      await new Promise<void>((r) => {
        release = r;
        entered?.();
      });
    res.end(reply);
  });
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(db);
  vi.stubEnv("EVENTRELAY_RECEIVER_HOSTS", fixture.host);
  app = createApp(db, origin, randomBytes(32).toString("hex"), {
    allowSignup: true,
  });
  async function register() {
    const agent = request.agent(app);
    const r = await agent
      .post("/api/auth/sign-up/email")
      .set("Origin", origin)
      .send({
        name: "owner",
        email: randomUUID() + "@example.test",
        password: randomBytes(32).toString("hex"),
      })
      .expect(200);
    return { agent, id: r.body.user.id };
  }
  owner = (await register()).agent;
  const m = await register();
  member = m.agent;
  outsider = (await register()).agent;
  org = (
    await owner
      .post("/v1/organizations")
      .set(header)
      .send({ name: "Proof fixture" })
      .expect(201)
  ).body.id;
  await db.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'member')",
    [org, m.id],
  );
});
afterAll(async () => {
  release?.();
  vi.unstubAllEnvs();
  await fixture?.close();
  await db.end();
  try {
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
  }
});
async function endpoint(type: string, tenant = org, manager = owner) {
  const base = `/v1/organizations/${tenant}/endpoints`;
  const { body } = await manager
    .post(base)
    .set(header)
    .send({ type })
    .expect(201);
  const path = `${base}/${body.id}/verification`;
  return {
    path,
    id: body.id,
    issue: (p: string) =>
      manager
        .post(path)
        .set(header)
        .send({ url: `https://${fixture.host}/${p}` }),
    check: (id: string, actor = manager) =>
      actor.post(`${path}/${id}/check`).set(header).send({}),
  };
}
it("proves control of the exact candidate URL without changing where accepted events are delivered", async () => {
  const ep = await endpoint("order.created");
  await owner
    .post(ep.path)
    .set(header)
    .send({ url: "https://not-approved.example.test/hooks" })
    .expect(400);
  await outsider
    .post(ep.path)
    .set(header)
    .send({ url: "https://not-approved.example.test/hooks" })
    .expect(404);
  const { body: c } = await ep.issue("orders").expect(201);
  await ep.issue("orders").expect(429);
  await member.get(ep.path).expect(404);
  await ep.check(c.id, member).expect(404);
  await ep.check(c.id, outsider).expect(404);
  await request(app)
    .post(`${ep.path}/${c.id}/check`)
    .set(header)
    .send({})
    .expect(401);
  await owner.post(`${ep.path}/${c.id}/check`).send({}).expect(403);
  expect(reads).toBe(0);
  const event = await publishEvent(db, org, "test", "order.created", {
    sensitive: "fixture",
  });
  proof = c.proof + "\n";
  await ep.check(c.id).expect(200, { id: c.id, state: "verified" });
  expect(observations[0]).toMatchObject({
    method: "GET",
    path: "/orders",
    body: "",
  });
  expect(observations[0].headers).not.toEqual(
    expect.arrayContaining(["authorization"]),
  );
  expect(observations[0].headers).not.toContain("cookie");
  const { body: status } = await owner.get(ep.path).expect(200);
  expect(status.candidate.state).toBe("verified");
  expect(JSON.stringify(status)).not.toContain(c.proof);
  expect(
    (
      await db.query(
        "SELECT encode(proof_digest,'hex') AS digest FROM receiver_proofs WHERE endpoint_id=$1",
        [ep.id],
      )
    ).rows[0].digest,
  ).toMatch(/^[a-f0-9]{64}$/);
  await ep.check(c.id).expect(409);
  const second = await publishEvent(db, org, "after", "order.created", {});
  const rows = await db.query(
    `SELECT r.url FROM deliveries d JOIN destination_revisions r ON
    (d.organization_id,d.endpoint_id,d.destination_revision)=(r.organization_id,r.endpoint_id,r.revision) WHERE d.event_id=ANY($1::uuid[])`,
    [[event.id, second.id]],
  );
  expect(rows.rows).toEqual([{ url: mockEndpoint }, { url: mockEndpoint }]);
  expect(reads).toBe(1);
});
it("discard a matching response if the endpoint retires while TLS is in flight", async () => {
  const ep = await endpoint("retirement");
  const { body: c } = await ep.issue("held").expect(201);
  proof = c.proof;
  const arrived = new Promise<void>((r) => {
    entered = r;
  });
  const checking = ep.check(c.id).then((r) => r.status);
  try {
    await arrived;
    await owner
      .post(`/v1/organizations/${org}/endpoints/${ep.id}/retire`)
      .set(header)
      .send({})
      .expect(200);
  } finally {
    release?.();
  }
  expect(await checking).toBe(404);
  expect(
    (
      await db.query(
        "SELECT verified_at FROM receiver_proofs WHERE endpoint_id=$1",
        [ep.id],
      )
    ).rows[0].verified_at,
  ).toBeNull();
  await ep.issue("after").expect(404);
});
it("rejects a generic 200, expired challenges, and a successful response racing a replacement", async () => {
  const ep = await endpoint("race");
  async function age() {
    await db.query(
      "UPDATE receiver_proofs SET issued_at=now()-interval '2 minutes' WHERE endpoint_id=$1",
      [ep.id],
    );
  }
  const { body: first } = await ep.issue("generic").expect(201);
  proof = "ok";
  await ep.check(first.id).expect(422);
  await ep.check(first.id).expect(409);
  await age();
  const { body: expired } = await ep.issue("expired").expect(201);
  await db.query(
    "UPDATE receiver_proofs SET expires_at=now() WHERE endpoint_id=$1",
    [ep.id],
  );
  const prev = reads;
  await ep.check(expired.id).expect(409);
  expect(reads).toBe(prev);
  await age();
  const { body: held } = await ep.issue("held").expect(201);
  proof = held.proof;
  const arrived = new Promise<void>((r) => {
    entered = r;
  });
  const checking = ep.check(held.id).then((r) => r.status);
  try {
    await arrived;
    await ep.check(held.id).expect(409);
    await age();
    const { body: replacement } = await ep.issue("replacement").expect(201);
    expect(replacement.id).not.toBe(held.id);
  } finally {
    release?.();
  }
  expect(await checking).toBe(409);
  expect((await owner.get(ep.path).expect(200)).body.candidate.state).toBe(
    "pending",
  );
});

it("admits only eligible checks into four shared slots and keeps a refused tenant's challenge usable", async () => {
  const other = (
    await outsider
      .post("/v1/organizations")
      .set(header)
      .send({ name: "Other receiver owner" })
      .expect(201)
  ).body.id;
  const fifth = await endpoint("other.check", other, outsider);
  const { body: retry } = await fifth.issue("fifth").expect(201);
  const closing = await endpoint("slots.close");
  const { body: interrupted } = await closing.issue("closed").expect(201);
  const held = [];
  for (let n = 0; n < 4; n++) {
    const ep = await endpoint(`slots.${n}`);
    const { body: c } = await ep.issue("held").expect(201);
    held.push({ ep, c });
  }
  const releases: (() => void)[] = [],
    checks: Promise<number>[] = [];
  try {
    for (const { ep, c } of held) {
      proof = c.proof;
      const arrived = new Promise<void>((r) => {
        entered = r;
      });
      const checking = ep.check(c.id).then((r) => r.status);
      checks.push(checking);
      await Promise.race([
        arrived,
        checking.then((status) => {
          throw Error(`Probe ended before reaching receiver (${status})`);
        }),
      ]);
      releases.push(release!);
    }
    const before = reads;
    await fifth.check(retry.id, owner).expect(404);
    await fifth
      .check(randomUUID())
      .expect(409, { error: "challenge_unavailable" });
    await fifth
      .check(retry.id)
      .expect("Retry-After", "4")
      .expect(429, { error: "verification_busy" });
    expect(reads).toBe(before);
    expect(
      (await outsider.get(fifth.path).expect(200)).body.candidate.state,
    ).toBe("pending");
    // Leave exactly one slot free. Model a transport that reports only close:
    // the API must finish that check and let the other tenant retry immediately.
    releases[0]();
    expect(await checks[0]).toBe(200);
    fixture.dial.mockImplementationOnce(() => {
      const req = new EventEmitter();
      return Object.assign(req, {
        end: () => req.emit("close"),
      }) as unknown as ClientRequest;
    });
    await closing
      .check(interrupted.id)
      .expect(422, { error: "receiver_proof_failed" });
    proof = retry.proof;
    await fifth.check(retry.id).expect(200);
  } finally {
    for (const unblock of releases) unblock();
    await Promise.all(checks);
  }
  expect(await Promise.all(checks)).toEqual([200, 200, 200, 200]);
}, 12000);

it("reads status through tenant contention and distinguishes refusal before and after the probe", async () => {
  const ep = await endpoint("contention");
  expect((await owner.get(ep.path).expect(200)).body).toEqual({
    candidate: null,
    activeDestination: { revision: 1, url: null, challengeId: null },
  });
  const { body: c } = await ep.issue("held").expect(201);
  const holder = await db.connect();
  async function lock() {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM organizations WHERE id=$1 FOR NO KEY UPDATE",
      [org],
    );
  }
  let checking: Promise<request.Response> | undefined;
  try {
    await lock();
    await ep.check(c.id).expect(429, { error: "admission_busy" });
    expect((await owner.get(ep.path).expect(200)).body.candidate.state).toBe(
      "pending",
    );
    await member.get(ep.path).expect(404);
    await holder.query("COMMIT");
    proof = c.proof;
    const arrived = new Promise<void>((r) => {
      entered = r;
    });
    checking = ep.check(c.id).then((r) => r);
    await Promise.race([
      arrived,
      checking.then((r) => {
        throw Error(`Unexpected check response ${r.status}`);
      }),
    ]);
    await lock();
    release?.();
    const response = await checking;
    expect(response.status).toBe(409);
    expect(response.body.error).toBe("challenge_spent");
    expect(response.headers["retry-after"]).toBeUndefined();
    expect((await owner.get(ep.path).expect(200)).body.candidate.state).toBe(
      "attempted",
    );
  } finally {
    release?.();
    await holder.query("ROLLBACK");
    holder.release();
    await checking;
  }
  await ep.check(c.id).expect(409, { error: "challenge_unavailable" });
});
