import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { checkDelivery } from "./delivery-fixture.mjs";

const args = process.argv.slice(2);
const recovery = args.length !== 0;
if (
  recovery &&
  !(
    args.length === 3 &&
    args[0] === "--cleanup" &&
    /^eventrelay-demo-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      args[1],
    )
  )
) {
  throw Error("Use the exact cleanup command printed by the demo.");
}
const project = recovery ? args[1] : `eventrelay-demo-${randomUUID()}`;
const image = `${project}:local`;
const secret = () => randomBytes(32).toString("hex");
const env = {
  ...process.env,
  COMPOSE_DISABLE_ENV_FILE: "1",
  EVENTRELAY_APP_IMAGE: image,
  PGPORT: "0",
  PGDATABASE: "eventrelay",
  PGUSER: "eventrelay",
  PGPASSWORD: secret(),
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
const daemonId = () => query("info", "--format", "{{.ID}}");
const daemon = recovery ? args[2] : daemonId();
if (!daemon || !/^[a-zA-Z0-9:-]+$/.test(daemon))
  throw Error("Missing or invalid Docker daemon ID");
const recoveryCommand = `node scripts/quickstart.mjs --cleanup ${project} ${daemon}`;

// Let the active Compose operation settle before down. A second terminal
// signal must not kill down or race an unfinished up against it.
async function run(command, args) {
  const child = spawn(command, args, {
    env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 600000,
  });
  const [code, signal] = await once(child, "close");
  if (code !== 0)
    throw Error(`${command} ${args[0]} failed (${signal ?? code})`);
}
const compose = (...args) =>
  run("docker", [
    "compose",
    "-f",
    "compose.yaml",
    "-p",
    project,
    "--profile",
    "app",
    ...args,
  ]);

async function cleanup() {
  if (daemonId() !== daemon)
    throw Error(
      "Switch back to the Docker daemon printed by the demo before cleanup.",
    );
  const errors = [];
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
  await compose("build", "migrate");
  signal.throwIfAborted();
  await compose("up", "--wait", "--wait-timeout", "120", "api", "worker");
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
