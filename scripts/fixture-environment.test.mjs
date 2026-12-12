import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, copyFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixtureEnvironment } from "./fixture-environment.mjs";

test("disposable Compose services ignore host and env-file receiver settings", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "relay-config-"));
  try {
    await copyFile(
      new URL("../compose.yaml", import.meta.url),
      join(cwd, "compose.yaml"),
    );
    await writeFile(
      join(cwd, ".env"),
      "EVENTRELAY_RECEIVER_HOSTS=file.invalid\nAPI_PORT=3111\n",
    );
    const env = fixtureEnvironment({
      ...process.env,
      COMPOSE_ENV_FILES: ".env",
      EVENTRELAY_DELIVERY_HOSTS: "shell.invalid",
      EVENTRELAY_ENDPOINT_MASTER_KEYS: "dummy",
    });
    const { services } = JSON.parse(
      execFileSync(
        "docker",
        ["compose", "--profile", "app", "config", "--format", "json"],
        { cwd, env: { ...env, PGPASSWORD: "fixture" }, encoding: "utf8" },
      ),
    );
    assert.equal(services.api.ports[0].published, "3000");
    for (const { environment } of [services.api, services.worker]) {
      for (const name of [
        "EVENTRELAY_RECEIVER_HOSTS",
        "EVENTRELAY_DELIVERY_HOSTS",
        "EVENTRELAY_ENDPOINT_MASTER_KEYS",
      ])
        assert.ok(!environment[name], `${name} must be disabled`);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
