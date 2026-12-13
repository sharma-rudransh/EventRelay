import { randomBytes, randomUUID } from "node:crypto";
import type { RequestListener } from "node:http";
import { Pool } from "pg";
import request from "supertest";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { verifiedWorker } from "../../../apps/worker/src/worker.ts";
import { localTLS } from "../../../tests/fixtures/https-receiver.ts";
import { verifySignature } from "../../webhooks/signatures.ts";
import { masterKeys } from "../../webhooks/endpoint-keys.ts";
import { migrate } from "../src/migrate.ts";
import { deliveryHistory, publishEvent } from "../src/ingestion.ts";

const schema = "delivery_" + randomUUID().replaceAll("-", "");
const admin = new Pool(),
  db = new Pool({ options: "-c search_path=" + schema });
const header = { "X-EventRelay-Request": "1" },
  origin = "http://127.0.0.1:3000";
const proofs = new Map<string, string>(),
  trusted = new Map<string, string>();
const seen: {
  url: string;
  type: string;
  valid: boolean;
  control?: string;
  id: string;
  event: string;
}[] = [];
let reply: (url: string, type: string) => Promise<number> = async () => 204;
function site(host: string): RequestListener {
  return async (req, res) => {
    const url = `https://${host}${req.url}`;
    if (req.method === "GET") {
      res.end(proofs.get(url) ?? "");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks),
      { type, control } = JSON.parse(bytes.toString());
    const valid = verifySignature(
      Buffer.from(trusted.get(url) ?? "", "hex"),
      (n) => req.headers[n] as string | undefined,
      bytes,
    );
    seen.push({
      url,
      type,
      valid,
      ...(control !== undefined && { control }),
      id: String(req.headers["x-eventrelay-delivery-id"]),
      event: String(req.headers["x-eventrelay-event-id"]),
    });
    res.writeHead(valid ? await reply(url, type) : 401).end();
  };
}
let fixture: Awaited<ReturnType<typeof localTLS>>,
  app: ReturnType<typeof createApp>;
let poll: ReturnType<typeof verifiedWorker>;
type Tenant = { agent: ReturnType<typeof request.agent>; org: string };
let a: Tenant, b: Tenant, verificationOnly: Tenant;
beforeAll(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(db);
  fixture = await localTLS(
    site("receiver.example.test"),
    site("other.example.test"),
  );
  vi.stubEnv(
    "EVENTRELAY_RECEIVER_HOSTS",
    [fixture.host, fixture.secondHost].join(","),
  );
  vi.stubEnv(
    "EVENTRELAY_ENDPOINT_MASTER_KEYS",
    "test:" + randomBytes(32).toString("hex"),
  );
  vi.stubEnv("EVENTRELAY_DELIVERY_HOSTS", "");
  const oldConfig = createApp(db, origin, randomBytes(32).toString("hex"), {
    allowSignup: true,
  });
  vi.stubEnv(
    "EVENTRELAY_DELIVERY_HOSTS",
    [fixture.host, fixture.secondHost].join(","),
  );
  app = createApp(db, origin, randomBytes(32).toString("hex"), {
    allowSignup: true,
  });
  poll = verifiedWorker(db, undefined, null); // Demo signing unavailable throughout.
  async function tenant(instance = app) {
    const agent = request.agent(instance);
    await agent
      .post("/api/auth/sign-up/email")
      .set("Origin", origin)
      .send({
        name: "Fixture",
        email: randomUUID() + "@example.test",
        password: randomBytes(32).toString("hex"),
      })
      .expect(200);
    return {
      agent,
      org: (
        await agent
          .post("/v1/organizations")
          .set(header)
          .send({ name: "Fixture" })
          .expect(201)
      ).body.id,
    };
  }
  a = await tenant();
  b = await tenant();
  verificationOnly = await tenant(oldConfig);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fixture?.close();
  await db.end();
  try {
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
  }
});
async function endpoint(tenant: Tenant, type: string, setup?: "https") {
  const base = `/v1/organizations/${tenant.org}/endpoints`;
  const post = (p: string, body: object = {}) =>
    tenant.agent.post(p).set(header).send(body);
  const id = (await post(base, { type, setup }).expect(201)).body.id;
  const path = `${base}/${id}`;
  const command = (
    action: string,
    expectedRevision: number,
    rotationId?: string,
  ) => post(path + "/signing-key", { action, expectedRevision, rotationId });
  const secret = (await command("issue", 0).expect(201)).body.secret;
  const challenge = async (url: string) => {
    const r = (await post(path + "/verification", { url }).expect(201)).body;
    proofs.set(url, r.proof);
    return r.id as string;
  };
  const check = (c: string) =>
    post(`${path}/verification/${c}/check`).expect(200);
  const activation = (c: string) => `${path}/verification/${c}/activate`;
  const activate = (c: string, destinationRevision = 1, signingRevision = 1) =>
    post(activation(c), { destinationRevision, signingRevision });
  const publish = async () =>
    (
      await publishEvent(db, tenant.org, randomUUID(), type, {
        value: "tenant event",
      })
    ).id!;
  const history = async (event: string) =>
    (await deliveryHistory(db, tenant.org, event))!.deliveries[0] as {
      id: string;
      state: string;
      attempts: { signingRevision?: number; httpStatus: number | null }[];
    };
  return {
    id,
    path,
    post,
    command,
    secret,
    challenge,
    check,
    activate,
    activation,
    publish,
    history,
  };
}
it("reports expired proof without losing verification history or deactivating the current receiver", async () => {
  const ep = await endpoint(b, "expired.status");
  const url = `https://${fixture.host}/original`;
  trusted.set(url, ep.secret);
  const active = await ep.challenge(url);
  await ep.check(active);
  await ep.activate(active).expect(200);
  await db.query(
    "UPDATE receiver_proofs SET issued_at=issued_at-interval '2 minutes',last_activation_test_at=NULL WHERE endpoint_id=$1",
    [ep.id],
  );
  const next = await ep.challenge(`https://${fixture.host}/next`);
  await ep.check(next);
  await db.query(
    "UPDATE receiver_proofs SET expires_at=clock_timestamp() WHERE endpoint_id=$1",
    [ep.id],
  );
  const status = await b.agent.get(ep.path + "/verification").expect(200);
  expect(status.body).toMatchObject({
    activeDestination: { url, revision: 2 },
    candidate: { id: next, state: "expired", verifiedAt: expect.any(String) },
  });
  await ep.activate(next, 2).expect(409);
});
it("keeps HTTPS setup paused through failed and successful activation until reviewed resume", async () => {
  const ep = await endpoint(a, "setup.paused", "https");
  const empty = async () =>
    expect(
      (await deliveryHistory(db, a.org, await ep.publish()))?.deliveries,
    ).toEqual([]);
  const resume = (expectedCurrentRevision: number) =>
    a.agent
      .patch(ep.path)
      .set(header)
      .send({ enabled: true, expectedCurrentRevision });
  await empty();
  await resume(1).expect(409, { error: "activation_required" });
  const url = `https://${fixture.host}/paused`;
  const proof = await ep.challenge(url);
  await ep.check(proof);
  await ep.activate(proof).expect(422);
  await empty();
  trusted.set(url, ep.secret);
  await db.query(
    "UPDATE receiver_proofs SET last_activation_test_at=NULL WHERE endpoint_id=$1",
    [ep.id],
  );
  await ep.activate(proof).expect(200);
  await empty();
  await resume(1).expect(412);
  await resume(2).expect(204);
  const event = await ep.publish();
  expect((await deliveryHistory(db, a.org, event))?.deliveries).toHaveLength(1);
  await poll();
  expect(seen.at(-1)).toMatchObject({ event, url, valid: true });
});
it("rejects stale routing edits across a same-host cutover, even when the owner stays signed in", async () => {
  const ep = await endpoint(a, "edit.review");
  const root = `/v1/organizations/${a.org}`;
  const patch = (enabled: boolean, expectedCurrentRevision?: number) =>
    a.agent
      .patch(ep.path)
      .set(header)
      .send({ enabled, expectedCurrentRevision });
  const subscribe = (expectedCurrentRevision?: number) =>
    ep.post(ep.path + "/subscriptions", {
      type: "edit.extra",
      expectedCurrentRevision,
    });
  for (const revision of [1, 2]) {
    const url = `https://${fixture.host}/edit${revision}`;
    trusted.set(url, ep.secret);
    const proof = await ep.challenge(url);
    await ep.check(proof);
    await ep.activate(proof, revision).expect(200);
    if (revision === 1) {
      await patch(false).expect(204);
      await db.query(
        "UPDATE receiver_proofs SET issued_at=issued_at-interval '2 minutes',last_activation_test_at=NULL WHERE endpoint_id=$1",
        [ep.id],
      );
    }
  }
  for (const expected of [undefined, 2]) {
    await patch(true, expected).expect(412);
    await subscribe(expected).expect(412);
  }
  const state = await a.agent.get(root + "/dashboard").expect(200);
  expect(state.body.endpoints).toContainEqual(
    expect.objectContaining({
      id: ep.id,
      enabled: false,
      types: ["edit.review"],
      revision: 3,
      recipient: fixture.host,
    }),
  );
  // Use a different signed-in account, with member access only for this check.
  const {
    rows: [member],
  } = await db.query(
    `INSERT INTO memberships(organization_id,user_id,role)
     SELECT $1,user_id,'member' FROM memberships WHERE organization_id=$2 AND role='owner'
     RETURNING user_id`,
    [a.org, b.org],
  );
  try {
    const view = await b.agent.get(root + "/dashboard").expect(200);
    const route = view.body.endpoints.find(
      (row: { id: string }) => row.id === ep.id,
    );
    expect(route).toMatchObject({ verifiedDestination: true });
    expect(route).not.toHaveProperty("recipient");
    expect(route).not.toHaveProperty("revision");
    await b.agent
      .patch(ep.path)
      .set(header)
      .send({ enabled: true, expectedCurrentRevision: 3 })
      .expect(404);
  } finally {
    await db.query(
      "DELETE FROM memberships WHERE organization_id=$1 AND user_id=$2",
      [a.org, member.user_id],
    );
  }
  await patch(true, 3).expect(204);
  await subscribe(3).expect(201);
  await patch(false, 2).expect(204);
});
it("does not upgrade verification-only host permission into permission to send signed POSTs", async () => {
  const ep = await endpoint(verificationOnly, "proof.only");
  const url = `https://${fixture.host}/verification-only`;
  const c = await ep.challenge(url);
  await ep.check(c);
  const count = fixture.dial.mock.calls.length;
  await ep.activate(c).expect(409, { error: "receiver_delivery_disabled" });
  expect(fixture.dial.mock.calls.length).toBe(count);
});
it("gates cutover on owner, fresh proof and a signed test; rechecks the key after network I/O", async () => {
  const ep = await endpoint(a, "eventrelay.activation.test");
  const url = `https://${fixture.host}/setup`;
  const c = await ep.challenge(url),
    before = seen.length;
  await ep.activate(c).expect(409);
  await ep.check(c);
  await b.agent
    .post(ep.activation(c))
    .set(header)
    .send({ destinationRevision: 1, signingRevision: 1 })
    .expect(404);
  await a.agent
    .post(ep.activation(c))
    .send({ destinationRevision: 1, signingRevision: 1 })
    .expect(403);
  expect(seen.length).toBe(before);
  await ep.activate(c).expect(422); // Receiver has not installed the revealed key.
  expect(seen.at(-1)).toMatchObject({
    type: "eventrelay.activation.test",
    control: "receiver-activation",
    valid: false,
  });
  await ep.activate(c).expect(429);
  const reset = () =>
    db.query(
      "UPDATE receiver_proofs SET last_activation_test_at=NULL WHERE endpoint_id=$1",
      [ep.id],
    );
  await reset();
  trusted.set(url, ep.secret);
  const arrived = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  reply = async () => {
    arrived.resolve();
    await release.promise;
    return 204;
  };
  const activation = ep.activate(c).then((r) => r.status);
  try {
    await arrived.promise;
    const replacement = (await ep.command("issue", 1).expect(201)).body;
    trusted.set(url, replacement.secret);
  } finally {
    release.resolve();
    reply = async () => 204;
  }
  expect(await activation).toBe(409);
  expect((await a.agent.get(ep.path)).body.revision).toBe(1);
  await reset();
  await ep.activate(c, 1, 2).expect(200, { destinationRevision: 2 });
  expect(
    (await a.agent.get(ep.path + "/verification").expect(200)).body
      .activeDestination,
  ).toEqual({ revision: 2, url, challengeId: c });
  expect(
    (await a.agent.get(`/v1/organizations/${a.org}/dashboard`).expect(200)).body
      .endpoints,
  ).toContainEqual(
    expect.objectContaining({ id: ep.id, verifiedDestination: true }),
  );
  const calls = seen.length;
  await ep.activate(c, 1, 2).expect(200, { destinationRevision: 2 });
  expect(seen.length).toBe(calls);
  await ep.activate(c, 2, 2).expect(200, { destinationRevision: 2 });
  expect(seen.length).toBe(calls);
  const event = (
    await publishEvent(
      db,
      a.org,
      randomUUID(),
      "eventrelay.activation.test",
      {},
    )
  ).id!;
  await poll();
  expect(seen.at(-1)).toMatchObject({
    event,
    type: "eventrelay.activation.test",
    valid: true,
  });
  expect(seen.at(-1)).not.toHaveProperty("control");
});

it("rotates during a real attempt, retries and replays the pinned URL, and isolates a revoked endpoint", async () => {
  const one = await endpoint(a, "one"),
    two = await endpoint(b, "two");
  const original = `https://${fixture.host}/one`,
    replacement = `https://${fixture.host}/new`,
    other = `https://${fixture.secondHost}/two`;
  trusted.set(original, one.secret);
  trusted.set(other, two.secret);
  const pinnedDemo = await one.publish();
  const c = await one.challenge(original);
  await one.check(c);
  await one.activate(c).expect(200);
  const d = await two.challenge(other);
  await two.check(d);
  await two.activate(d).expect(200);
  const event = await one.publish();
  // A worker with either half of the configuration missing leaves the job
  // untouched. No replay or artificial advancement of retry time is needed.
  for (const external of [
    {
      hosts: new Set([fixture.secondHost]),
      ring: masterKeys(process.env.EVENTRELAY_ENDPOINT_MASTER_KEYS),
    },
    {
      hosts: new Set([fixture.host]),
      ring: new Map([["obsolete", randomBytes(32)]]),
    },
  ])
    expect(await verifiedWorker(db, undefined, null, { external })()).toBe(
      false,
    );
  expect(await one.history(event)).toMatchObject({
    state: "pending",
    attempts: [],
  });
  const arrived = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  reply = async (url, type) => {
    if (url === original && type === "one") {
      arrived.resolve();
      await release.promise;
      return 503;
    }
    return 204;
  };
  const first = poll();
  try {
    await arrived.promise;
    const prepared = (await one.command("prepare", 1).expect(201)).body;
    await one.command("promote", 1, prepared.rotationId).expect(200);
    trusted.set(original, prepared.secret);
    trusted.set(replacement, prepared.secret);
    await db.query(
      "UPDATE receiver_proofs SET issued_at=issued_at-interval '2 minutes',last_activation_test_at=NULL WHERE endpoint_id=$1",
      [one.id],
    );
    const next = await one.challenge(replacement);
    await one.check(next);
    await one.activate(next, 2, 2).expect(200);
    // Another worker progresses while this endpoint's old request is in flight.
    const neighbor = await two.publish();
    expect(await poll()).toBe(true);
    expect(await two.history(neighbor)).toMatchObject({
      state: "delivered",
      attempts: [{ httpStatus: 204, signingRevision: 1 }],
    });
  } finally {
    release.resolve();
    reply = async () => 204;
  }
  await first;
  const h = await one.history(event);
  expect(h).toMatchObject({
    state: "retry_wait",
    attempts: [{ httpStatus: 503, signingRevision: 1 }],
  });
  await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
    h.id,
  ]);
  reply = async () => 400;
  await poll();
  reply = async () => 204;
  expect(await one.history(event)).toMatchObject({
    state: "dead_letter",
    attempts: [{ signingRevision: 1 }, { httpStatus: 400, signingRevision: 2 }],
  });
  const replayKey = (await one.command("prepare", 2).expect(201)).body;
  await one.command("promote", 2, replayKey.rotationId).expect(200);
  trusted.set(original, replayKey.secret);
  trusted.set(replacement, replayKey.secret);
  const snapshot = await a.agent
    .get(`/v1/organizations/${a.org}/dashboard`)
    .query({ event })
    .expect(200);
  expect(snapshot.body.detail.deliveries[0]).toMatchObject({
    revision: 2,
    currentRevision: 3,
    recipient: new URL(original).hostname,
  });
  await one
    .post(`/v1/organizations/${a.org}/deliveries/${h.id}/replay`, {
      afterAttempt: 2,
      expectedCurrentRevision: 2,
    })
    .expect(409);
  await one
    .post(`/v1/organizations/${a.org}/deliveries/${h.id}/replay`, {
      afterAttempt: 2,
      expectedCurrentRevision: 3,
    })
    .expect(202);
  await poll();
  expect(
    (await one.history(event)).attempts.map((r) => r.signingRevision),
  ).toEqual([1, 2, 3]);
  expect(seen.filter((r) => r.event === event)).toEqual(
    Array.from({ length: 3 }, () => ({
      url: original,
      type: "one",
      id: h.id,
      event,
      valid: true,
    })),
  );
  const newest = await one.publish();
  await poll();
  expect(seen.at(-1)).toMatchObject({
    event: newest,
    url: replacement,
    valid: true,
  });
  expect(await one.history(pinnedDemo)).toMatchObject({
    state: "pending",
    attempts: [],
  });
  const denied = await one.publish();
  const count = seen.length;
  const dnsStarted = Promise.withResolvers<void>(),
    dnsReply = Promise.withResolvers<string[]>();
  fixture.dns.mockImplementationOnce(() => {
    dnsStarted.resolve();
    return dnsReply.promise;
  });
  const pending = poll();
  try {
    await dnsStarted.promise;
    await one.command("revoke", 3).expect(200);
  } finally {
    dnsReply.resolve([fixture.address]);
  }
  await pending;
  expect(seen.length).toBe(count);
  expect(await one.history(denied)).toMatchObject({
    state: "dead_letter",
    attempts: [{ httpStatus: null }],
  });
  const ok = await two.publish();
  await poll();
  expect(seen.at(-1)).toMatchObject({ event: ok, url: other, valid: true });
  // Keep the demo readiness request unanswered. An external rejection and a
  // later successful external delivery must finish before that probe settles.
  const stalled = Promise.withResolvers<Response>();
  const probe = vi
    .spyOn(globalThis, "fetch")
    .mockImplementationOnce(() => stalled.promise);
  const mixed = verifiedWorker(db, undefined, randomBytes(32));
  try {
    trusted.delete(other);
    const rejected = await two.publish();
    await mixed();
    expect(await two.history(rejected)).toMatchObject({
      state: "dead_letter",
      attempts: [{ httpStatus: 401 }],
    });
    trusted.set(other, two.secret);
    const recovered = await two.publish();
    await mixed();
    expect(await two.history(recovered)).toMatchObject({
      state: "delivered",
      attempts: [{ httpStatus: 204 }],
    });
    expect(probe).toHaveBeenCalledTimes(1);
  } finally {
    stalled.resolve(new Response(null, { status: 503 }));
    probe.mockRestore();
  }
}, 15000);

it("does not send from an old snapshot while the key or endpoint is being changed", async () => {
  const ep = await endpoint(b, "authority.lock");
  const url = `https://${fixture.secondHost}/locking`;
  trusted.set(url, ep.secret);
  const c = await ep.challenge(url);
  await ep.check(c);
  await ep.activate(c).expect(200);
  const event = await ep.publish(),
    h = await ep.history(event);
  const owner = await db.connect();
  try {
    for (const sql of [
      "UPDATE endpoint_signing_keys SET master_id=NULL,sealed=NULL,revision=revision+1 WHERE endpoint_id=$1",
      "SELECT id FROM endpoints WHERE id=$1 FOR NO KEY UPDATE",
    ]) {
      await owner.query("BEGIN");
      await owner.query(sql, [ep.id]);
      const before = fixture.dial.mock.calls.length;
      expect(await poll()).toBe(true);
      expect(fixture.dial.mock.calls.length).toBe(before);
      expect((await ep.history(event)).state).toBe("retry_wait");
      await owner.query("ROLLBACK");
      await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
        h.id,
      ]);
    }
  } finally {
    await owner.query("ROLLBACK");
    owner.release();
  }
  await poll();
  expect((await ep.history(event)).state).toBe("delivered");
});

it("rejects an expired lease after DNS and lets the next lease deliver exactly one request", async () => {
  const ep = await endpoint(b, "authority.lease");
  const url = `https://${fixture.secondHost}/lease`;
  trusted.set(url, ep.secret);
  const c = await ep.challenge(url);
  await ep.check(c);
  await ep.activate(c).expect(200);
  const event = await ep.publish(),
    h = await ep.history(event);
  const resolving = Promise.withResolvers<void>(),
    dns = Promise.withResolvers<string[]>();
  fixture.dns.mockImplementationOnce(() => {
    resolving.resolve();
    return dns.promise;
  });
  const first = poll();
  try {
    await resolving.promise;
    await db.query(
      "UPDATE deliveries SET available_at=clock_timestamp() WHERE id=$1",
      [h.id],
    );
  } finally {
    dns.resolve([fixture.address]);
  }
  await first;
  expect(seen.filter((r) => r.event === event)).toHaveLength(0);
  await poll();
  expect(seen.filter((r) => r.event === event)).toHaveLength(1);
  expect(
    (await ep.history(event)).attempts.map((r) => r.signingRevision),
  ).toEqual([undefined, 1]);
});

it("requires a committed signing revision and a still-live lease before the first dial", async () => {
  const ep = await endpoint(a, "dispatch.commit");
  const url = `https://${fixture.host}/commit`;
  trusted.set(url, ep.secret);
  const proof = await ep.challenge(url);
  await ep.check(proof);
  await ep.activate(proof).expect(200);
  const event = await ep.publish();
  const { id } = await ep.history(event);
  // Deferred triggers run at COMMIT, after a successful binding UPDATE.
  // First reject the write; then let it commit with an expired lease.
  await db.query(`
    CREATE FUNCTION test_binding_boundary() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.number=1 THEN RAISE EXCEPTION 'fixture: binding commit failed'; END IF;
      UPDATE deliveries SET available_at=clock_timestamp() WHERE id=NEW.delivery_id;
      RETURN NULL;
    END $$;
    CREATE CONSTRAINT TRIGGER test_binding_boundary AFTER UPDATE ON delivery_attempts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (OLD.signing_revision IS NULL AND NEW.signing_revision IS NOT NULL)
      EXECUTE FUNCTION test_binding_boundary()`);
  try {
    const before = fixture.dial.mock.calls.length;
    await poll();
    expect(await ep.history(event)).toMatchObject({
      state: "retry_wait",
      attempts: [{ httpStatus: null }],
    });
    expect((await ep.history(event)).attempts[0]).not.toHaveProperty(
      "signingRevision",
    );
    expect(fixture.dial.mock.calls.length).toBe(before);
    await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
      id,
    ]);
    await poll();
    expect((await ep.history(event)).attempts[1]).toMatchObject({
      signingRevision: 1,
      httpStatus: null,
    });
    expect(fixture.dial.mock.calls.length).toBe(before);
  } finally {
    await db.query(
      "DROP TRIGGER test_binding_boundary ON delivery_attempts; DROP FUNCTION test_binding_boundary()",
    );
  }
  await poll();
  expect(await ep.history(event)).toMatchObject({ state: "delivered" });
  expect(seen.filter((r) => r.event === event)).toHaveLength(1);
});

it("refuses the entire mixed DNS answer and lets another worker deliver on a fresh answer", async () => {
  const ep = await endpoint(b, "dns.retry");
  const url = `https://${fixture.host}/dns`;
  trusted.set(url, ep.secret);
  const proof = await ep.challenge(url);
  await ep.check(proof);
  await ep.activate(proof).expect(200);
  const event = await ep.publish();
  const before = fixture.dial.mock.calls.length;
  fixture.dns.mockResolvedValueOnce([fixture.address, "127.0.0.1"]);
  await poll();
  expect(fixture.dial.mock.calls.length).toBe(before);
  const history = await ep.history(event);
  expect(history).toMatchObject({
    state: "retry_wait",
    attempts: [{ httpStatus: null }],
  });
  expect(history.attempts[0]).not.toHaveProperty("signingRevision");
  await db.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
    history.id,
  ]);
  await verifiedWorker(db, undefined, null)();
  expect(await ep.history(event)).toMatchObject({
    state: "delivered",
    attempts: [{ httpStatus: null }, { httpStatus: 204, signingRevision: 1 }],
  });
  expect(seen.filter((r) => r.event === event)).toEqual([
    expect.objectContaining({ url, id: history.id, valid: true }),
  ]);
});
