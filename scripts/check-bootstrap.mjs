import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { bootstrap, prepareInstallation } from "./bootstrap.mjs";
import { checkDelivery } from "./delivery-fixture.mjs";
import { isolatedEnvironment } from "./fixture-environment.mjs";

// Never run setup or teardown against the developer's checkout or Compose project.
const project = `eventrelay-setup-${randomUUID()}`;
const root = join(import.meta.dirname, "..", "tmp", project);
const env = isolatedEnvironment();
const file = join(root, ".env");
const fingerprint = () =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
const run = (command, ...args) =>
  execFileSync(command, args, {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 180000,
  }).trim();
const docker = (...args) => run("docker", ...args);
const compose = (...args) =>
  docker("compose", "-p", project, "--profile", "app", ...args);
const sql = (query) =>
  compose("exec", "-T", "db", "psql", "-U", "eventrelay", "-Atc", query);
const counts = () =>
  sql('SELECT (SELECT count(*) FROM "user"), (SELECT count(*) FROM session)');

async function checkLostSession() {
  // Withhold stdin so the provisioner pauses after the empty-user check.
  const child = spawn(
    "docker",
    [
      "compose",
      "-p",
      project,
      "--profile",
      "app",
      "run",
      "--rm",
      "--no-deps",
      "-T",
      "api",
      "node",
      "apps/api/src/bootstrap-account.ts",
    ],
    { cwd: root, env, stdio: ["pipe", "ignore", "ignore"], timeout: 45000 },
  );
  const exited = once(child, "close");
  try {
    const deadline = Date.now() + 30000;
    while (
      sql(`SELECT pg_terminate_backend(pid, 3000) FROM pg_stat_activity
      WHERE usename = 'eventrelay_api' AND state = 'idle'
        AND query = 'SELECT 1 FROM "user" LIMIT 1'
        AND pid IN (SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted)`) !==
      "t"
    ) {
      assert.ok(
        child.exitCode === null && Date.now() < deadline,
        "No waiting provisioner",
      );
      await delay(250);
    }
    child.stdin.end(
      JSON.stringify({
        email: "interrupted@example.test",
        password: randomUUID(),
      }),
    );
    assert.equal((await exited)[0], 1);
    assert.equal(
      counts(),
      "0|0",
      "A disconnected provisioner must not write on a new connection",
    );
  } finally {
    child.stdin.destroy();
    await exited;
  }
}

async function checkClosed(origin) {
  const request = (path, options) =>
    fetch(origin + path, {
      signal: AbortSignal.timeout(5000),
      redirect: "error",
      ...options,
      // The next synchronous Compose operation can outlast HTTP keep-alive.
      headers: { ...options?.headers, connection: "close" },
    });
  assert.equal((await request("/ready")).status, 200);
  assert.equal((await request("/")).status, 200);
  assert.deepEqual(await (await request("/api/registration")).json(), {
    open: false,
  });
  const denied = await request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Blocked",
      email: "blocked@example.test",
      password: randomUUID(),
    }),
  });
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).code, "EMAIL_PASSWORD_SIGN_UP_DISABLED");
}

async function checkRestart(origin) {
  const id = compose("ps", "-q", "db");
  const inspect = (key) => docker("inspect", "--format", `{{.${key}}}`, id);
  assert.equal(inspect("HostConfig.RestartPolicy.Name"), "unless-stopped");
  const before = Number(inspect("RestartCount"));
  // PostgreSQL fast shutdown disconnects the worker and API pools. SIGTERM
  // waits for clients to leave, and `compose stop` disables automatic restart.
  compose("exec", "-T", "db", "sh", "-c", "kill -INT 1");
  const deadline = Date.now() + 60000;
  while (
    Number(inspect("RestartCount")) <= before ||
    inspect("State.Health.Status") !== "healthy"
  ) {
    assert.ok(
      Date.now() < deadline,
      "PostgreSQL did not restart automatically",
    );
    await delay(1000);
  }
  await checkClosed(origin);
}

async function smoke() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const apiPort = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const origin = `http://127.0.0.1:${apiPort}`;
  const options = { root, apiPort, pgPort: 0 };
  const credentials = { email: "first@example.test" };
  assert.ok(!existsSync(file) && !existsSync(join(root, "node_modules")));
  // Model two fresh checkouts that both saw no volumes before either claimed
  // the project. The losing checkout must never publish its credentials.
  const other = join(root, "competing", project);
  mkdirSync(join(other, "scripts"), { recursive: true });
  for (const path of [
    "compose.yaml",
    ".env.example",
    "scripts/bootstrap-env.ps1",
  ])
    copyFileSync(join(root, path), join(other, path));
  prepareInstallation(other, project, apiPort, 0);
  await assert.rejects(
    bootstrap({
      ...options,
      account: async () => {
        await assert.rejects(bootstrap(options), /bootstrap.lock/);
        await checkClosed(origin);
        throw Error("Interrupted before confirmation");
      },
    }),
    /Interrupted before confirmation/,
  );
  assert.equal(counts(), "0|0");
  await assert.rejects(
    bootstrap({ ...options, root: other }),
    /Another installation owns/,
  );
  assert.ok(!existsSync(join(other, ".env")));
  renameSync(join(other, ".env.bootstrap.pending"), join(other, ".env"));
  await assert.rejects(
    bootstrap({ ...options, root: other }),
    /Another installation owns/,
  );
  await checkLostSession();
  const original = fingerprint();
  if (process.platform === "win32") {
    // Check the OS result independently of the setup helper. Never put
    // credentials in a file that inherits permissions from the checkout.
    run(
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference = 'Stop'
       $acl = Get-Acl -LiteralPath .env
       $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
       $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
       if (-not $acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or
           $rules[0].IdentityReference -ne $user) { exit 1 }`,
    );
  }
  await bootstrap({
    ...options,
    account(password) {
      credentials.password = password;
      return credentials.email;
    },
  });
  assert.ok(
    credentials.password &&
      !readFileSync(file, "utf8").includes(credentials.password),
  );
  assert.equal(counts(), "1|0", "Setup should not create a session");
  await checkClosed(origin);
  await checkDelivery(origin, {
    credentials,
    exercise: async (publish, verify) => {
      const event = await publish();
      await verify(event);
      await checkRestart(origin);
      await verify(event);
      // Keep processing socket close events while the wrapper rebuilds.
      const windows = process.platform === "win32";
      const { stdout: output } = await promisify(execFile)(
        windows ? "powershell.exe" : "./bootstrap.sh",
        windows ? ["-NoProfile", "-File", ".\\bootstrap.ps1"] : [],
        { cwd: root, env, timeout: 180000 },
      );
      assert.ok(
        output.includes(origin) && !output.includes(credentials.password),
      );
      assert.equal(fingerprint(), original);
      await checkClosed(origin);
      await verify(event);
      await verify(await publish("after-restart"));
    },
  });
  assert.equal(counts(), "1|1");
  const login = await fetch(origin + "/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(credentials),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(login.status, 200);
  renameSync(file, file + ".saved");
  try {
    await assert.rejects(bootstrap(options), /existing installation volumes/);
    assert.ok(!existsSync(file));
  } finally {
    renameSync(file + ".saved", file);
  }
  writeFileSync(file, "\nEVENTRELAY_ALLOW_SIGNUP=true\n", { flag: "a" });
  const modified = fingerprint();
  await assert.rejects(bootstrap(options), /manual or modified/);
  assert.equal(fingerprint(), modified);
  console.log(
    "Verified interruption, closed registration, first sign-in, automatic DB restart, persistent rerun and delivery.",
  );
}

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
  .split("\0")
  .filter(Boolean);
try {
  for (const path of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(path, join(root, path));
  }
  await smoke();
} finally {
  if (existsSync(file)) {
    compose("down", "--volumes", "--remove-orphans");
    if (docker("image", "ls", "-q", `${project}-app:local`))
      docker("image", "rm", `${project}-app:local`);
  }
  rmSync(root, { recursive: true, force: true });
}
