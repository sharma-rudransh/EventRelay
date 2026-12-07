// Kill only the disposable CLI, not its detached Compose launcher. Start
// recovery as soon as Docker creates a container, before services are healthy.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 15000 }).trim();
const child = spawn(process.execPath, ["scripts/quickstart.mjs"], {
  stdio: ["ignore", "pipe", "inherit"],
});
const exited = once(child, "exit");
let recovery, filter, project;
try {
  for await (const line of createInterface({ input: child.stdout })) {
    console.log(line);
    if (line.startsWith("Recovery command: node ")) {
      recovery = line.slice("Recovery command: node ".length).split(" ");
      project = recovery[2];
      filter = `label=com.docker.compose.project=${project}`;
    }
    if (!line.startsWith("Demo Compose up ")) continue;
    assert.ok(recovery);
    const deadline = Date.now() + 30000;
    while (!docker("ps", "-aq", "--filter", filter)) {
      assert.ok(
        Date.now() < deadline,
        "No demo container created during startup",
      );
      await delay(100);
    }
    assert.ok(child.kill("SIGKILL"));
    break;
  }
  await exited;
  assert.ok(child.killed, "Startup was not interrupted");
  // A new terminal can have a different active context. A named-context run
  // must use the recorded context rather than this deliberately invalid one.
  const env = { ...process.env };
  if (env.DOCKER_CONTEXT || !env.DOCKER_HOST)
    env.DOCKER_CONTEXT = "eventrelay-missing-test-context";
  execFileSync(process.execPath, recovery, {
    stdio: "inherit",
    env,
    timeout: 210000,
  });
  assert.equal(docker("ps", "-aq", "--filter", filter), "");
  assert.equal(docker("volume", "ls", "-q", "--filter", filter), "");
  assert.equal(docker("network", "ls", "-q", "--filter", filter), "");
  assert.equal(docker("image", "ls", "-q", `${project}:local`), "");
  console.log("Immediate recovery after parent loss left no demo resources.");
} finally {
  if (child.exitCode === null && child.signalCode === null)
    child.kill("SIGKILL");
  if (recovery)
    execFileSync(process.execPath, recovery, {
      stdio: "inherit",
      timeout: 210000,
    });
}
