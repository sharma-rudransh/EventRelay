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
    ...(commit === dashboard ? ["dashboard"] : ["deliveries"]),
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
  const old = await version(previous);
  const next = await version(dashboard);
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
  assert.equal((await old.migrate(source)).length, 6);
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
