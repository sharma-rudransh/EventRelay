import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { betterAuth } from "better-auth";
import { Pool } from "pg";
import { runK6 } from "./measure-deliveries.mjs";

const image = "grafana/k6:1.0.0";

// Validate before the release runner creates any resources. A steady run
// requires an explicit size, arrival rate and worker count.
export function capacityRun(args) {
  const smoke = args.length === 1 && args[0] === "smoke";
  const [dashboards, rate, workers] = smoke ? [2, 1, 1] : args.map(Number);
  assert.ok(
    smoke ||
      (args.length === 3 &&
        args.every((arg) => /^\d+$/.test(arg)) &&
        [1, 10, 25, 50].includes(dashboards) &&
        [0, 1, 5].includes(rate) &&
        [1, 3].includes(workers)),
    "Use --capacity smoke or --capacity <1|10|25|50 dashboards> <0|1|5 events/s> <1|3 workers>",
  );
  const config = {
    smoke,
    dashboards,
    rate,
    workers,
    lanes: rate === 0 ? 0 : smoke ? 2 : 10,
    warmup: smoke ? 2 : 10,
    seconds: smoke ? 6 : 300,
  };
  return (env, compose, signal) => measure(env, compose, config, signal);
}

async function seed(db, env, config, signal) {
  // Pre-provision independent sessions outside the timed workload. Keep
  // registration closed on the actual API and use its normal auth checks.
  const origin = env.BETTER_AUTH_URL;
  const auth = betterAuth({
    database: db,
    baseURL: origin,
    secret: env.BETTER_AUTH_SECRET,
    emailAndPassword: { enabled: true },
    session: { expiresIn: 86400, updateAge: 3600 },
    telemetry: { enabled: false },
  });
  const people = [];
  for (let i = 0; i < Math.max(2, config.dashboards, config.lanes); i++) {
    signal.throwIfAborted();
    const { headers, response } = await auth.api.signUpEmail({
      body: {
        name: "Benchmark owner",
        email: `${randomUUID()}@example.test`,
        password: randomUUID(),
      },
      returnHeaders: true,
    });
    const cookie = headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    people.push({ user: response.user.id, cookie });
  }
  const teams = Array.from({ length: 200 }, () => randomUUID());
  // Include both ends of the dataset even in the two-reader smoke test.
  const owners = teams.map((_, i) => `owner-${i}`);
  for (const [i, person] of people.entries()) {
    const team = i === 0 ? 0 : i === 1 ? 199 : i - 1;
    owners[team] = person.user;
    person.org = teams[team];
    person.type = `capacity.team${team + 1}`;
  }
  await db.query(
    `INSERT INTO organizations(id,name)
     SELECT id,'Team '||n FROM unnest($1::uuid[]) WITH ORDINALITY t(id,n)`,
    [teams],
  );
  const seeded = await db.query(
    `WITH roster AS MATERIALIZED (
       SELECT org, CASE WHEN n=1 THEN owner ELSE 'inactive-'||org||'-'||n END AS id,
              CASE WHEN n=1 THEN 'owner' ELSE 'member' END AS role
       FROM unnest($1::uuid[],$2::text[]) AS team(org,owner)
       CROSS JOIN generate_series(1,50) n
     ), added AS (
       INSERT INTO "user"(id,name,email,"emailVerified")
       SELECT id,'Teammate',id||'@example.test',false FROM roster
       WHERE NOT (id=ANY($3::text[])) RETURNING id
     )
     INSERT INTO memberships(organization_id,user_id,role)
     SELECT org,id,role FROM roster`,
    [teams, owners, people.map((p) => p.user)],
  );
  assert.equal(seeded.rowCount, 10000);
  assert.equal(
    (await db.query('SELECT count(*)::int AS n FROM "user"')).rows[0].n,
    10000,
  );

  async function request(person, path, status, body) {
    const response = await fetch(`${origin}/v1/organizations/${path}`, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: {
        origin,
        cookie: person.cookie,
        "content-type": "application/json",
        "X-EventRelay-Request": "1",
        "X-EventRelay-Expected-User": person.user,
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status, "capacity setup HTTP status");
    return response.json();
  }
  const publishers = [];
  for (const person of people) {
    const { org, type } = person;
    // Fill the recent-events window without consuming the measured publish
    // budget. These older events predate the subscription and have no fan-out.
    await db.query(
      `INSERT INTO events(organization_id,type,data,created_at)
       SELECT $1,$2,'{}',now()-interval '1 day'-n*interval '1 second'
       FROM generate_series(1,24) n`,
      [org, type],
    );
    person.endpoint = (
      await request(person, `${org}/endpoints`, 201, { type })
    ).id;
    if (publishers.length < config.lanes) {
      const { token } = await request(person, `${org}/keys`, 201, {
        name: "Benchmark publisher",
        scope: "events:publish",
      });
      publishers.push({ token, type, org });
    }
  }
  for (const [reader, other] of [
    [people[0], people[1]],
    [people[1], people[0]],
  ]) {
    const own = await request(reader, `${reader.org}/dashboard`, 200);
    assert.equal(own.viewerId, reader.user);
    assert.equal(own.detail.type, reader.type);
    await request(reader, `${other.org}/dashboard`, 404);
    const path = `events/${own.detail.id}/payload`;
    await request(reader, `${reader.org}/${path}`, 200);
    await request(other, `${reader.org}/${path}`, 404);
  }
  return { readers: people.slice(0, config.dashboards), publishers };
}

export async function load(db, project, input, signal, generate = runK6) {
  const ledger = [];
  // Normal generator exit cancels only the polling delay. An outstanding
  // query can still raise the peak or fail the run during shutdown.
  const finished = new AbortController();
  const stop = new AbortController();
  const active = AbortSignal.any([
    signal,
    stop.signal,
    AbortSignal.timeout(360000),
  ]);
  let maxDueAgeMs = 0;
  async function monitor() {
    let consecutive = 0;
    while (!active.aborted && !finished.signal.aborted) {
      const { rows } = await db.query("SELECT age_ms FROM queue_due_metric");
      const age = rows[0]?.age_ms ?? 0;
      maxDueAgeMs = Math.max(age, maxDueAgeMs);
      consecutive = age >= 5000 ? consecutive + 1 : 0;
      if (consecutive >= 3) throw Error("Sustained queue delay; stopping load");
      try {
        await delay(1000, undefined, { signal: finished.signal });
      } catch (error) {
        if (!finished.signal.aborted) throw error;
      }
    }
  }
  const watch = monitor().catch((error) => {
    if (!active.aborted) stop.abort(error);
  });
  let summary;
  try {
    summary = await generate(project, image, input, active, (logs) => {
      for (const line of logs.split(/\r?\n/)) {
        if (line.startsWith("accepted:"))
          ledger.push(...JSON.parse(line.slice(9)));
      }
    }).catch(() => {
      // Child errors can contain the k6 input or diagnostics. Never echo them.
      active.throwIfAborted();
      throw Error("Capacity generator failed; no capacity result");
    });
  } finally {
    finished.abort();
    await watch;
  }
  active.throwIfAborted();
  return { summary, ledger, maxDueAgeMs };
}

async function reconcile(db, compose, publishers, ledger, signal) {
  const start = performance.now();
  for (;;) {
    signal.throwIfAborted();
    const { rows } = await db.query(
      `SELECT state FROM deliveries WHERE state <> 'delivered' LIMIT 1`,
    );
    if (!rows.length) break;
    assert.ok(
      ["pending", "processing", "retry_wait"].includes(rows[0].state),
      "Unexpected terminal delivery",
    );
    assert.ok(performance.now() - start < 30000, "Delivery drain timed out");
    await delay(100, undefined, { signal });
  }
  const drainMs = Math.round(performance.now() - start);
  const { rows } = await db.query(
    `SELECT e.id,e.organization_id,e.idempotency_key,e.type,e.data->>'sequence' AS sequence,
            d.id AS delivery,d.attempt_count,a.http_status,a.outcome,
            extract(epoch FROM a.finished_at-e.created_at)::float8*1000 AS ms
     FROM events e LEFT JOIN deliveries d ON d.event_id=e.id
     LEFT JOIN delivery_attempts a ON a.delivery_id=d.id
     WHERE e.idempotency_key IS NOT NULL ORDER BY ms`,
  );
  const receipts = JSON.parse(
    compose(
      [
        "exec",
        "-T",
        "receiver",
        "node",
        "-e",
        `
      const db = new (require("node:sqlite").DatabaseSync)("/var/lib/eventrelay-receiver/receipts.sqlite",{readOnly:true});
      console.log(JSON.stringify(db.prepare("SELECT delivery_id,event_type FROM receipts").all()));
      db.close();`,
      ],
      true,
    ),
  );
  return { drainMs, ...verifyDeliveries(publishers, ledger, rows, receipts) };
}

// Rows are ordered by database delivery latency, not acceptance order.
export function verifyDeliveries(publishers, ledger, rows, receipts) {
  const received = new Map(receipts.map((r) => [r.delivery_id, r.event_type]));
  assert.equal(received.size, receipts.length, "Duplicate receiver receipt");
  const expected = new Map(ledger);
  assert.equal(expected.size, ledger.length, "Duplicate publish sequence");
  assert.equal(
    rows.length,
    ledger.length,
    "Missing or extra event, delivery or attempt",
  );
  for (const r of rows) {
    const sequence = Number(r.sequence);
    assert.ok(
      Number.isInteger(sequence) && String(sequence) === r.sequence,
      "Invalid sequence",
    );
    const lane = publishers[sequence % publishers.length];
    assert.ok(
      expected.get(sequence) === r.id && expected.delete(sequence),
      "Event ID mismatch",
    );
    assert.equal(r.organization_id, lane.org);
    assert.equal(r.idempotency_key, `capacity-${sequence}`);
    assert.equal(r.type, lane.type);
    assert.ok(Number.isFinite(r.ms) && r.ms >= 0, "Invalid delivery time");
    assert.deepEqual(
      [r.attempt_count, r.outcome, r.http_status],
      [1, "delivered", 200],
    );
    assert.equal(
      received.get(r.delivery),
      lane.type,
      "Missing or incorrect receiver receipt",
    );
    received.delete(r.delivery);
  }
  assert.equal(received.size, 0, "Unexpected receiver receipt");
  const at = (p) => rows[Math.ceil(rows.length * p) - 1].ms;
  return {
    verifiedDeliveries: rows.length,
    deliveryMs: rows.length
      ? { p50: at(0.5), p95: at(0.95), p99: at(0.99) }
      : null,
  };
}

export function meetsTarget(report) {
  const {
    smoke,
    rate,
    seconds,
    accepted,
    http429,
    verifiedDeliveries,
    dashboardMs,
    publishMs,
    deliveryMs,
  } = report;
  if (
    http429 !== 0 ||
    accepted !== seconds * rate ||
    verifiedDeliveries !== accepted
  )
    return false;
  // The smoke is a correctness check; it cannot establish latency targets.
  return (
    smoke ||
    (dashboardMs?.p95 < 500 &&
      (!rate || (publishMs?.p95 < 500 && deliveryMs?.p95 < 5000)))
  );
}

async function measure(env, compose, config, signal) {
  signal.throwIfAborted();
  const resources = execFileSync(
    "docker",
    ["info", "--format", "{{.ServerVersion}} {{.NCPU}} {{.MemTotal}}"],
    { encoding: "utf8", timeout: 15000 },
  )
    .trim()
    .split(/\s+/);
  execFileSync("docker", ["run", "--rm", "--pull=never", image, "version"], {
    stdio: "inherit",
    timeout: 30000,
  });
  compose([
    "up",
    "--wait",
    "--wait-timeout",
    "120",
    "--scale",
    `worker=${config.workers}`,
    "api",
    "worker",
  ]);
  assert.equal(
    compose(["port", "api", "3000"], true),
    `127.0.0.1:${env.API_PORT}`,
  );
  assert.equal(
    compose(["port", "db", "5432"], true),
    `127.0.0.1:${env.PGPORT}`,
  );
  assert.equal(
    compose(["ps", "--status", "running", "-q", "worker"], true)
      .split(/\s+/)
      .filter(Boolean).length,
    config.workers,
  );
  const db = new Pool({
    host: env.PGHOST,
    port: Number(env.PGPORT),
    database: env.PGDATABASE,
    user: env.PGUSER,
    password: env.PGPASSWORD,
    max: 2,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    // The server deadline cannot interrupt a stalled socket on the host.
    query_timeout: 12000,
  });
  try {
    const runtime = {
      docker: resources[0],
      cpus: Number(resources[1]),
      memoryBytes: Number(resources[2]),
      k6: image,
      node: compose(["exec", "-T", "api", "node", "--version"], true),
      postgres: (await db.query("SHOW server_version")).rows[0].server_version,
    };
    const started = performance.now();
    const fixture = await seed(db, env, config, signal);
    const seedMs = Math.round(performance.now() - started);
    const source = readFileSync(
      new URL("../benchmarks/capacity.k6.js", import.meta.url),
      "utf8",
    );
    const input = `const fixture=${JSON.stringify({ ...config, ...fixture })};\n${source}`;
    console.log("Starting isolated dashboard benchmark", config);
    const { summary, ledger, maxDueAgeMs } = await load(
      db,
      env.COMPOSE_PROJECT_NAME,
      input,
      signal,
    );
    assert.equal(
      summary.completedLanes,
      config.dashboards + config.lanes,
      "Incomplete k6 workload",
    );
    assert.equal(summary.accepted, ledger.length, "Missing accepted ID");
    for (const [sequence] of ledger) {
      assert.ok(
        Number.isInteger(sequence) &&
          sequence >= 0 &&
          sequence < config.seconds * config.rate,
        "Out-of-range publish sequence",
      );
    }
    assert.equal(
      summary.accepted + summary.http429,
      config.seconds * config.rate,
    );
    assert.ok(summary.reads >= config.dashboards);
    const verified = await reconcile(
      db,
      compose,
      fixture.publishers,
      ledger,
      signal,
    );
    const report = {
      ...config,
      runtime,
      seedMs,
      users: 10000,
      teams: 200,
      ...summary,
      acceptedPerSecond: summary.accepted / config.seconds,
      maxDueAgeMs,
      ...verified,
    };
    if (!meetsTarget(report)) {
      console.error(JSON.stringify(report, null, 2));
      throw Error("Capacity target missed");
    }
    return report;
  } finally {
    await db.end();
  }
}
