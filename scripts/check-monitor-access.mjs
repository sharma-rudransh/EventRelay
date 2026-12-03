// Run inside the queue-monitor container against the disposable release DB.
import assert from "node:assert/strict";
import { Client } from "pg";

const db = new Client();
await db.connect();
try {
  assert.deepEqual((await db.query("SELECT current_user AS login")).rows, [
    { login: "eventrelay_queue_monitor" },
  ]);
  assert.deepEqual(
    (await db.query("SELECT age_ms FROM public.queue_due_metric")).rows,
    [],
  );
  const grants =
    await db.query(`SELECT table_name, privilege_type FROM information_schema.table_privileges
    WHERE table_schema='public' ORDER BY table_name, privilege_type`);
  assert.deepEqual(grants.rows, [
    { table_name: "queue_due_metric", privilege_type: "SELECT" },
  ]);
  for (const sql of [
    "SELECT data FROM public.events LIMIT 0",
    "SELECT id FROM public.deliveries LIMIT 0",
    "SELECT * FROM public.api_keys LIMIT 0",
    "UPDATE public.deliveries SET available_at=now() WHERE false",
    "DELETE FROM public.events WHERE false",
  ]) {
    await assert.rejects(db.query(sql), { code: "42501" });
  }
  console.log(
    "Monitor login read the idle metric; tenant data reads and writes were denied.",
  );
} finally {
  await db.end();
}
