import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Pool } from "pg";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { createReceiver } from "../../apps/mock-receiver/src/app.ts";
import { verifiedWorker } from "../../apps/worker/src/worker.ts";
import {
  deliveryHistory,
  publishEvent,
} from "../../packages/database/src/ingestion.ts";
import { migrate } from "../../packages/database/src/migrate.ts";
import { provisionMonitor } from "../../packages/database/src/provision-monitor.ts";
import { provisionWorker } from "../../packages/database/src/provision-worker.ts";
import { provisionApi } from "../../packages/database/src/provision-api.ts";
import { provisionRetention } from "../../packages/database/src/provision-retention.ts";
import { retentionBatch } from "../../packages/database/src/retention.ts";
import { queueDetails } from "../../packages/database/src/queue-details.ts";
import { queueStatus } from "../../packages/database/src/queue-status.ts";
import { localTLS } from "../fixtures/https-receiver.ts";
import { withCluster } from "./postgres.ts";

const origin = "http://127.0.0.1:3000";
const type = "restore.order";
const mutation = { "X-EventRelay-Request": "1" };
const secret = () => randomBytes(32).toString("hex");
function workerPool(db: Pool) {
  const password = secret();
  vi.stubEnv("WORKER_DB_PASSWORD", password);
  return new Pool({ ...db.options, user: "eventrelay_worker", password });
}
function apiPool(db: Pool) {
  const password = secret();
  vi.stubEnv("API_DB_PASSWORD", password);
  return new Pool({ ...db.options, user: "eventrelay_api", password });
}
const publish = (db: Pool, org: string, key: string) =>
  publishEvent(db, org, key, type, {});
const effectCount = (store: DatabaseSync) =>
  store
    .prepare("SELECT accepted FROM event_counts WHERE event_type=?")
    .get(type)?.accepted;

// Compare stored values including timestamps, ciphertext and publisher keys
// without putting sensitive rows into assertion output.
async function fingerprint(db: Pool) {
  const result: Record<string, string> = {};
  for (const table of [
    "schema_migrations",
    "organizations",
    "memberships",
    "endpoints",
    "subscriptions",
    "destination_revisions",
    "receiver_proofs",
    "endpoint_key_rotations",
    "endpoint_signing_keys",
    "events",
    "deliveries",
    "delivery_attempts",
    "delivery_replays",
  ]) {
    const { rows } = await db.query(
      `SELECT md5(coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text,'[]')) AS digest FROM ${table} t`,
    );
    result[table] = rows[0].digest;
  }
  return result;
}

async function capture(db: Pool, container: string, dir: string) {
  await migrate(db);
  using store = new DatabaseSync(join(dir, "source.sqlite"));
  const authKey = secret(),
    master = "restore:" + secret();
  let proof = "",
    fault: "none" | "reject" | "lose-ack" = "none";
  let receiver: RequestListener;
  const tls = await localTLS((req, res) => {
    if (req.method === "GET") return res.end(proof);
    if (fault === "reject") return res.writeHead(410).end();
    if (fault === "lose-ack") {
      // createReceiver commits the effect before calling end().
      res.end = () => {
        res.destroy();
        return res;
      };
    }
    receiver(req, res);
  });
  const worker = workerPool(db);
  const api = apiPool(db);
  try {
    vi.stubEnv("QUEUE_MONITOR_PASSWORD", secret());
    await provisionMonitor(db);
    await provisionWorker(db);
    await provisionApi(db);
    vi.stubEnv("RETENTION_DB_PASSWORD", secret());
    await provisionRetention(db);
    await expect(
      worker.query("SELECT id FROM public.session LIMIT 0"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      worker.query("CREATE TABLE public.worker_ddl_check(id integer)"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      worker.query("UPDATE endpoint_signing_keys SET sealed=NULL WHERE false"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      worker.query("UPDATE destination_revisions SET url=url WHERE false"),
    ).rejects.toMatchObject({ code: "42501" });
    vi.stubEnv("EVENTRELAY_RECEIVER_HOSTS", tls.host);
    vi.stubEnv("EVENTRELAY_DELIVERY_HOSTS", tls.host);
    vi.stubEnv("EVENTRELAY_ENDPOINT_MASTER_KEYS", master);
    const agent = request.agent(
      createApp(api, origin, authKey, { allowSignup: true }),
    );
    const email = randomUUID() + "@example.test",
      password = secret();
    const signup = await agent
      .post("/api/auth/sign-up/email")
      .set("Origin", origin)
      .send({ name: "Fixture", email, password })
      .expect(200);
    const other = await request(createApp(api, origin, authKey))
      .post("/api/auth/sign-in/email")
      .set("Origin", origin)
      .send({ email, password })
      .expect(200);
    const cookies = [signup, other].map((response) =>
      response
        .get("Set-Cookie")!
        .map((c) => c.split(";")[0])
        .join("; "),
    );
    await db.query(
      `INSERT INTO verification(id,identifier,value,"expiresAt") VALUES ('test','restore','pending',now()+interval '1 hour')`,
    );
    const post = (path: string, body: object) =>
      agent.post(path).set(mutation).send(body);
    const org: string = (
      await post("/v1/organizations", { name: "Restore" }).expect(201)
    ).body.id;
    const base = `/v1/organizations/${org}`;
    const endpoint: string = (
      await post(base + "/endpoints", { type }).expect(201)
    ).body.id;
    const path = `${base}/endpoints/${endpoint}`;
    const key: string = (
      await post(path + "/signing-key", {
        action: "issue",
        expectedRevision: 0,
      }).expect(201)
    ).body.secret;
    receiver = createReceiver(Buffer.from(key, "hex"), store);
    const challenge = (
      await post(path + "/verification", {
        url: `https://${tls.host}/webhooks`,
      }).expect(201)
    ).body;
    proof = challenge.proof;
    const verify = `${path}/verification/${challenge.id}`;
    await post(verify + "/check", {}).expect(200);
    await post(verify + "/activate", {
      destinationRevision: 1,
      signingRevision: 1,
    }).expect(200);
    expect(
      store.prepare("SELECT 1 FROM receipts LIMIT 1").get(),
    ).toBeUndefined();
    const poll = verifiedWorker(worker, undefined, null);

    const replay = await publish(api, org, "replay");
    expect(replay.status).toBe(202);
    fault = "reject";
    expect(await poll()).toBe(true);
    const lost = await publish(api, org, "lost");
    expect(lost.status).toBe(202);
    fault = "lose-ack";
    expect(await poll()).toBe(true);
    expect(effectCount(store)).toBe(1);

    const {
      rows: [rejected],
    } = await db.query(
      "SELECT id FROM deliveries WHERE event_id=$1 AND state='dead_letter'",
      [replay.id],
    );
    await post(`${base}/deliveries/${rejected.id}/replay`, {
      afterAttempt: 1,
    }).expect(202);
    await agent.patch(path).set(mutation).send({ enabled: false }).expect(204);
    expect(
      (await deliveryHistory(db, org, replay.id!))?.deliveries,
    ).toMatchObject([
      {
        state: "pending",
        attempts: [{ httpStatus: 410 }],
        replays: [{ afterAttempt: 1 }],
      },
    ]);
    const {
      rows: [retry],
    } = await db.query(
      "SELECT id FROM deliveries WHERE event_id=$1 AND state='retry_wait'",
      [lost.id],
    );
    expect(
      store
        .prepare("SELECT event_type FROM receipts WHERE delivery_id=?")
        .get(retry.id),
    ).toEqual({ event_type: type });

    // Capture a verified but inactive proposal and a prepared replacement.
    const ageProof = () =>
      db.query(
        "UPDATE receiver_proofs SET issued_at=issued_at-interval '2 minutes',last_activation_test_at=NULL WHERE endpoint_id=$1",
        [endpoint],
      );
    await ageProof();
    const nextUrl = `https://${tls.host}/next`;
    const candidate = (
      await post(path + "/verification", { url: nextUrl }).expect(201)
    ).body;
    proof = candidate.proof;
    await post(`${path}/verification/${candidate.id}/check`, {}).expect(200);
    const rotationId = (
      await post(path + "/signing-key", {
        action: "prepare",
        expectedRevision: 1,
      }).expect(201)
    ).body.rotationId;
    const before = await fingerprint(db);
    // No background publishers, workers or scheduler in either installation.
    // Back up operator and receiver secrets independently of the database dump.
    await writeFile(
      join(dir, "operator.json"),
      JSON.stringify({ authKey, master }),
      { mode: 0o600 },
    );
    await writeFile(join(dir, "receiver.key"), key, { mode: 0o600 });
    const dump = execFileSync(
      "docker",
      ["exec", container, "pg_dump", "-U", "postgres", "-Fc", "postgres"],
      { timeout: 30_000 },
    );
    await writeFile(join(dir, "postgres.dump"), dump, { mode: 0o600 });
    await post(path + "/signing-key", {
      action: "cancel",
      expectedRevision: 1,
      rotationId,
    }).expect(200);
    await ageProof();
    await post(path + "/verification", { url: nextUrl }).expect(201);
    await agent
      .post("/api/auth/sign-out")
      .set("Origin", origin)
      .send({})
      .expect(200);
    await agent.get("/v1/organizations").expect(401);
    return {
      cookies,
      org,
      email,
      password,
      replay: replay.id!,
      replayDelivery: rejected.id as string,
      lost: lost.id!,
      retry: retry.id as string,
      before,
      path,
      candidateId: candidate.id as string,
      rotationId: rotationId as string,
    };
  } finally {
    await api.end();
    await worker.end();
    await tls.close();
    vi.unstubAllEnvs();
  }
}

async function recover(
  db: Pool,
  container: string,
  dir: string,
  source: Awaited<ReturnType<typeof capture>>,
) {
  execFileSync(
    "docker",
    [
      "exec",
      "-i",
      container,
      "pg_restore",
      "--exit-on-error",
      "--single-transaction",
      "--no-acl",
      "-U",
      "postgres",
      "-d",
      "postgres",
    ],
    {
      input: await readFile(join(dir, "postgres.dump")),
      timeout: 30_000,
    },
  );
  expect(await fingerprint(db)).toEqual(source.before);
  expect(await migrate(db)).toEqual([]);
  expect((await db.query("SELECT 1 FROM session")).rowCount).toBe(2);
  const clear = await readFile(
    new URL("../../scripts/invalidate-restored-sessions.sql", import.meta.url),
  );
  execFileSync(
    "docker",
    [
      "exec",
      "-i",
      container,
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      "postgres",
    ],
    { input: clear, timeout: 30000 },
  );
  expect(
    (
      await db.query(
        "SELECT 1 FROM verification UNION ALL SELECT 1 FROM session UNION ALL SELECT 1 FROM receiver_proofs UNION ALL SELECT 1 FROM endpoint_key_rotations",
      )
    ).rowCount,
  ).toBe(0);
  const cleaned = await fingerprint(db);
  for (const [table, digest] of Object.entries(source.before)) {
    if (!["receiver_proofs", "endpoint_key_rotations"].includes(table))
      expect(cleaned[table]).toBe(digest);
  }
  const operator = JSON.parse(
    await readFile(join(dir, "operator.json"), "utf8"),
  );
  const key = Buffer.from(
    await readFile(join(dir, "receiver.key"), "utf8"),
    "hex",
  );
  await copyFile(
    join(dir, "receiver-backup.sqlite"),
    join(dir, "restored.sqlite"),
  );
  using store = new DatabaseSync(join(dir, "restored.sqlite"));
  expect(store.prepare("PRAGMA integrity_check").all()).toEqual([
    { integrity_check: "ok" },
  ]);
  const received: string[] = [];
  const receiver = createReceiver(key, store);
  const tls = await localTLS((req, res) => {
    received.push(String(req.headers["x-eventrelay-delivery-id"]));
    receiver(req, res);
  });
  const worker = workerPool(db);
  const api = apiPool(db);
  try {
    const { org } = source;
    vi.stubEnv("QUEUE_MONITOR_PASSWORD", secret());
    await provisionMonitor(db);
    await provisionWorker(db);
    await provisionApi(db);
    const retentionPassword = secret();
    vi.stubEnv("RETENTION_DB_PASSWORD", retentionPassword);
    await provisionRetention(db);
    const retention = new Pool({
      ...db.options,
      user: "eventrelay_retention",
      password: retentionPassword,
    });
    try {
      expect((await retentionBatch(retention, "preview")).deleted).toBe(0);
    } finally {
      await retention.end();
    }
    const grants =
      await db.query(`SELECT has_table_privilege('eventrelay_queue_monitor','queue_due_metric','SELECT') AS metric,
      has_table_privilege('eventrelay_queue_monitor','events','SELECT') AS tenant_data`);
    expect(grants.rows).toEqual([{ metric: true, tenant_data: false }]);
    const monitor = new Pool({
      ...db.options,
      user: "eventrelay_queue_monitor",
      password: process.env.QUEUE_MONITOR_PASSWORD,
    });
    try {
      expect(await queueStatus(monitor)).toHaveProperty("oldestDueAgeMs");
      await expect(queueDetails(monitor)).rejects.toMatchObject({
        code: "42501",
      });
    } finally {
      await monitor.end();
    }
    expect(effectCount(store)).toBe(1);
    expect(
      store
        .prepare("SELECT event_type FROM receipts WHERE delivery_id=?")
        .get(source.retry),
    ).toEqual({ event_type: type });
    vi.stubEnv("EVENTRELAY_RECEIVER_HOSTS", tls.host);
    vi.stubEnv("EVENTRELAY_DELIVERY_HOSTS", tls.host);
    vi.stubEnv("EVENTRELAY_ENDPOINT_MASTER_KEYS", "");
    expect(await verifiedWorker(worker, undefined, null)()).toBe(false);
    expect(received).toEqual([]);
    expect(await fingerprint(db)).toEqual(cleaned);

    vi.stubEnv("EVENTRELAY_ENDPOINT_MASTER_KEYS", operator.master);
    const app = createApp(api, origin, operator.authKey);
    for (const cookie of source.cookies)
      await request(app)
        .get("/v1/organizations")
        .set("Cookie", cookie)
        .expect(401);
    const agent = request.agent(app);
    await agent
      .post("/api/auth/sign-in/email")
      .set("Origin", origin)
      .send({ email: source.email, password: source.password })
      .expect(200);
    await agent
      .post(`${source.path}/verification/${source.candidateId}/activate`)
      .set(mutation)
      .send({ destinationRevision: 2, signingRevision: 1 })
      .expect(409, { error: "activation_changed" });
    await agent
      .post(`${source.path}/signing-key`)
      .set(mutation)
      .send({
        action: "promote",
        expectedRevision: 1,
        rotationId: source.rotationId,
      })
      .expect(409, { error: "rotation_unavailable" });
    expect(received).toEqual([]);
    expect(await publish(api, org, "lost")).toEqual({
      status: 200,
      id: source.lost,
    });
    const paused = await publish(api, org, "after-restore");
    expect(paused.status).toBe(202);
    expect((await deliveryHistory(db, org, paused.id!))?.deliveries).toEqual(
      [],
    );

    // Pausing prevents new fan-out; already queued work must still complete.
    const poll = verifiedWorker(worker, undefined, null);
    for (let i = 0; i < 2; i++)
      await expect.poll(poll, { timeout: 6000, interval: 100 }).toBe(true);
    expect(
      (await deliveryHistory(db, org, source.replay))?.deliveries,
    ).toMatchObject([
      {
        state: "delivered",
        replays: [{ afterAttempt: 1 }],
        attempts: [
          { httpStatus: 410 },
          { httpStatus: 200, signingRevision: 1 },
        ],
      },
    ]);
    expect(
      (await deliveryHistory(db, org, source.lost))?.deliveries,
    ).toMatchObject([
      {
        id: source.retry,
        state: "delivered",
        attempts: [
          { httpStatus: null },
          { httpStatus: 200, signingRevision: 1 },
        ],
      },
    ]);
    expect(received.sort()).toEqual(
      [source.retry, source.replayDelivery].sort(),
    );
    expect(
      store
        .prepare(
          "SELECT delivery_id FROM receipts WHERE event_type=? ORDER BY delivery_id",
        )
        .all(type),
    ).toEqual(received.map((delivery_id) => ({ delivery_id })));
    expect(effectCount(store)).toBe(2); // Original effect plus the successful owner replay.
  } finally {
    await api.end();
    await worker.end();
    await tls.close();
    vi.unstubAllEnvs();
  }
}

it("removes the disposable PostgreSQL volume even when a drill fails", async () => {
  const failure = new Error("interrupted drill");
  let volume = "";
  await expect(
    withCluster(async (_db, container) => {
      volume = execFileSync(
        "docker",
        ["inspect", "--format", "{{range .Mounts}}{{.Name}}{{end}}", container],
        { encoding: "utf8" },
      ).trim();
      expect(volume).toMatch(/^[a-f0-9]{64}$/);
      throw failure;
    }),
  ).rejects.toBe(failure);
  const remaining = execFileSync(
    "docker",
    ["volume", "ls", "-q", "--filter", `name=${volume}`],
    { encoding: "utf8" },
  );
  expect(remaining.trim()).toBe("");
}, 180_000);

it("restores a signed delivery, a paused endpoint and a durable receipt across installations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eventrelay-installation-restore-"));
  console.log(`Disposable restore drill directory: ${dir}`);
  try {
    const source = await withCluster((db, container) =>
      capture(db, container, dir),
    );
    // Closed SQLite database with no writers; the destination starts with new storage.
    await copyFile(
      join(dir, "source.sqlite"),
      join(dir, "receiver-backup.sqlite"),
    );
    await withCluster((db, container) => recover(db, container, dir, source));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 180_000);
