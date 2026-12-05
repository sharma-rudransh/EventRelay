import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "pg";

const exec = promisify(execFile);
const releaseProject =
  /^eventrelay-release-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
async function docker(...args) {
  const { stdout } = await exec("docker", args, { timeout: 60000 });
  return stdout.trim();
}

function disposableCompose() {
  const project = process.env.COMPOSE_PROJECT_NAME;
  assert.ok(project, "Set COMPOSE_PROJECT_NAME to the disposable test stack");
  return (...args) =>
    docker("compose", "-p", project, "--profile", "app", ...args);
}

async function checkProbe(path, status, bodyStatus) {
  const response = await fetch(
    `http://127.0.0.1:${process.env.API_PORT ?? 3000}${path}`,
    {
      signal: AbortSignal.timeout(3000),
    },
  );
  assert.equal(response.status, status, path);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: bodyStatus });
}

async function oldestDueAgeMs() {
  const { stdout } = await exec(
    process.execPath,
    ["packages/database/src/queue-status-cli.ts"],
    { timeout: 10000 },
  );
  return JSON.parse(stdout).oldestDueAgeMs;
}

async function waitForMonitor(compose, since, message) {
  const deadline = Date.now() + 45000;
  while (
    !(await compose("logs", "--since", since, "queue-monitor")).includes(
      message,
    )
  ) {
    assert.ok(
      Date.now() < deadline,
      `Missing automatic monitor event: ${message}`,
    );
    await delay(1000);
  }
}

async function waitForHealth(container, expected, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (
    (await docker(
      "inspect",
      "--format",
      "{{.State.Health.Status}}",
      container,
    )) !== expected
  ) {
    assert.ok(Date.now() < deadline, `Expected Docker health: ${expected}`);
    await delay(1000);
  }
}

export async function runRecoveryDrill(env, flag, timeout = 120000) {
  const owner = randomUUID();
  try {
    execFileSync(process.execPath, ["scripts/check-delivery.mjs", flag], {
      env: { ...env, EVENTRELAY_DRILL_PARENT: owner },
      stdio: "inherit",
      timeout,
    });
  } finally {
    // The child has exited. On timeout it may not have run its finally.
    // A losing contender must never release the current holder's lock.
    const id = await docker(
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      `name=^/${env.COMPOSE_PROJECT_NAME}-drill-lock$`,
      "--filter",
      `label=eventrelay.drill-parent=${owner}`,
    );
    if (id) {
      assert.match(id, /^[0-9a-f]{64}$/);
      await docker("rm", id);
    }
  }
}

export async function acquireDrill() {
  // Establish target and exclusive ownership before the first HTTP mutation.
  assert.match(
    process.env.COMPOSE_PROJECT_NAME ?? "",
    releaseProject,
    "Use npm run check:release for recovery drills",
  );
  const compose = disposableCompose();
  assert.equal(process.env.PGHOST, "127.0.0.1");
  const [api, db, worker] = await Promise.all([
    compose("port", "api", "3000"),
    compose("port", "db", "5432"),
    compose("ps", "--status", "running", "-q", "worker"),
  ]);
  assert.equal(api, `127.0.0.1:${process.env.API_PORT ?? 3000}`);
  assert.equal(db, `127.0.0.1:${process.env.PGPORT}`);
  assert.match(worker, /^[0-9a-f]{64}$/, "Expected one running release worker");
  // A second Compose build may have moved the local tag since worker startup.
  const image = await docker(
    "inspect",
    "--format",
    "{{.Config.Image}}",
    worker,
  );
  const release = await acquireProjectLock(
    process.env.COMPOSE_PROJECT_NAME,
    image,
    process.env.EVENTRELAY_DRILL_PARENT,
  );
  try {
    // Teardown may have finished between preflight and lock acquisition.
    assert.equal(
      await compose("ps", "--status", "running", "-q", "worker"),
      worker,
    );
    return { compose, worker, release };
  } catch (error) {
    await release();
    throw error;
  }
}

export async function tearDownReleaseProject(env, compose) {
  const project = env.COMPOSE_PROJECT_NAME;
  const image = env.EVENTRELAY_APP_IMAGE;
  assert.match(project, releaseProject);
  assert.equal(image, project + ":local");
  const release = await acquireProjectLock(project, image).catch((cause) => {
    throw new Error(
      `Teardown skipped for ${project}: could not acquire its drill lock. Inspect this project after all drills have stopped.`,
      { cause },
    );
  });
  try {
    await compose(["down", "--volumes"]);
  } finally {
    await release();
  }
  // The stopped lock container also referenced this run's unique image tag.
  await docker("image", "rm", image);
}

async function acquireProjectLock(project, image, parent) {
  // A stopped, named container is an atomic mutex shared by all callers on
  // this Docker engine. It survives the deliberate database/monitor outages.
  const owner = "eventrelay.drill-acquisition=" + randomUUID();
  try {
    const lock = await docker(
      "create",
      "--pull=never",
      "--label",
      owner,
      ...(parent ? ["--label", `eventrelay.drill-parent=${parent}`] : []),
      "--name",
      project + "-drill-lock",
      "--network",
      "none",
      image,
      "true",
    );
    assert.match(lock, /^[0-9a-f]{64}$/);
    return () => docker("rm", lock);
  } catch (error) {
    // The daemon may have created the lock before the CLI lost its reply.
    // Never remove by name: another caller may own this project's lock.
    const id = await docker(
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      "label=" + owner,
    );
    if (id) {
      assert.match(id, /^[0-9a-f]{64}$/);
      await docker("rm", id);
    }
    throw error;
  }
}

export async function checkStoppedWorker(
  { compose, worker },
  publish,
  verifyDelivery,
) {
  assert.equal(
    await oldestDueAgeMs(),
    null,
    "Expected an idle disposable queue",
  );
  let event;
  let ageBefore, ageAfter;
  const since = new Date().toISOString();
  const monitor = await compose("ps", "-q", "queue-monitor");
  await waitForHealth(monitor, "healthy");
  try {
    await docker("stop", worker);
    await checkProbe("/ready", 200, "ready");
    event = await publish();
    ageBefore = await oldestDueAgeMs();
    assert.ok(Number.isFinite(ageBefore) && ageBefore >= 0);
    await delay(750);
    ageAfter = await oldestDueAgeMs();
    assert.ok(
      ageAfter >= ageBefore + 500,
      "Due age did not grow while worker was stopped",
    );
    await checkProbe("/ready", 200, "ready");
    await waitForMonitor(compose, since, "ALERT queue overdue:");
    await waitForHealth(monitor, "unhealthy");
    // Leave both alerts open in the old process, then recover while it is offline.
    try {
      await compose("stop", "db");
      await waitForMonitor(
        compose,
        since,
        "ALERT queue monitoring unavailable",
      );
      await compose("stop", "queue-monitor");
    } finally {
      await compose("up", "--no-deps", "--wait", "--wait-timeout", "45", "db");
    }
  } finally {
    await docker("start", worker);
  }
  await verifyDelivery(event);
  assert.equal(await oldestDueAgeMs(), null);
  await compose("up", "-d", "--no-deps", "--force-recreate", "queue-monitor");
  const replacement = await compose("ps", "-q", "queue-monitor");
  assert.match(replacement, /^[0-9a-f]{64}$/);
  assert.notEqual(replacement, monitor);
  await waitForMonitor(compose, since, "Queue monitoring restored");
  await waitForMonitor(compose, since, "CLEARED queue overdue");
  await waitForHealth(replacement, "healthy");
  console.log(
    "Replacement monitor reported database recovery and cleared the overdue alert after offline recovery.",
  );
  console.log(
    `Worker stopped: API ready; oldest due age ${ageBefore} -> ${ageAfter} ms. Worker restarted: original event delivered; no overdue work.`,
  );
}

export async function checkWorkerRecovery(
  { compose, worker },
  publish,
  verifyDelivery,
) {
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
      await checkProbe("/health", 200, "ok");
      await checkProbe("/ready", 503, "unavailable");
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
      await waitForMonitor(
        compose,
        since,
        "ALERT queue monitoring unavailable",
      );
      await waitForHealth(worker, "unhealthy", 50000);
      assert.equal(await identity(), before, "Unhealthy worker was replaced");
    } finally {
      restartStarted = performance.now();
      await compose("up", "--no-deps", "--wait", "--wait-timeout", "45", "db");
    }
    await verifyDelivery(event);
    const observedMs = Math.round(performance.now() - restartStarted);
    await checkProbe("/ready", 200, "ready");
    await waitForHealth(worker, "healthy");
    await waitForMonitor(compose, since, "Queue monitoring restored");
    console.log(
      "Without PostgreSQL, the live worker became unhealthy and monitoring reported unavailable. Both recovered.",
    );
    console.log(
      "PostgreSQL stopped: /health 200, /ready 503. PostgreSQL restored: /ready 200.",
    );
    assert.equal(await compose("ps", "-q", "worker"), worker);
    assert.equal(await identity(), before, "Worker restarted during recovery");
    console.log(
      `The original worker delivered the queued event after PostgreSQL restarted. Database restart to observed delivery: ${observedMs} ms.`,
    );
  } finally {
    await lock.end();
  }
}
