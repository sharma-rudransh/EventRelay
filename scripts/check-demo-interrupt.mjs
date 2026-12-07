// Linux CI: interrupt the real CLI after its project is healthy. The Windows
// equivalent uses a console control event; child.kill("SIGINT") is a hard kill there.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

const child = spawn(process.execPath, ["scripts/quickstart.mjs"], {
  stdio: ["ignore", "pipe", "inherit"],
});
let project;
let interrupted = false;
createInterface({ input: child.stdout }).on("line", (line) => {
  console.log(line);
  if (line.startsWith("Disposable project: ")) project = line.split(" ")[2];
  if (line === "Demo services ready.") interrupted = child.kill("SIGINT");
});
const [code] = await once(child, "close");
assert.ok(interrupted, "Demo did not reach the cancellation point");
assert.equal(code, 130);
assert.match(project, /^eventrelay-demo-[0-9a-f-]{36}$/);
const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 15000 }).trim();
const filter = `label=com.docker.compose.project=${project}`;
assert.equal(docker("ps", "-aq", "--filter", filter), "");
assert.equal(docker("volume", "ls", "-q", "--filter", filter), "");
assert.equal(docker("network", "ls", "-q", "--filter", filter), "");
assert.equal(docker("image", "ls", "-q", `${project}:local`), "");
console.log("Interrupted demo removed its project and image.");
