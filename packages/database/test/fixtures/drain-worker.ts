import { deliverOne } from "../../../../apps/worker/src/worker.ts";
import { createPool } from "../../src/pool.ts";

// Each child has its own database pool and runs the real HTTP delivery path.
const db = createPool("worker");
try {
  let processed = 0;
  while (await deliverOne(db, process.argv[2])) processed++;
  console.log(JSON.stringify({ pid: process.pid, processed }));
} finally {
  await db.end();
}
