import { createPool } from "./pool.ts";
import { queueStatus } from "./queue-status.ts";

async function main() {
  const db = createPool();
  try {
    console.log(JSON.stringify(await queueStatus(db)));
  } finally {
    await db.end();
  }
}

main().catch(() => {
  console.error("Queue status unavailable");
  process.exitCode = 1;
});
