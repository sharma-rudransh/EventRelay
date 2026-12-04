import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { createReceiver } from "../apps/mock-receiver/src/app.ts";
import { verifiedWorker } from "../apps/worker/src/worker.ts";
import {
  mockEndpoint,
  publishEvent,
} from "../packages/database/src/ingestion.ts";
import { migrate } from "../packages/database/src/migrate.ts";

// Each duration gets its own queue, worker and real loopback HTTP listener.
// No clocks or due times are changed. Use a disposable PostgreSQL database.
const admin = new Pool();
async function outage(seconds) {
  const schema = "outage_" + randomUUID().replaceAll("-", "");
  const db = new Pool({ options: "-c search_path=" + schema });
  const key = randomBytes(32);
  const receipts = [];
  let restoredAt;
  const receiptDb = new DatabaseSync(":memory:");
  const receiver = createReceiver(key, receiptDb);
  const server = createServer((req, res) => {
    if (req.url === "/webhooks")
      receipts.push({
        id: req.headers["x-eventrelay-delivery-id"],
        at: performance.now(),
      });
    receiver(req, res);
  });
  async function listen(port) {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
  }
  async function close() {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  await admin.query("CREATE SCHEMA " + schema);
  try {
    await migrate(db);
    const org = randomUUID();
    await db.query("INSERT INTO organizations(id,name) VALUES ($1,'outage')", [
      org,
    ]);
    await db.query(
      "INSERT INTO endpoints(organization_id,url,event_type) VALUES ($1,$2,'probe')",
      [org, mockEndpoint],
    );
    await listen(0);
    const port = server.address().port;
    const poll = verifiedWorker(db, `http://127.0.0.1:${port}/webhooks`, key);
    assert.equal(await poll(), false, "signing probe before outage");
    await close();
    const downAt = performance.now();
    assert.equal(
      (await publishEvent(db, org, "outage", "probe", {})).status,
      202,
    );
    const {
      rows: [{ id }],
    } = await db.query("SELECT id FROM deliveries");
    while (performance.now() - downAt < (seconds + 315) * 1000) {
      if (
        restoredAt === undefined &&
        performance.now() - downAt >= seconds * 1000
      ) {
        await listen(port);
        restoredAt = performance.now();
      }
      if (await poll()) {
        const {
          rows: [job],
        } = await db.query(
          "SELECT state,attempt_count FROM deliveries WHERE id=$1",
          [id],
        );
        assert.notEqual(job.state, "dead_letter");
        if (job.state === "delivered") {
          assert.ok(restoredAt && job.attempt_count > 1);
          assert.deepEqual(
            receipts.map((r) => r.id),
            [id],
          );
          assert.equal(
            (await db.query("SELECT count(*)::int AS n FROM delivery_replays"))
              .rows[0].n,
            0,
          );
          console.log(
            JSON.stringify({
              seconds,
              deliveryId: id,
              attempts: job.attempt_count,
              offlineMs: Math.round(restoredAt - downAt),
              recoveryMs: Math.round(receipts[0].at - restoredAt),
            }),
          );
          return;
        }
      }
      await delay(250);
    }
    throw new Error(`No delivery after ${seconds}s outage and maximum backoff`);
  } finally {
    await close();
    await db.end();
    receiptDb.close();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
  }
}
try {
  const results = await Promise.allSettled([10, 60, 600].map(outage));
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
} finally {
  await admin.end();
}
