import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import {
  setImmediate as afterPoll,
  setTimeout as delay,
} from "node:timers/promises";
import { benchmark } from "./measure-deliveries.mjs";
import { fixtureEnvironment } from "./fixture-environment.mjs";
import { checkApiDrain } from "./check-api-drain.mjs";
import { checkMonitorProvisioning } from "./check-monitor-provisioning.mjs";
import { checkRetentionLogin } from "./check-retention-login.mjs";
import {
  runRecoveryDrill,
  tearDownReleaseProject,
} from "./check-worker-recovery.mjs";

const httpsOnly = process.argv[2] === "--https";
const capacity = process.argv[2] === "--capacity";
const count = Number(process.argv[2] ?? 90);
assert.ok(
  httpsOnly ||
    capacity ||
    (Number.isInteger(count) && count >= 3 && count <= 10000),
  "Use 3 to 10000 events",
);
const capacityRun = capacity
  ? (await import("./measure-capacity.mjs")).capacityRun(process.argv.slice(3))
  : null;
const project = "eventrelay-release-" + randomUUID();
const secret = () => randomBytes(32).toString("hex");
const env = {
  ...fixtureEnvironment(),
  COMPOSE_PROJECT_NAME: project,
  EVENTRELAY_APP_IMAGE: project + ":local",
  COMPOSE_FILE: "compose.yaml",
  PGHOST: "127.0.0.1",
  PGUSER: "eventrelay",
  PGDATABASE: "eventrelay",
  PGPASSWORD: secret(),
  WORKER_DB_PASSWORD: secret(),
  API_DB_PASSWORD: secret(),
  RETENTION_DB_PASSWORD: "",
  QUEUE_MONITOR_PASSWORD: secret(),
  BETTER_AUTH_SECRET: secret(),
  EVENTRELAY_ALLOW_SIGNUP: capacity ? "false" : "true",
  WEBHOOK_SIGNING_KEY: secret(),
};
// Compose needs the public API origin before it starts Better Auth.
const ports = [createServer(), createServer()];
await Promise.all(
  ports.map(async (server) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }),
);
env.API_PORT = String(ports[0].address().port);
env.PGPORT = String(ports[1].address().port);
env.BETTER_AUTH_URL = "http://127.0.0.1:" + env.API_PORT;
await Promise.all(
  ports.map(async (server) => {
    server.close();
    await once(server, "close");
  }),
);
function compose(args, capture = false, overrides = {}) {
  return execFileSync(
    "docker",
    ["compose", "-p", project, "--profile", "app", ...args],
    {
      env: { ...env, ...overrides },
      encoding: "utf8",
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      timeout: 600000,
    },
  )?.trim();
}
const controller = new AbortController();
let summary;
console.log("Release check using disposable Compose project", project);
// Build the image used for the teardown lock before creating stack resources.
compose(["build", "migrate"]);
try {
  if (capacityRun) {
    const interrupt = () => controller.abort();
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    summary = await capacityRun(env, compose, controller.signal);
  } else if (httpsOnly) {
    const { checkHttpsInstallation } =
      await import("./check-https-installation.mjs");
    await checkHttpsInstallation(env, compose);
  } else {
    summary = await checkRelease();
  }
} finally {
  await tearDownReleaseProject(env, (args) =>
    compose(["--profile", "retention", ...args]),
  );
}

// Let a signal queued during synchronous Docker teardown reach its handler.
await afterPoll();
controller.signal.throwIfAborted();
if (summary) console.log(JSON.stringify(summary, null, 2));

async function checkRelease() {
  // Finish core startup before Compose can cancel a pending dependency wait
  // because the optional monitor failed to provision.
  const missingMonitorSecret = { QUEUE_MONITOR_PASSWORD: "" };
  // A database-only install still starts, but a missing worker secret must
  // fail provisioning instead of silently using the migrator's credentials.
  compose(["up", "--wait", "--wait-timeout", "120", "db"]);
  compose(["run", "--rm", "--no-deps", "migrate"]);
  assert.throws(() =>
    compose(["up", "--wait", "--wait-timeout", "60", "api"], true, {
      API_DB_PASSWORD: "",
    }),
  );
  assert.match(compose(["logs", "provision-api"], true), /Set API_DB_PASSWORD/);
  assert.throws(
    () =>
      compose(["run", "--rm", "--no-deps", "provision-worker"], true, {
        WORKER_DB_PASSWORD: "",
      }),
    /Set WORKER_DB_PASSWORD/,
  );
  compose(
    ["up", "--wait", "--wait-timeout", "120", "api", "worker"],
    false,
    missingMonitorSecret,
  );
  assert.throws(() =>
    compose(
      ["up", "--wait", "--wait-timeout", "120", "queue-monitor"],
      false,
      missingMonitorSecret,
    ),
  );
  assert.match(
    compose(["logs", "provision-monitor"], true),
    /Set QUEUE_MONITOR_PASSWORD/,
  );
  const core = compose(["ps", "--status", "running", "--services"], true).split(
    /\s+/,
  );
  assert.ok(
    core.includes("api") && core.includes("worker"),
    "Core services must start without the monitor",
  );
  assert.ok(!core.includes("queue-monitor"));
  compose([
    "exec",
    "-T",
    "api",
    "node",
    "--input-type=module",
    "-e",
    `
    import assert from 'node:assert/strict';
    import {createPool} from './packages/database/src/pool.ts';
    const db=createPool('api');
    try {
      assert.equal((await db.query('SELECT current_user')).rows[0].current_user,'eventrelay_api');
      for (const sql of ['CREATE SCHEMA api_denied', 'CREATE ROLE api_denied',
        'ALTER ROLE eventrelay_worker PASSWORD NULL', 'DELETE FROM delivery_attempts WHERE false']) {
        await assert.rejects(db.query(sql), {code:'42501'});
      }
    } finally {await db.end()}
  `,
  ]);
  assert.ok(
    "attemptsLast15Minutes" in
      JSON.parse(
        compose(
          [
            "exec",
            "-T",
            "api",
            "node",
            "packages/database/src/queue-status-cli.ts",
            "--details",
          ],
          true,
        ),
      ),
  );
  compose([
    "exec",
    "-T",
    "worker",
    "node",
    "--input-type=module",
    "-e",
    `
    import assert from 'node:assert/strict';
    import {createPool} from './packages/database/src/pool.ts';
    const db=createPool('worker');
    try {
      assert.equal((await db.query('SELECT current_user')).rows[0].current_user,'eventrelay_worker');
      await assert.rejects(db.query('SELECT id FROM public.session LIMIT 0'), {code:'42501'});
      await assert.rejects(db.query('CREATE TABLE public.worker_ddl_check(id integer)'), {code:'42501'});
    } finally {await db.end()}
  `,
  ]);
  const readyBy = Date.now() + 30000;
  while (!(await fetch(env.BETTER_AUTH_URL + "/ready").catch(() => null))?.ok) {
    assert.ok(
      Date.now() < readyBy,
      "API did not become ready without the monitor",
    );
    await delay(300);
  }
  execFileSync(process.execPath, ["scripts/check-delivery.mjs"], {
    env,
    stdio: "inherit",
    timeout: 30000,
  });
  console.log("API and worker delivered an event with monitor setup rejected.");
  await checkRetentionLogin(compose);
  await checkMonitorProvisioning(env, compose);
  compose(["up", "--wait", "--wait-timeout", "120", "queue-monitor"]);
  // The cold-start smoke already delivered one smoke.check. Replace the
  // receiver (not just its process) to verify its effect lives on the volume.
  const firstReceiver = compose(["ps", "-q", "receiver"], true);
  assert.match(firstReceiver, /^[0-9a-f]{64}$/);
  compose([
    "up",
    "--no-deps",
    "--force-recreate",
    "--wait",
    "--wait-timeout",
    "60",
    "receiver",
  ]);
  assert.notEqual(compose(["ps", "-q", "receiver"], true), firstReceiver);
  compose([
    "exec",
    "-T",
    "receiver",
    "node",
    "-e",
    `
    const db = new (require('node:sqlite').DatabaseSync)('/var/lib/eventrelay-receiver/receipts.sqlite', {readOnly:true});
    require('node:assert/strict').equal(db.prepare('SELECT accepted FROM event_counts WHERE event_type=?').get('smoke.check')?.accepted, 1);
    db.close();`,
  ]);
  console.log(
    "The replacement receiver retained the committed delivery effect.",
  );
  compose([
    "exec",
    "-T",
    "queue-monitor",
    "node",
    "--input-type=module",
    "-e",
    readFileSync(
      new URL("./check-monitor-access.mjs", import.meta.url),
      "utf8",
    ),
  ]);
  for (const [path, ...expected] of [
    ["/", /EventRelay/],
    ["/licenses/eventrelay.txt", /MIT License[\s\S]+EventRelay contributors/],
    [
      "/licenses/dashboard.txt",
      /Lucide Icons and Contributors/,
      /Cole Bemis/,
      /Mark Erikson/,
      /Michel Weststrate/,
      /^react-redux .+$/m,
      /Dan Abramov/,
      /Michael Mclaughlin/,
      /Lodash copyright notice/,
      /Mike Bostock/,
      /Blake Embrey/,
      /Denis Pushkarev/,
    ],
    ["/licenses/ibm-plex-sans.txt", /SIL OPEN FONT LICENSE/i],
    ["/licenses/ibm-plex-mono.txt", /SIL OPEN FONT LICENSE/i],
  ]) {
    const response = await fetch(env.BETTER_AUTH_URL + path, {
      headers: { Connection: "close" },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200, path);
    const body = await response.text();
    for (const pattern of expected)
      assert.match(body, pattern, `${path}: ${pattern}`);
  }
  // Kill the Node child of the container init, not the container via Docker
  // stop/kill: an operator stop deliberately suppresses automatic restart.
  for (const [service, entry] of [
    ["api", "apps/api/src/server.ts"],
    ["receiver", "apps/mock-receiver/src/server.ts"],
    ["worker", "apps/worker/src/server.ts"],
  ]) {
    const container = compose(["ps", "-q", service], true);
    assert.match(container, /^[0-9a-f]{64}$/);
    const inspectService = () =>
      execFileSync(
        "docker",
        [
          "inspect",
          "--format",
          "{{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{end}}",
          container,
        ],
        { encoding: "utf8", timeout: 10000 },
      )
        .trim()
        .split(" ");
    const [before, health] = inspectService();
    assert.equal(health, "healthy");
    try {
      execFileSync(
        "docker",
        [
          "exec",
          container,
          "node",
          "-e",
          `const { readFileSync } = require('node:fs');
     const pids = readFileSync('/proc/1/task/1/children','utf8').trim().split(/\\s+/);
     const targets = pids.filter(pid => {
       try { return readFileSync('/proc/'+pid+'/cmdline','utf8').split('\\0')[1] === ${JSON.stringify(entry)}; }
       catch { return false; }
     });
     require('node:assert/strict').equal(targets.length,1);
     process.kill(Number(targets[0]),'SIGKILL');`,
        ],
        { timeout: 10000 },
      );
    } catch (error) {
      // Container shutdown can also kill this exec after it signals the service.
      if (error.status !== 137) throw error;
    }
    const deadline = Date.now() + 45000;
    while (true) {
      const [count, status] = inspectService();
      if (Number(count) > Number(before) && status === "healthy") break;
      assert.ok(
        Date.now() < deadline,
        `Crashed ${service} did not restart and become healthy`,
      );
      await delay(500);
    }
    console.log(
      `Crashed ${service} restarted automatically and became healthy.`,
    );
  }
  await checkApiDrain(env, compose);
  const workerGrace = execFileSync(
    "docker",
    [
      "inspect",
      "--format",
      "{{.Config.StopTimeout}}",
      compose(["ps", "-q", "worker"], true),
    ],
    { encoding: "utf8" },
  ).trim();
  const drainFixture = fileURLToPath(
    new URL("./check-worker-drain.mjs", import.meta.url),
  );
  compose([
    "run",
    "--rm",
    "-T",
    "--no-deps",
    "-v",
    `${drainFixture}:/app/scripts/check-worker-drain.mjs:ro`,
    "migrate",
    "node",
    "scripts/check-worker-drain.mjs",
    workerGrace,
  ]);
  await runRecoveryDrill(env, "--check-teardown-contention");
  const start = performance.now();
  await runRecoveryDrill(env, "--check-worker-recovery");
  console.log(
    "Recovery scenario including setup and the controlled outage (s):",
    ((performance.now() - start) / 1000).toFixed(2),
  );
  await runRecoveryDrill(env, "--check-queue-progress");
  compose(["up", "--no-deps", "--scale", "worker=3", "--wait", "worker"]);
  assert.equal(
    compose(["ps", "--status", "running", "-q", "worker"], true).split(/\s+/)
      .length,
    3,
  );
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  return benchmark(env, count, controller.signal);
}
