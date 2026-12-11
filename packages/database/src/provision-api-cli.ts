import { createPool } from "./pool.ts";
import { provisionApi } from "./provision-api.ts";

const db = createPool();
try {
  await provisionApi(db);
} finally {
  await db.end();
}
