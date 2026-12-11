import { createPool } from "./pool.ts";
import { provisionWorker } from "./provision-worker.ts";

const pool = createPool();
try {
  await provisionWorker(pool);
} finally {
  await pool.end();
}
