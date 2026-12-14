import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { isolatedEnvironment } from "./fixture-environment.mjs";

// Check before using import.meta.main or dirname, absent on older Node releases.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major !== 24 || minor < 20) {
  console.error("Use Node.js 24.20+ (24.x).");
  process.exit(1);
}

const secretNames = [
  "PGPASSWORD",
  "API_DB_PASSWORD",
  "WORKER_DB_PASSWORD",
  "QUEUE_MONITOR_PASSWORD",
  "BETTER_AUTH_SECRET",
  "WEBHOOK_SIGNING_KEY",
];

// Detect operator edits, not malicious changes. Never overwrite a manual file.
function seal(text) {
  return `# EventRelay bootstrap ${createHash("sha256").update(text).digest("hex")}\n${text}`;
}

function windowsEnvironment(root, pending, input) {
  const result = spawnSync(
    join(
      process.env.SystemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(root, "scripts", "bootstrap-env.ps1"),
      ...(pending ? ["-Pending"] : []),
      ...(input === undefined ? ["-Check"] : []),
    ],
    { cwd: root, input, timeout: 15000 },
  );
  if (result.status !== 0 || result.error)
    throw Error(
      "Cannot ensure a private .env. Check Windows PowerShell and file permissions. See docs/account-recovery.md.",
    );
}

function configuration(template, project, apiPort, pgPort) {
  let text = template
    .replaceAll("\r\n", "\n")
    .replace(/^PGPORT=.*$/m, `PGPORT=${pgPort}`)
    .replace(
      /^BETTER_AUTH_URL=.*$/m,
      `BETTER_AUTH_URL=http://127.0.0.1:${apiPort}`,
    );
  for (const key of secretNames) {
    const pattern = new RegExp(`^${key}=.*$`, "m");
    if (!pattern.test(text)) throw Error("Incomplete .env.example");
    text = text.replace(pattern, `${key}=${randomBytes(32).toString("hex")}`);
  }
  return seal(
    `${text}\nAPI_PORT=${apiPort}\nCOMPOSE_PROJECT_NAME=${project}\nEVENTRELAY_APP_IMAGE=${project}-app:local\n`,
  );
}

export function prepareInstallation(root, project, apiPort, pgPort) {
  const template = readFileSync(join(root, ".env.example"), "utf8");
  const contents = configuration(template, project, apiPort, pgPort);
  if (process.platform === "win32") windowsEnvironment(root, true, contents);
  else
    writeFileSync(join(root, ".env.bootstrap.pending"), contents, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
}

async function promptAccount(password) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw Error(
      "Run setup in a private interactive terminal to create the first account.",
    );
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const cancel = new AbortController();
  terminal.on("SIGINT", () => cancel.abort());
  terminal.on("close", () => cancel.abort());
  const ask = (message) =>
    terminal.question(message, { signal: cancel.signal });
  try {
    const email = (await ask("First account email: ")).trim();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw Error("Enter a valid email address. Run setup again.");
    console.log(
      "Save this password now. It cannot be displayed again or reset by email.",
    );
    console.log(password);
    if ((await ask("Type saved to create the account: ")).trim() !== "saved")
      throw Error("Account creation cancelled. Run setup again when ready.");
    return email;
  } finally {
    terminal.close();
  }
}

// The smoke check supplies an isolated checkout, ports and an in-memory prompt.
export async function bootstrap({
  root = join(import.meta.dirname, ".."),
  apiPort = 3000,
  pgPort = 55432,
  account = promptAccount,
} = {}) {
  const env = isolatedEnvironment();
  const file = join(root, ".env");
  const pending = file + ".bootstrap.pending";
  const lock = file + ".bootstrap.lock";
  function docker(args, failure, input, timeout = 30000) {
    const result = spawnSync("docker", args, {
      cwd: root,
      env,
      input,
      timeout,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    // Never forward raw Compose output, resolved configuration or stdin.
    if (result.error?.code === "ETIMEDOUT")
      throw Error(`Docker timed out. ${failure}`);
    if (result.status !== 0 || result.error) {
      if (
        /npm error (code )?(ECONNRESET|ETIMEDOUT|EAI_AGAIN)/i.test(
          result.stderr,
        )
      )
        throw Error(
          "Dependency download failed. Check registry connectivity and rerun setup.",
        );
      throw Error(failure);
    }
    return result.stdout.trim();
  }
  const compose = [
    "compose",
    "-f",
    "compose.yaml",
    "--profile",
    "app",
    "--env-file",
  ];
  const config = (path) =>
    JSON.parse(
      docker(
        [...compose, path, "config", "--format", "json"],
        "Check Docker Compose and the installation configuration.",
      ),
    );

  docker(
    ["info", "--format", "{{.ID}}"],
    "Start Docker and check that the daemon is available.",
  );
  try {
    mkdirSync(lock);
  } catch {
    throw Error(
      "Cannot acquire .env.bootstrap.lock. Check for another setup process and directory permissions.",
    );
  }
  try {
    const defaults = config(".env.example");
    const project = defaults.name;
    const installing = !existsSync(file);
    if (installing && !existsSync(pending)) {
      const volumes = docker(
        ["volume", "ls", "--format", "{{.Name}}"],
        "Cannot check existing Docker volumes.",
      ).split(/\r?\n/);
      if (
        Object.values(defaults.volumes).some(({ name }) =>
          volumes.includes(name),
        )
      )
        throw Error(
          "Found existing installation volumes. Recover the original .env before starting.",
        );
      prepareInstallation(root, project, apiPort, pgPort);
    }
    const source = installing ? pending : file;
    const text = readFileSync(source, "utf8").replaceAll("\r\n", "\n");
    if (text !== seal(text.slice(text.indexOf("\n") + 1)))
      throw Error(
        installing
          ? "Incomplete pending setup. See docs/account-recovery.md before retrying."
          : "Existing .env is manual or modified. Follow the manual Compose instructions in README.md.",
      );
    if (process.platform === "win32") windowsEnvironment(root, installing);
    const { name, services, volumes } = config(source);
    const api = services.api.environment;
    if (
      name !== project ||
      api.EVENTRELAY_ALLOW_SIGNUP !== "false" ||
      api.BETTER_AUTH_URL !==
        `http://127.0.0.1:${services.api.ports[0].published}`
    )
      throw Error(
        "Expected the original local project with registration closed. Check README.md.",
      );

    // Docker atomically creates a named volume or returns the existing one
    // without changing its labels. Only the first configuration may start
    // Compose, even when two checkouts pass the preliminary volume check.
    const volume = volumes["postgres-data"].name;
    const label = "io.eventrelay.bootstrap";
    const fingerprint = createHash("sha256").update(text).digest("hex");
    if (installing)
      docker(
        [
          "volume",
          "create",
          "--label",
          `com.docker.compose.project=${project}`,
          "--label",
          "com.docker.compose.volume=postgres-data",
          "--label",
          `${label}=${fingerprint}`,
          volume,
        ],
        "Could not reserve the PostgreSQL volume. Retry with the same checkout.",
      );
    const labels = JSON.parse(
      docker(
        ["volume", "inspect", "--format", "{{json .Labels}}", volume],
        "PostgreSQL volume unavailable. Check the original Docker daemon and installation.",
      ),
    );
    if (labels?.[label] !== fingerprint)
      throw Error(
        "Another installation owns the PostgreSQL volume. Use the original checkout and configuration.",
      );
    if (installing) {
      // Publish the already private file without overwriting a concurrent .env.
      linkSync(pending, file);
      unlinkSync(pending);
      console.log(
        "Created private .env. Keep a secure backup with your installation data.",
      );
    }

    const run = (args, message, input, timeout) =>
      docker([...compose, ".env", ...args], message, input, timeout);
    const wait = ["up", "--wait", "--wait-timeout", "120"];
    console.log(
      "Building and starting PostgreSQL, API, worker and receiver...",
    );
    run(
      [...wait, "--build", "api", "worker"],
      "Core startup failed. Check Docker build access, free ports and docker compose --profile app ps -a.",
      undefined,
      900000,
    );
    const setup = [
      "run",
      "--rm",
      "--no-deps",
      "-T",
      "api",
      "node",
      "apps/api/src/bootstrap-account.ts",
    ];
    const state = run(
      [...setup, "--check"],
      "Could not check for an existing account.",
    );
    if (state === "empty") {
      const password = randomBytes(24).toString("base64url");
      const email = await account(password);
      const result = run(
        setup,
        "Could not confirm account creation. Keep the saved password, check your email format and rerun setup.",
        JSON.stringify({ email, password }),
      );
      if (result !== "created")
        throw Error(
          "Account creation unconfirmed. Retain the password and rerun setup.",
        );
      console.log("First account created.");
    } else if (state !== "existing")
      throw Error("Unexpected account check result.");
    console.log("Starting queue monitor...");
    run(
      [...wait, "queue-monitor"],
      "Check docker compose logs provision-monitor and rerun setup.",
      undefined,
      180000,
    );
    const ready = await fetch(`${api.BETTER_AUTH_URL}/ready`, {
      signal: AbortSignal.timeout(5000),
      redirect: "error",
      headers: { connection: "close" },
    }).catch(() => null);
    if (!ready?.ok || (await ready.json()).status !== "ready")
      throw Error(
        "API readiness check failed. Check the local Docker port and retry.",
      );
    console.log(`EventRelay ready. Sign in at ${api.BETTER_AUTH_URL}`);
  } finally {
    rmdirSync(lock);
  }
}

if (import.meta.main) {
  try {
    await bootstrap();
  } catch (error) {
    console.error(
      error.name === "AbortError" ? "Setup cancelled." : error.message,
    );
    process.exitCode = 1;
  }
}
