import { createPool } from "./pool.ts";
import { provisionRetention } from "./provision-retention.ts";

const db = createPool();
try {
  await provisionRetention(db);
} finally {
  await db.end();
}
