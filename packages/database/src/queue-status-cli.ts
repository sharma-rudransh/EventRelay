import { createPool } from "./pool.ts";
import { queueDetails } from "./queue-details.ts";
import { queueStatus } from "./queue-status.ts";

async function main() {
  const args = process.argv.slice(2);
  const detailed = args.length === 1 && args[0] === "--details";
  if (args.length && !detailed) {
    console.error("Usage: queue:status [--details]");
    process.exitCode = 1;
    return;
  }
  const db = createPool(detailed ? "api" : undefined);
  try {
    console.log(
      JSON.stringify(detailed ? await queueDetails(db) : await queueStatus(db)),
    );
  } finally {
    await db.end();
  }
}

main().catch(() => {
  console.error("Queue status unavailable");
  process.exitCode = 1;
});
