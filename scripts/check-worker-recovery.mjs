import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "pg";

const exec = promisify(execFile);
async function docker(...args) {
  const { stdout } = await exec("docker", args, { timeout: 60000 });
  return stdout.trim();
}

export async function checkWorkerRecovery(publish, verifyDelivery) {
  const project = process.env.COMPOSE_PROJECT_NAME;
  assert.ok(project, "Set COMPOSE_PROJECT_NAME to the disposable test stack");
  const compose = (...args) =>
    docker("compose", "-p", project, "--profile", "app", ...args);
  const worker = await compose("ps", "-q", "worker");
  assert.ok(worker, "Expected a running Compose worker");
  const identity = () =>
    docker(
      "inspect",
      "--format",
      "{{.State.Running}} {{.State.StartedAt}} {{.State.Pid}} {{.RestartCount}}",
      worker,
    );
  const before = await identity();
  assert.match(before, /^true /);

  const lock = new Client({ connectionTimeoutMillis: 5000 });
  // Stopping the test database deliberately disconnects this client and releases its lock.
  lock.on("error", () => {});
  await lock.connect();
  try {
    await lock.query("BEGIN");
    // Publishing can commit, but the worker cannot record or complete a claim yet.
    await lock.query("LOCK TABLE delivery_attempts IN ACCESS EXCLUSIVE MODE");
    const event = await publish();
    const pending = await lock.query(
      "SELECT state, attempt_count FROM deliveries WHERE event_id = $1",
      [event.id],
    );
    assert.deepEqual(pending.rows, [{ state: "pending", attempt_count: 0 }]);
    const since = new Date().toISOString();
    let restartStarted;
    try {
      await compose("stop", "db");
      const deadline = Date.now() + 15000;
      while (true) {
        assert.equal(
          await identity(),
          before,
          "Original worker exited during the PostgreSQL outage",
        );
        const log = await compose("logs", "--since", since, "worker");
        if (log.includes("Database operation failed")) break;
        assert.ok(
          Date.now() < deadline,
          "Worker never observed the database outage",
        );
        await delay(250);
      }
    } finally {
      restartStarted = performance.now();
      await compose("up", "--no-deps", "--wait", "--wait-timeout", "45", "db");
    }
    await verifyDelivery(event);
    const observedMs = Math.round(performance.now() - restartStarted);
    assert.equal(await compose("ps", "-q", "worker"), worker);
    assert.equal(await identity(), before, "Worker restarted during recovery");
    console.log(
      `The original worker delivered the queued event after PostgreSQL restarted. Database restart to observed delivery: ${observedMs} ms.`,
    );
  } finally {
    await lock.end();
  }
}
