import assert from "node:assert/strict";
import { tearDownReleaseProject } from "./check-worker-recovery.mjs";

// Both callers target this release run and use the real Docker mutex and DB.
export async function checkTeardownContention({ compose, worker }) {
  const databaseId = () =>
    compose(
      "exec",
      "-T",
      "db",
      "psql",
      "-U",
      process.env.PGUSER,
      "-d",
      process.env.PGDATABASE,
      "-Atc",
      "SELECT system_identifier FROM pg_control_system()",
    );
  const before = await databaseId();
  assert.match(before, /^\d+$/);
  await assert.rejects(
    tearDownReleaseProject(process.env, (args) => compose(...args)),
    (error) =>
      error.message.startsWith("Teardown skipped") &&
      /already in use/i.test(error.cause?.stderr),
  );
  assert.equal(
    await compose("ps", "--status", "running", "-q", "worker"),
    worker,
  );
  assert.equal(await databaseId(), before);
  // The caller's normal release by immutable ID also proves the lock survived.
  console.log("Contended teardown preserved the running worker and database.");
}
