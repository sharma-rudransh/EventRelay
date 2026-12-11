import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createReceiver } from "../apps/mock-receiver/src/app.ts";
import { verifiedWorker } from "../apps/worker/src/worker.ts";
import {
  mockEndpoint,
  publishEvent,
} from "../packages/database/src/ingestion.ts";
import { migrate } from "../packages/database/src/migrate.ts";
import { createPool } from "../packages/database/src/pool.ts";

// Fixed-size matched bursts. Never point the global claim query at an existing queue.
const pairs = 24;
const password = randomBytes(32).toString("hex");
function docker(...args) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, POSTGRES_PASSWORD: password },
  }).trim();
}
function percentiles(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.5, 0.95].map((q) =>
    Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(1)),
  );
}

async function trial(api, concurrency, addedDelay, signal) {
  const orgs = [randomUUID(), randomUUID()];
  const key = randomBytes(32);
  const ledger = new DatabaseSync(":memory:");
  const receiver = createReceiver(key, ledger);
  const expected = new Map();
  const sends = new Map();
  const server = createServer((req, res) => {
    const id = req.headers["x-eventrelay-event-id"];
    if (req.url === "/webhooks") {
      sends.set(id, (sends.get(id) ?? 0) + 1);
      if (addedDelay && expected.get(id) === orgs[1]) {
        setTimeout(() => receiver(req, res), addedDelay);
        return;
      }
    }
    receiver(req, res);
  });
  const pools = Array.from({ length: concurrency }, () => createPool("worker"));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${server.address().port}/webhooks`;
    const workers = pools.map((db) => verifiedWorker(db, url, key));
    for (const poll of workers)
      assert.equal(await poll(), false, "expected an empty queue before burst");
    for (const org of orgs) {
      await api.query(
        "INSERT INTO organizations(id,name) VALUES ($1,'latency fixture')",
        [org],
      );
      await api.query("SELECT create_receiver($1,$2,'probe')", [
        org,
        mockEndpoint,
      ]);
    }
    for (let n = 0; n < pairs; n++) {
      for (const org of orgs) {
        signal.throwIfAborted();
        const event = await publishEvent(api, org, String(n), "probe", {
          sequence: n,
        });
        assert.equal(event.status, 202);
        expected.set(event.id, org);
      }
    }
    const drainStart = performance.now();
    const results = await Promise.allSettled(
      workers.map(async (poll) => {
        // No arrivals after the burst; a retry instead of a 200 fails the ledger check below.
        for (let i = 0; i <= pairs * 2; i++) {
          signal.throwIfAborted();
          if (!(await poll())) return;
        }
        throw new Error("Unexpected extra work");
      }),
    );
    const drainSeconds = (performance.now() - drainStart) / 1000;
    for (const r of results) if (r.status === "rejected") throw r.reason;
    const { rows } = await api.query(
      `
      SELECT e.id, e.organization_id, d.id AS delivery, d.state, d.attempt_count,
             a.http_status, a.outcome,
             extract(epoch FROM (a.started_at-e.created_at))::float8*1000 AS wait_ms,
             extract(epoch FROM (a.finished_at-e.created_at))::float8*1000 AS total_ms
      FROM events e JOIN deliveries d ON d.event_id=e.id
      JOIN delivery_attempts a ON a.delivery_id=d.id WHERE e.organization_id=ANY($1::uuid[])`,
      [orgs],
    );
    const receipts = new Set(
      ledger
        .prepare("SELECT delivery_id FROM receipts")
        .all()
        .map((r) => r.delivery_id),
    );
    assert.equal(rows.length, 2 * pairs);
    assert.equal(expected.size, 2 * pairs);
    assert.equal(sends.size, 2 * pairs);
    for (const r of rows) {
      assert.equal(expected.get(r.id), r.organization_id);
      assert.ok(expected.delete(r.id) && receipts.delete(r.delivery));
      assert.equal(sends.get(r.id), 1);
      assert.deepEqual(
        [r.state, r.attempt_count, r.outcome, r.http_status],
        ["delivered", 1, "delivered", 200],
      );
    }
    assert.equal(receipts.size, 0);
    const stats = orgs.map((org) => {
      const tenant = rows.filter((r) => r.organization_id === org);
      assert.equal(tenant.length, pairs);
      return {
        queueMs: percentiles(tenant.map((r) => r.wait_ms)),
        deliveryMs: percentiles(tenant.map((r) => r.total_ms)),
      };
    });
    console.log(
      JSON.stringify({
        workers: concurrency,
        neighborDelayMs: addedDelay,
        perTenant: pairs,
        drainPerSecond: Number(((2 * pairs) / drainSeconds).toFixed(2)),
        probe: stats[0],
        neighbor: stats[1],
      }),
    );
  } finally {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    ledger.close();
    await Promise.all(pools.map((db) => db.end()));
  }
}

const stop = new AbortController();
const interrupt = () => stop.abort();
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
const id = docker(
  "run",
  "--rm",
  "--detach",
  "--pull=never",
  "--publish",
  "127.0.0.1::5432",
  "--env",
  "POSTGRES_PASSWORD",
  "--env",
  "POSTGRES_DB=eventrelay_latency",
  "postgres:18",
);
assert.match(id, /^[0-9a-f]{64}$/);
try {
  console.log("Disposable latency database container:", id);
  const port = /^127\.0\.0\.1:(\d+)$/.exec(docker("port", id, "5432/tcp"))?.[1];
  assert.ok(port, "expected a private loopback port");
  Object.assign(process.env, {
    PGHOST: "127.0.0.1",
    PGPORT: port,
    PGDATABASE: "eventrelay_latency",
    PGUSER: "postgres",
    PGPASSWORD: password,
    PGOPTIONS: "",
    PGSSLMODE: "disable",
  });
  const until = Date.now() + 45000;
  while (true) {
    stop.signal.throwIfAborted();
    try {
      docker(
        "exec",
        id,
        "pg_isready",
        "-q",
        "-h",
        "127.0.0.1",
        "-U",
        "postgres",
      );
      break;
    } catch (error) {
      if (Date.now() >= until) throw error;
    }
    await delay(250);
  }
  const admin = createPool();
  const api = createPool("api");
  try {
    await migrate(admin);
    console.log(
      `Node ${process.version}; PostgreSQL ${(await admin.query("SHOW server_version")).rows[0].server_version}; times are [p50,p95] in ms`,
    );
    const conditions = [
      [1, 0],
      [1, 150],
      [3, 0],
      [3, 150],
    ];
    for (const [workers, ms] of [...conditions, ...conditions.toReversed()]) {
      await trial(api, workers, ms, stop.signal);
    }
  } finally {
    await Promise.all([api.end(), admin.end()]);
  }
} finally {
  docker("rm", "--force", "--volumes", id);
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
