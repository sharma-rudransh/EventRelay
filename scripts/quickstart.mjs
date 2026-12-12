import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { closeSync, existsSync, openSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { checkDelivery } from "./delivery-fixture.mjs";
import { fixtureEnvironment } from "./fixture-environment.mjs";
import {
  composeArgs,
  projectPattern,
  registerRun,
  runContext,
  sealStartup,
  stateFile,
} from "./demo-startup.mjs";

const args = process.argv.slice(2);
const recovery = args.length !== 0;
if (
  recovery &&
  !(
    args.length === 3 &&
    args[0] === "--cleanup" &&
    projectPattern.test(args[1])
  )
) {
  throw Error("Use the exact cleanup command printed by the demo.");
}
const project = recovery ? args[1] : `eventrelay-demo-${randomUUID()}`;
const image = `${project}:local`;
const secret = () => randomBytes(32).toString("hex");
const env = {
  ...fixtureEnvironment(),
  EVENTRELAY_APP_IMAGE: image,
  PGPORT: "0",
  PGDATABASE: "eventrelay",
  PGUSER: "eventrelay",
  PGPASSWORD: secret(),
  WORKER_DB_PASSWORD: secret(),
  API_DB_PASSWORD: secret(),
  BETTER_AUTH_SECRET: secret(),
  EVENTRELAY_ALLOW_SIGNUP: "true",
  WEBHOOK_SIGNING_KEY: secret(),
};
const query = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 15000,
    env,
  }).trim();
if (!env.DOCKER_CONTEXT && !env.DOCKER_HOST)
  env.DOCKER_CONTEXT = query("context", "show");
const daemonId = () => query("info", "--format", "{{.ID}}");
const daemon = recovery ? args[2] : daemonId();
if (!daemon || !/^[a-zA-Z0-9:-]+$/.test(daemon))
  throw Error("Missing or invalid Docker daemon ID");
const recoveryCommand = `node scripts/quickstart.mjs --cleanup ${project} ${daemon}`;
const state = stateFile(project);
const log = state + ".log";
if (!recovery) registerRun(project, daemon, env.DOCKER_CONTEXT || null);

// Let the active Compose operation settle before down. A second terminal
// signal must not kill down or race an unfinished up against it.
async function run(command, args, logFd) {
  const child = spawn(command, args, {
    env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", logFd ?? "inherit", logFd ?? "inherit"],
    // Never time out the lock holder while Compose can still be running.
    timeout: logFd === undefined ? 600000 : 0,
  });
  const [code, signal] = await once(child, "close");
  if (code !== 0)
    throw Error(`${command} ${args[0]} failed (${signal ?? code})`);
}
const compose = (...args) => run("docker", [...composeArgs(project), ...args]);

async function startup(stage) {
  console.log(`Demo Compose ${stage} (output: ${log})`);
  const fd = openSync(log, "a", 0o600);
  try {
    await run(
      process.execPath,
      ["scripts/demo-startup.mjs", project, stage],
      fd,
    );
  } finally {
    closeSync(fd);
  }
}

async function cleanup() {
  if (existsSync(state)) {
    const context = runContext(project, daemon);
    if (context) env.DOCKER_CONTEXT = context;
  } else {
    // No guard means no proof that startup is finished. Only confirm an
    // already-clean run; never remove resources without its local record.
    if (
      daemonId() === daemon &&
      !query(
        "ps",
        "-aq",
        "--filter",
        `label=com.docker.compose.project=${project}`,
      ) &&
      !query(
        "volume",
        "ls",
        "-q",
        "--filter",
        `label=com.docker.compose.project=${project}`,
      ) &&
      !query(
        "network",
        "ls",
        "-q",
        "--filter",
        `label=com.docker.compose.project=${project}`,
      ) &&
      !query("image", "ls", "--quiet", image)
    )
      return;
    throw Error(
      "Cannot safely recover: use the original checkout, run record and Docker daemon.",
    );
  }
  if (daemonId() !== daemon)
    throw Error(
      "Switch back to the Docker daemon printed by the demo before cleanup.",
    );
  const errors = [];
  sealStartup(project);
  try {
    await compose("down", "--volumes");
  } catch (err) {
    errors.push(err);
  }
  try {
    if (query("image", "ls", "--quiet", image))
      await run("docker", ["image", "rm", image]);
  } catch (err) {
    errors.push(err);
  }
  if (errors.length)
    throw new AggregateError(
      errors,
      `Cleanup incomplete. On the original daemon, retry: ${recoveryCommand}`,
    );
  rmSync(state, { force: true });
  rmSync(log, { force: true });
}

const controller = new AbortController();
function interrupt(signal) {
  if (controller.signal.aborted) return;
  process.exitCode = signal === "SIGTERM" ? 143 : 130;
  controller.abort();
  console.error(
    "Cancellation requested. Waiting for the active operation, then cleaning up the demo.",
  );
}
for (const signal of [
  "SIGINT",
  "SIGTERM",
  ...(process.platform === "win32" ? ["SIGBREAK"] : []),
]) {
  process.on(signal, () => interrupt(signal));
}
async function demo() {
  const start = performance.now();
  const seconds = (from) => ((performance.now() - from) / 1000).toFixed(2);
  const port = createServer().listen(0, "127.0.0.1");
  await once(port, "listening");
  env.API_PORT = String(port.address().port);
  await new Promise((resolve) => port.close(resolve));
  env.BETTER_AUTH_URL = `http://127.0.0.1:${env.API_PORT}`;
  const body = JSON.parse(
    await readFile(
      new URL("../examples/order-created.json", import.meta.url),
      "utf8",
    ),
  );
  const { signal } = controller;
  signal.throwIfAborted();
  await run(process.execPath, ["--test", "examples/receiver.test.mjs"]);
  signal.throwIfAborted();
  await startup("build");
  signal.throwIfAborted();
  await startup("up");
  signal.throwIfAborted();
  console.log("Demo services ready.");
  await checkDelivery(env.BETTER_AUTH_URL, {
    body,
    signal,
    exercise: async (publish, verify) => {
      console.log(
        `Setup (build, startup and provisioning): ${seconds(start)} s`,
      );
      const sent = performance.now();
      await verify(await publish(randomUUID()));
      console.log(
        `Publish to observed receiver HTTP 200 (includes same-key retry and history lookup): ${seconds(sent)} s`,
      );
    },
  });
}
console.log(
  `Disposable project: ${project}\nRecovery command: ${recoveryCommand}`,
);
try {
  if (!recovery) await demo();
} catch (err) {
  if (!controller.signal.aborted) throw err;
} finally {
  await cleanup();
}
