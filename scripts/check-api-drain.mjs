import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "pg";

const exec = promisify(execFile);

// Invoked only by the release runner with its own fresh project, ports and DB.
export async function checkApiDrain(env, compose) {
  const api = compose(["ps", "-q", "api"], true);
  assert.match(api, /^[0-9a-f]{64}$/);
  const db = new Client({
    host: env.PGHOST,
    port: Number(env.PGPORT),
    database: env.PGDATABASE,
    user: env.PGUSER,
    password: env.PGPASSWORD,
    statement_timeout: 5000,
  });
  await db.connect();
  try {
    const {
      rows: [org],
    } = await db.query(
      "INSERT INTO organizations (name) VALUES ('Drain fixture') RETURNING id",
    );
    const key = "er_" + randomBytes(32).toString("base64url");
    await db.query(
      "INSERT INTO api_keys (organization_id,name,scope,token_hash) VALUES ($1,'drain','events:publish',$2)",
      [org.id, createHash("sha256").update(key).digest()],
    );
    const publish = () =>
      fetch(env.BETTER_AUTH_URL + "/v1/events", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + key,
          "Idempotency-Key": "drain",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ type: "drain.check", data: {} }),
        signal: AbortSignal.timeout(20000),
      });
    await db.query("BEGIN");
    await db.query("LOCK TABLE events IN SHARE MODE");
    const pending = publish();
    pending.catch(() => {}); // Assert the outcome after the intentional stall.
    const by = Date.now() + 5000;
    while (
      !(
        await db.query(
          "SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND query LIKE 'INSERT INTO events%'",
        )
      ).rowCount
    ) {
      // Refresh PostgreSQL's statistics snapshot inside this transaction.
      await db.query("SELECT pg_stat_clear_snapshot()");
      assert.ok(Date.now() < by, "Publish never reached the blocked INSERT");
      await delay(50);
    }
    const stop = exec("docker", ["stop", api], { timeout: 20000 });
    stop.catch(() => {});
    const until = Date.now() + 5000;
    while (
      !compose(["logs", "--tail", "20", "api"], true).includes(
        "API draining active requests",
      )
    ) {
      assert.ok(Date.now() < until, "API did not receive its stop signal");
      await delay(50);
    }
    // A new probe cannot receive an HTTP response once server.close() has
    // closed the listener. Check from inside the container, without the
    // host port forwarder, while the original request is still in flight.
    await exec(
      "docker",
      [
        "exec",
        api,
        "node",
        "-e",
        `
      require('node:assert/strict').rejects(
        fetch('http://127.0.0.1:3000/ready', {signal: AbortSignal.timeout(1000)}),
        e => e.cause?.code === 'ECONNREFUSED'
      ).catch(() => process.exit(1));
    `,
      ],
      { timeout: 3000 },
    );
    await db.query("COMMIT");
    const accepted = await pending;
    assert.equal(accepted.status, 202);
    const event = await accepted.json();
    await stop;
    const { stdout } = await exec("docker", [
      "inspect",
      "--format",
      "{{.State.Status}} {{.State.ExitCode}}",
      api,
    ]);
    assert.equal(stdout.trim(), "exited 0");
    compose(["up", "--no-deps", "--wait", "--wait-timeout", "45", "api"]);
    const retry = await publish();
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), event);
    const { rows } = await db.query(
      "SELECT id FROM events WHERE organization_id=$1",
      [org.id],
    );
    assert.deepEqual(rows, [{ id: event.id }]);
    console.log(
      "In-flight publish completed during SIGTERM; retry after restart returned the same single event.",
    );
  } finally {
    await db.end(); // Also releases any outstanding test lock on failure.
  }
}
