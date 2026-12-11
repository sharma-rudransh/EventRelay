import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

// check-release has already started its disposable core stack with no retention password.
export async function checkRetentionLogin(compose) {
  const retention = (args, overrides) =>
    compose(["--profile", "retention", ...args], true, overrides);
  const sql = (statement) =>
    compose(
      [
        "exec",
        "-T",
        "db",
        "psql",
        "-XAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "eventrelay",
        "-d",
        "eventrelay",
        "-c",
        statement,
      ],
      true,
    );
  sql(`WITH org AS (INSERT INTO organizations(name) VALUES ('Retention fixture') RETURNING id)
    INSERT INTO events(organization_id,type,data,created_at,retention_check_at)
    SELECT id,'retention.fixture','{}',now()-interval '31 days',now() FROM org`);
  assert.throws(() =>
    retention(["up", "--wait", "--wait-timeout", "60", "retention"]),
  );
  assert.match(
    retention(["logs", "provision-retention"]),
    /Set RETENTION_DB_PASSWORD/,
  );
  const opts = { RETENTION_DB_PASSWORD: randomBytes(32).toString("hex") };
  retention(["run", "--rm", "--no-deps", "provision-retention"], opts);
  const preview = retention(
    [
      "run",
      "--rm",
      "--no-deps",
      "retention",
      "node",
      "packages/database/src/retention-cli.ts",
      "--preview",
    ],
    opts,
  );
  assert.deepEqual(JSON.parse(preview), {
    event: "retention_preview",
    examined: 1,
    eligible: 1,
    deleted: 0,
  });
  assert.equal(
    sql("SELECT count(*) FROM events WHERE type='retention.fixture'"),
    "1",
  );
  retention(["up", "--wait", "--wait-timeout", "60", "retention"], opts);
  const by = Date.now() + 15000;
  while (
    sql("SELECT count(*) FROM events WHERE type='retention.fixture'") !== "0"
  ) {
    assert.ok(
      Date.now() < by,
      "Scheduled retention did not remove its fixture",
    );
    await delay(200);
  }
  assert.match(retention(["logs", "retention"]), /"deleted":1/);
  // Verify a real DB login from the service's environment, not just the YAML.
  const identity = retention(
    [
      "exec",
      "-T",
      "retention",
      "node",
      "--input-type=module",
      "-e",
      `
    import {createPool} from './packages/database/src/pool.ts';
    const db=createPool();
    try {console.log((await db.query('SELECT current_user')).rows[0].current_user)}
    finally {await db.end()}`,
    ],
    opts,
  );
  assert.equal(identity, "eventrelay_retention");
  retention(["stop", "retention"], opts);
}
