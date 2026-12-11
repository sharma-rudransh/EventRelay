// Run by check:release inside a disposable Linux container so SIGTERM has
// its production semantics even when the development host is Windows.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "../packages/database/src/pool.ts";
import { migrate } from "../packages/database/src/migrate.ts";
import {
  mockEndpoint,
  publishEvent,
} from "../packages/database/src/ingestion.ts";

const graceMs = Number(process.argv[2]) * 1000;
assert.ok(graceMs > 0 && graceMs <= 60000);
const schema = "worker_drain_" + randomUUID().replaceAll("-", "");
process.env.PGOPTIONS = `-c search_path=${schema} -c statement_timeout=5s`;
const db = createPool();
// This isolated schema fixture uses the migrator to seed/lock its own tables.
// Its synthetic receiver and child worker do not use the installation's key.
process.env.WEBHOOK_SIGNING_KEY = randomBytes(32).toString("hex");
const org = randomUUID();
let sends = 0;
const receiver = createServer((req, res) => {
  req.resume();
  if (req.url === "/ready/signing") res.writeHead(204).end();
  else sends++; // The test releases this response once it owns the row lock.
});

async function checkDrain(persistent) {
  sends = 0;
  const event = await publishEvent(db, org, randomUUID(), "test", {});
  const holder = await db.connect();
  let child;
  let exit;
  try {
    // Ignore the signing probe; observe the actual delivery before locking.
    const incoming = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("No webhook received")),
        10000,
      );
      function accept(req, res) {
        if (req.url !== "/webhooks") return;
        clearTimeout(timer);
        receiver.off("request", accept);
        resolve(res);
      }
      receiver.on("request", accept);
    });
    child = spawn(process.execPath, ["apps/worker/src/server.ts"], {
      env: { ...process.env, EVENTRELAY_COMPOSE: "0" },
      stdio: ["ignore", "inherit", "inherit"],
    });
    exit = once(child, "exit");
    const response = await incoming;
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM deliveries WHERE event_id=$1 FOR UPDATE",
      [event.id],
    );
    response.writeHead(204).end();
    const by = performance.now() + 5000;
    while (
      !(
        await holder.query(
          "SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND query LIKE 'WITH owned%'",
        )
      ).rowCount
    ) {
      assert.ok(
        performance.now() < by,
        "Worker never waited on the completion lock",
      );
      await holder.query("SELECT pg_stat_clear_snapshot()");
      await delay(25);
    }
    const queued = await publishEvent(db, org, randomUUID(), "test", {});
    const start = performance.now();
    assert.ok(child.kill("SIGTERM"));
    // Model Docker's actual kill deadline, read from the worker container.
    const kill = setTimeout(() => child.kill("SIGKILL"), graceMs);
    try {
      if (!persistent) {
        // Longer than Compose's previous default ten-second grace period.
        await delay(11500);
        await holder.query("COMMIT");
      }
      assert.deepEqual(
        await exit,
        [0, null],
        "Expected graceful exit before Docker's kill deadline",
      );
    } finally {
      clearTimeout(kill);
    }
    const elapsed = performance.now() - start;
    assert.ok(elapsed < graceMs);
    await holder.query("ROLLBACK");
    assert.equal(sends, 1);
    const { rows } = await db.query(
      `SELECT d.state, a.number, a.outcome, a.http_status FROM deliveries d
       JOIN delivery_attempts a ON a.delivery_id=d.id WHERE d.event_id=$1`,
      [event.id],
    );
    assert.deepEqual(rows, [
      persistent
        ? { state: "processing", number: 1, outcome: null, http_status: null }
        : {
            state: "delivered",
            number: 1,
            outcome: "delivered",
            http_status: 204,
          },
    ]);
    const next = await db.query(
      "SELECT state,attempt_count FROM deliveries WHERE event_id=$1",
      [queued.id],
    );
    assert.deepEqual(next.rows, [{ state: "pending", attempt_count: 0 }]);
    await db.query("DELETE FROM events WHERE id IN ($1,$2)", [
      event.id,
      queued.id,
    ]);
    console.log(
      `Worker SIGTERM (${persistent ? "held lock" : "released lock"}): one send, exit 0 in ${(elapsed / 1000).toFixed(1)}s.`,
    );
  } finally {
    if (child && child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exit;
    await holder.query("ROLLBACK");
    holder.release();
  }
}

try {
  receiver.listen(4000, "127.0.0.1");
  await once(receiver, "listening");
  await db.query("CREATE SCHEMA " + schema);
  await migrate(db);
  await db.query(
    "INSERT INTO organizations(id,name) VALUES ($1,'worker drain')",
    [org],
  );
  await db.query("SELECT create_receiver($1,$2,'test')", [org, mockEndpoint]);
  await checkDrain(false);
  await checkDrain(true);
} finally {
  receiver.closeAllConnections();
  receiver.close();
  try {
    await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await db.end();
  }
}
