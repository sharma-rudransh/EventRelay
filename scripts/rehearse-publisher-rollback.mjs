import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";

const root = fileURLToPath(new URL("../", import.meta.url));
const previous = "96a2a7923eec15148776fa20a5f62f6174ecd2f5";
const dashboard = "17e4f29c09c22a9b9bcdb17bbd98e7209a66485f";
const endpointUpgrade = process.argv.includes("--endpoints");
const quickstart = "1a1b413";
const scratch = await mkdtemp(join(tmpdir(), "eventrelay-rollback-"));
const password = randomBytes(32).toString("hex");
let container;
const pools = [];
const docker = (...args) =>
  execFileSync("docker", args, {
    timeout: 30000,
    encoding: "utf8",
    env: { ...process.env, POSTGRES_PASSWORD: password },
  }).trim();
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" });

async function version(commit) {
  const base = join(scratch, commit);
  const migrations = "packages/database/migrations";
  const modules = [
    "admission",
    "ingestion",
    "migrate",
    ...(commit === dashboard
      ? ["dashboard"]
      : commit === quickstart
        ? ["deliveries", "dashboard"]
        : ["deliveries"]),
  ];
  for (const folder of ["src", "migrations"])
    await mkdir(join(base, folder), { recursive: true });
  const files = git("ls-tree", "--name-only", `${commit}:${migrations}`)
    .trim()
    .split(/\r?\n/);
  for (const file of files)
    await writeFile(
      join(base, "migrations", file),
      git("show", `${commit}:${migrations}/${file}`),
    );
  await writeFile(join(base, "package.json"), '{"type":"module"}');
  for (const name of modules)
    await writeFile(
      join(base, "src", `${name}.ts`),
      git("show", `${commit}:packages/database/src/${name}.ts`),
    );
  return Object.assign(
    {},
    ...(await Promise.all(
      modules.map(
        (name) => import(pathToFileURL(join(base, "src", `${name}.ts`)).href),
      ),
    )),
  );
}

async function snapshot(db) {
  const state = {};
  for (const table of [
    "schema_migrations",
    "events",
    "endpoints",
    "deliveries",
    "delivery_attempts",
  ]) {
    state[table] = (
      await db.query(
        `SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)`,
      )
    ).rows;
  }
  return state;
}

try {
  const old = await version(endpointUpgrade ? quickstart : previous);
  const next = endpointUpgrade
    ? {
        ...(await import("../packages/database/src/migrate.ts")),
        ...(await import("../packages/database/src/ingestion.ts")),
        ...(await import("../packages/database/src/dashboard.ts")),
        ...(await import("../packages/database/src/endpoints.ts")),
      }
    : await version(dashboard);
  container = docker(
    "run",
    "--rm",
    "--detach",
    "--pull=never",
    "--publish",
    "127.0.0.1::5432",
    "--env",
    "POSTGRES_PASSWORD",
    "postgres:18",
  );
  assert.match(container, /^[0-9a-f]{64}$/);
  console.log("Disposable PostgreSQL container:", container);
  const port = /^127\.0\.0\.1:(\d+)$/.exec(
    docker("port", container, "5432/tcp"),
  )?.[1];
  assert.ok(port);
  const deadline = Date.now() + 45000;
  for (;;) {
    try {
      docker(
        "exec",
        container,
        "pg_isready",
        "-q",
        "-h",
        "127.0.0.1",
        "-U",
        "postgres",
      );
      break;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    await delay(250);
  }
  function pool(database) {
    const db = new Pool({
      host: "127.0.0.1",
      port: Number(port),
      user: "postgres",
      password,
      database,
      ssl: false,
      max: 2,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
    });
    pools.push(db);
    return db;
  }
  function pg(tool, ...args) {
    return docker("exec", container, tool, "-U", "postgres", ...args);
  }
  pg("createdb", "source");
  const source = pool("source");
  assert.equal((await old.migrate(source)).length, endpointUpgrade ? 11 : 6);
  const org = randomUUID();
  const owner = randomUUID();
  await source.query(
    "INSERT INTO organizations(id,name) VALUES ($1,'Fixture')",
    [org],
  );
  await source.query(
    `INSERT INTO "user"(id,name,email,"emailVerified") VALUES ($1,'Owner','fixture@example.invalid',false)`,
    [owner],
  );
  await source.query("INSERT INTO memberships VALUES ($1,$2,'owner')", [
    org,
    owner,
  ]);
  const type = "demo.created";
  const paused = (await old.subscribeEndpoint(source, org, owner, type)).id;
  const active = (await old.subscribeEndpoint(source, org, owner, type)).id;
  const body = { probe: 1 };
  const event = await old.publishEvent(source, org, "before", type, body);
  assert.equal(event.status, 202);
  const claim = await old.claimDelivery(source);
  assert.equal(claim.event_id, event.id);
  await old.finishDelivery(source, claim, 200);
  if (endpointUpgrade) {
    // A paused subscription and an in-progress retry both predate the backup.
    assert.equal(
      await old.setEndpointEnabled(source, org, owner, paused, false),
      true,
    );
    const retry = await old.claimDelivery(source);
    assert.ok(await old.finishDelivery(source, retry, 503, false, "900"));
    const third = await old.subscribeEndpoint(source, org, owner, type);
    assert.ok(third.id);
    const queued = await old.publishEvent(source, org, "queued", type, {});
    assert.equal(queued.status, 202);
    const before = await snapshot(source);
    pg("pg_dump", "-Fc", "-f", "/tmp/before.dump", "source");
    assert.deepEqual(await next.migrate(source), [
      "012_endpoint_subscriptions.sql",
      "013_receiver_proofs.sql",
      "014_endpoint_signing_keys.sql",
      "015_endpoint_key_rotations.sql",
      "016_verified_delivery.sql",
      "017_membership_audit.sql",
      "018_membership_version.sql",
      "019_key_requests.sql",
      "020_event_retention.sql",
      "021_recent_attempts.sql",
      "022_worker_login.sql",
      "023_api_login.sql",
      "024_retention_login.sql",
      "025_session_lifetime.sql",
      "026_key_inventory.sql",
      "027_creation_intents.sql",
    ]);
    const fanout = async (db, id) =>
      (
        await db.query(
          "SELECT endpoint_id FROM deliveries WHERE event_id=$1 ORDER BY endpoint_id",
          [id],
        )
      ).rows.map((row) => row.endpoint_id);
    assert.equal(
      (
        await source.query(
          "SELECT count(*)::int AS due FROM events WHERE retention_check_at < now() + interval '719 hours'",
        )
      ).rows[0].due,
      0,
    );
    const expected = await fanout(source, queued.id);
    assert.deepEqual(expected, [active, third.id].sort());
    assert.deepEqual(
      await fanout(
        source,
        (await next.publishEvent(source, org, "after", type, {})).id,
      ),
      expected,
    );
    const migrated = (await snapshot(source)).deliveries
      .map(({ row }) => row)
      .filter((row) => before.deliveries.some((d) => d.row.id === row.id));
    assert.equal(migrated.length, before.deliveries.length);
    for (const { row } of before.deliveries) {
      const {
        destination_revision,
        stop_after_attempt,
        state_changed_at,
        retention_lock,
        ...legacy
      } = migrated.find((d) => d.id === row.id);
      assert.ok(Date.parse(state_changed_at));
      assert.equal(retention_lock, true);
      assert.equal(destination_revision, 1);
      assert.equal(stop_after_attempt, false);
      assert.deepEqual(legacy, row);
    }
    assert.deepEqual(
      (await snapshot(source)).delivery_attempts.map(({ row }) => {
        const { signing_revision, ...legacy } = row;
        assert.equal(signing_revision, null);
        return { row: legacy };
      }),
      before.delivery_attempts,
    );
    pg("createdb", "restored");
    pg(
      "pg_restore",
      "--exit-on-error",
      "--single-transaction",
      "-d",
      "restored",
      "/tmp/before.dump",
    );
    const restored = pool("restored");
    assert.deepEqual(await old.migrate(restored), []);
    assert.deepEqual(await snapshot(restored), before);
    assert.deepEqual(
      await old.publishEvent(restored, org, "queued", type, {}),
      { status: 200, id: queued.id },
    );
    assert.deepEqual(
      await fanout(
        restored,
        (await old.publishEvent(restored, org, "rollback", type, {})).id,
      ),
      expected,
    );
    // Only explicit DB calls run in this drill; neither restore sends HTTP.
    const receipt = await next.retireEndpoint(source, org, owner, third.id);
    const canceled = receipt.canceled.map(({ id }) => id);
    const canceledAtBackup = receipt.canceled.find(
      ({ event }) => event === queued.id,
    );
    assert.ok(canceledAtBackup);
    assert.ok(
      await old.setEndpointEnabled(restored, org, owner, third.id, false),
    );
    const oldClaims = [];
    for (let job; (job = await old.claimDelivery(restored));) {
      oldClaims.push(job.id);
      assert.ok(await old.finishDelivery(restored, job, 200));
    }
    assert.ok(
      oldClaims.includes(canceledAtBackup.id),
      "011 can still claim the subsequently canceled delivery despite the pause",
    );

    pg("pg_dump", "-Fc", "-f", "/tmp/retired.dump", "source");
    pg("createdb", "preserved");
    pg(
      "pg_restore",
      "--exit-on-error",
      "--single-transaction",
      "-d",
      "preserved",
      "/tmp/retired.dump",
    );
    const preserved = pool("preserved");
    assert.deepEqual(await next.migrate(preserved), []);
    assert.deepEqual(
      (await next.endpointDetail(preserved, org, owner, third.id)).receipt,
      receipt,
    );
    const checked = await preserved.query(
      "SELECT id,state FROM deliveries WHERE id=ANY($1::uuid[])",
      [canceled],
    );
    assert.equal(checked.rowCount, canceled.length);
    assert.ok(checked.rows.every((row) => row.state === "canceled"));
    assert.deepEqual(
      await fanout(
        preserved,
        (await next.publishEvent(preserved, org, "recovered", type, {})).id,
      ),
      [active],
    );
    console.log(
      "011 backup restored with identical ledger, endpoints, attempts and deliveries; legacy and migrated publishers matched the same two active endpoint IDs.",
    );
    console.log(
      "Paused 011 restore still claimed a canceled ID; post-retirement 012 restore preserved every canceled ID in terminal state, its receipt, and the remaining active route.",
    );

    // A publish after retired.dump exists only on the source. Hold retention
    // through rollback, even if the delivery has already aged past 30 days.
    const { claimDelivery, finishDelivery } =
      await import("../packages/database/src/deliveries.ts");
    const { retentionBatch } =
      await import("../packages/database/src/retention.ts");
    const key = "after-rollback-snapshot";
    const later = await next.publishEvent(source, org, key, type, body);
    assert.equal(later.status, 202);
    for (let job; (job = await claimDelivery(source));)
      assert.ok(await finishDelivery(source, job, 200));
    const evidence = (db) =>
      db.query(
        `SELECT e.id, d.id AS delivery, a.http_status FROM events e
       JOIN deliveries d ON d.event_id=e.id JOIN delivery_attempts a ON a.delivery_id=d.id
       WHERE e.organization_id=$1 AND e.idempotency_key=$2`,
        [org, key],
      );
    const sent = await evidence(source);
    assert.equal(sent.rowCount, 1);
    assert.equal(sent.rows[0].id, later.id);
    assert.equal(sent.rows[0].http_status, 200);
    assert.equal((await evidence(preserved)).rowCount, 0);
    await source.query(
      "UPDATE events SET created_at=now()-interval '31 days', retention_check_at=now() WHERE id=$1",
      [later.id],
    );
    await source.query(
      "UPDATE deliveries SET state_changed_at=now()-interval '31 days' WHERE event_id=$1",
      [later.id],
    );
    assert.equal((await retentionBatch(source, "preview")).eligible, 1);
    assert.deepEqual((await evidence(source)).rows, sent.rows);
    // Close the window. Once cleanup runs, an empty comparison no longer
    // proves that no work occurred between the snapshot and the rollback.
    assert.equal((await retentionBatch(source, "apply")).deleted, 1);
    assert.equal((await evidence(source)).rowCount, 0);
    assert.equal((await evidence(preserved)).rowCount, 0);
    console.log(
      "Holding retention preserved the post-snapshot publish key, delivery ID and recorded 200 for reconciliation. After cleanup neither database contained that evidence.",
    );
  } else {
    const before = await snapshot(source);
    assert.equal(before.deliveries.length, 2);
    assert.equal(before.delivery_attempts.length, 1);
    assert.equal(before.delivery_attempts[0].row.http_status, 200);
    // No app listener or worker process: only explicit calls below can publish
    // or claim. Keep the source intact and restore into a different empty DB.
    pg("pg_dump", "-Fc", "-f", "/tmp/before.dump", "source");
    assert.deepEqual(await next.migrate(source), ["007_dashboard.sql"]);
    assert.equal(
      await next.setEndpointEnabled(source, org, owner, paused, false),
      true,
    );
    const pauses = (
      await source.query(
        "SELECT organization_id,id FROM endpoints WHERE NOT enabled",
      )
    ).rows;
    assert.deepEqual(pauses, [{ organization_id: org, id: paused }]);

    pg("createdb", "restored");
    pg(
      "pg_restore",
      "--exit-on-error",
      "--single-transaction",
      "-d",
      "restored",
      "/tmp/before.dump",
    );
    const restored = pool("restored");
    assert.deepEqual(await old.migrate(restored), []);
    assert.deepEqual(await snapshot(restored), before);
    console.log(
      "006 restore matched the ledger, endpoints, event, both deliveries and attempt history.",
    );
    assert.deepEqual(await next.migrate(restored), ["007_dashboard.sql"]);
    assert.deepEqual(
      (
        await restored.query("SELECT enabled FROM endpoints WHERE id=$1", [
          paused,
        ])
      ).rows,
      [{ enabled: true }],
    );
    for (const ep of pauses)
      assert.equal(
        await next.setEndpointEnabled(
          restored,
          ep.organization_id,
          owner,
          ep.id,
          false,
        ),
        true,
      );
    assert.deepEqual(
      await next.publishEvent(restored, org, "before", type, body),
      { status: 200, id: event.id },
    );
    const fresh = await next.publishEvent(restored, org, "after", type, body);
    assert.equal(fresh.status, 202);
    assert.deepEqual(
      (
        await restored.query(
          "SELECT endpoint_id FROM deliveries WHERE event_id=$1",
          [fresh.id],
        )
      ).rows,
      [{ endpoint_id: active }],
    );
    const after = await snapshot(restored);
    assert.deepEqual(
      after.deliveries.filter((d) => d.row.event_id === event.id),
      before.deliveries,
    );
    assert.deepEqual(after.delivery_attempts, before.delivery_attempts);
    console.log(
      "007 pause reapplied; original key returned its event, new publish queued only the enabled endpoint.",
    );
  }
} finally {
  try {
    await Promise.all(pools.map((db) => db.end()));
  } finally {
    try {
      if (container) docker("rm", "--force", "--volumes", container);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
