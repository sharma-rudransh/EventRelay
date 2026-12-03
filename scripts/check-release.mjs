import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import { benchmark } from "./measure-deliveries.mjs";

const count = Number(process.argv[2] ?? 90);
assert.ok(
  Number.isInteger(count) && count >= 3 && count <= 10000,
  "Use 3 to 10000 events",
);
const project = "eventrelay-release-" + randomUUID();
const secret = () => randomBytes(32).toString("hex");
const env = {
  ...process.env,
  COMPOSE_PROJECT_NAME: project,
  EVENTRELAY_APP_IMAGE: project + ":local",
  COMPOSE_FILE: "compose.yaml",
  PGHOST: "127.0.0.1",
  PGUSER: "eventrelay",
  PGDATABASE: "eventrelay",
  PGPASSWORD: secret(),
  BETTER_AUTH_SECRET: secret(),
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
function compose(args, capture = false) {
  return execFileSync(
    "docker",
    ["compose", "-p", project, "--profile", "app", ...args],
    {
      env,
      encoding: "utf8",
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
      timeout: 600000,
    },
  )?.trim();
}
console.log("Release check using disposable Compose project", project);
try {
  compose(["up", "--build", "--wait", "--wait-timeout", "120"]);
  for (const path of [
    "/",
    "/licenses/ibm-plex-sans.txt",
    "/licenses/ibm-plex-mono.txt",
  ]) {
    const response = await fetch(env.BETTER_AUTH_URL + path, {
      headers: { Connection: "close" },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.match(body, path === "/" ? /EventRelay/ : /SIL OPEN FONT LICENSE/i);
  }
  const start = performance.now();
  execFileSync(
    process.execPath,
    ["scripts/check-delivery.mjs", "--check-worker-recovery"],
    { env, stdio: "inherit", timeout: 120000 },
  );
  console.log(
    "Recovery scenario including setup and the controlled outage (s):",
    ((performance.now() - start) / 1000).toFixed(2),
  );
  execFileSync(
    process.execPath,
    ["scripts/check-delivery.mjs", "--check-queue-progress"],
    {
      env,
      stdio: "inherit",
      timeout: 120000,
    },
  );
  compose(["up", "--no-deps", "--scale", "worker=3", "--wait", "worker"]);
  assert.equal(
    compose(["ps", "--status", "running", "-q", "worker"], true).split(/\s+/)
      .length,
    3,
  );
  await benchmark(env, count);
} finally {
  // The app image tag is unique to this run. Remove it after its containers.
  compose(["down", "--volumes"]);
  const imageId = execFileSync(
    "docker",
    ["image", "ls", "-q", env.EVENTRELAY_APP_IMAGE],
    { encoding: "utf8" },
  ).trim();
  if (imageId)
    execFileSync("docker", ["image", "rm", env.EVENTRELAY_APP_IMAGE], {
      stdio: "inherit",
    });
}
