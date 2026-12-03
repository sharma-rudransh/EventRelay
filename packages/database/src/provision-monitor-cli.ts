import { createPool } from "./pool.ts";
import { provisionMonitor } from "./provision-monitor.ts";

const pool = createPool();
try {
  await provisionMonitor(pool);
} finally {
  await pool.end();
}
