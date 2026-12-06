import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { checkDelivery } from "./delivery-fixture.mjs";

const start = performance.now();
const seconds = (from) => ((performance.now() - from) / 1000).toFixed(2);
const project = `eventrelay-demo-${randomUUID()}`;
const image = `${project}:local`;
const secret = () => randomBytes(32).toString("hex");
// Better Auth needs its loopback origin before Compose starts the API.
const port = createServer().listen(0, "127.0.0.1");
await once(port, "listening");
const apiPort = String(port.address().port);
await new Promise((resolve) => port.close(resolve));
const origin = `http://127.0.0.1:${apiPort}`;
const env = {
  ...process.env,
  COMPOSE_DISABLE_ENV_FILE: "1",
  EVENTRELAY_APP_IMAGE: image,
  API_PORT: apiPort,
  PGPORT: "0",
  PGDATABASE: "eventrelay",
  PGUSER: "eventrelay",
  PGPASSWORD: secret(),
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: secret(),
  EVENTRELAY_ALLOW_SIGNUP: "true",
  WEBHOOK_SIGNING_KEY: secret(),
};
function compose(...args) {
  execFileSync(
    "docker",
    [
      "compose",
      "-f",
      "compose.yaml",
      "-p",
      project,
      "--profile",
      "app",
      ...args,
    ],
    { env, stdio: "inherit", timeout: 600000 },
  );
}
const body = JSON.parse(
  await readFile(
    new URL("../examples/order-created.json", import.meta.url),
    "utf8",
  ),
);
console.log(`Starting disposable demo: ${project}`);
execFileSync(process.execPath, ["--test", "examples/receiver.test.mjs"], {
  stdio: "inherit",
});
compose("build", "migrate");
try {
  compose("up", "--wait", "--wait-timeout", "120", "api", "worker");
  await checkDelivery(origin, {
    body,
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
} finally {
  compose("down", "--volumes");
  execFileSync("docker", ["image", "rm", image], {
    stdio: "inherit",
    timeout: 30000,
  });
}
