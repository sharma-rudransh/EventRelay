import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export async function benchmark(env, count) {
  const origin = env.BETTER_AUTH_URL;
  const post = (path, body, headers = {}) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  const signup = await post("/api/auth/sign-up/email", {
    name: "Benchmark owner",
    email: randomUUID() + "@example.test",
    password: randomBytes(32).toString("hex"),
  });
  assert.equal(signup.status, 200, "create benchmark account");
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  async function create(path, body) {
    const response = await post(path, body, {
      cookie,
      "X-EventRelay-Request": "1",
    });
    assert.equal(response.status, 201, path);
    return response.json();
  }
  const tenants = [];
  const type = "benchmark.delivery";
  for (let n = 0; n < 3; n++) {
    const { id } = await create("/v1/organizations", {
      name: "Benchmark " + (n + 1),
    });
    const path = "/v1/organizations/" + id;
    await create(path + "/endpoints", { type });
    const { token } = await create(path + "/keys", {
      name: "Benchmark publisher",
      scope: "events:publish",
    });
    tenants.push({ id, token });
  }
  const db = new Client({
    host: env.PGHOST,
    port: Number(env.PGPORT),
    user: env.PGUSER,
    database: env.PGDATABASE,
    password: env.PGPASSWORD,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  });
  await db.connect();
  try {
    const image = "grafana/k6:1.0.0";
    execFileSync("docker", ["run", "--rm", image, "version"], {
      stdio: "inherit",
      timeout: 180000,
    });
    const scenario = readFileSync(
      new URL("../benchmarks/publish.k6.js", import.meta.url),
      "utf8",
    );
    const input =
      "const publishTokens=" +
      JSON.stringify(tenants.map((t) => t.token)) +
      ";\nconst eventCount=" +
      count +
      ";\n" +
      scenario;
    const started = performance.now();
    const summary = JSON.parse(
      execFileSync(
        "docker",
        [
          "run",
          "--rm",
          "-i",
          "--network",
          env.COMPOSE_PROJECT_NAME + "_default",
          image,
          "run",
          "--quiet",
          "--no-color",
          "--no-usage-report",
          "-",
        ],
        {
          input,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "inherit"],
          timeout: 66 * 60000,
        },
      ),
    );
    assert.equal(summary.accepted, count, "k6 accepted event count");
    const ids = tenants.map((t) => t.id);
    const deadline = performance.now() + 60000;
    while (true) {
      const {
        rows: [result],
      } = await db.query(
        "SELECT count(*)::int AS total, count(*) FILTER (WHERE state='delivered')::int AS done, count(*) FILTER (WHERE state='dead_letter')::int AS dead FROM deliveries WHERE organization_id=ANY($1::uuid[])",
        [ids],
      );
      assert.equal(result.total, count);
      assert.equal(result.dead, 0);
      if (result.done === count) break;
      assert.ok(performance.now() < deadline, "delivery drain timed out");
      await delay(100);
    }
    const elapsed = performance.now() - started;
    const { rows } = await db.query(
      `
      SELECT e.organization_id,e.data->>'sequence' AS sequence,a.http_status,a.outcome,
        extract(epoch FROM a.finished_at-e.created_at)::float8 * 1000 AS ms
      FROM events e JOIN deliveries d ON d.event_id=e.id
      JOIN delivery_attempts a ON a.delivery_id=d.id
      WHERE e.organization_id=ANY($1::uuid[]) ORDER BY ms`,
      [ids],
    );
    assert.equal(
      rows.length,
      count,
      "expected exactly one attempt per delivery",
    );
    const expected = new Set(
      Array.from({ length: count }, (_, i) => tenants[i % 3].id + "/" + i),
    );
    for (const row of rows) {
      assert.ok(
        expected.delete(row.organization_id + "/" + row.sequence),
        "duplicate or unexpected delivery",
      );
      assert.equal(row.outcome, "delivered");
      assert.equal(row.http_status, 200);
    }
    const round = (x) => Number(x.toFixed(2));
    function percentiles(sorted) {
      const at = (p) => round(sorted[Math.ceil(sorted.length * p) - 1]);
      return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
    }
    console.log(
      JSON.stringify(
        {
          events: count,
          workers: 3,
          tenants: 3,
          attempts: rows.length,
          http429: summary.http429,
          publishSeconds: round(summary.publishSeconds),
          totalSeconds: round(elapsed / 1000),
          acceptedPerSecond: round(count / summary.publishSeconds),
          deliveredPerSecond: round((count * 1000) / elapsed),
          publishMs: summary.publishMs,
          deliveryMs: percentiles(rows.map((r) => r.ms)),
        },
        null,
        2,
      ),
    );
  } finally {
    await db.end();
  }
}
