import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "./pool.ts";
import { queueStatus } from "./queue-status.ts";
import { pollHealthcheck } from "./poll-health.ts";

const db = createPool();
const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => shutdown.abort());
}
let overdue = false;
let unavailable = false;
let lastSampleMs = -Infinity;
const health = pollHealthcheck(
  () => !unavailable && !overdue && performance.now() - lastSampleMs < 30000,
);
try {
  while (!shutdown.signal.aborted) {
    try {
      const { oldestDueAgeMs } = await queueStatus(db);
      lastSampleMs = performance.now();
      if (unavailable) console.info("Queue monitoring restored");
      unavailable = false;
      const late = oldestDueAgeMs !== null && oldestDueAgeMs >= 30000;
      if (late && !overdue)
        console.warn(
          `ALERT queue overdue: oldest due age ${oldestDueAgeMs} ms`,
        );
      if (!late && overdue) console.info("CLEARED queue overdue");
      overdue = late;
    } catch {
      if (!unavailable) console.warn("ALERT queue monitoring unavailable");
      unavailable = true;
      // Preserve any outstanding queue alert until a successful sample.
    }
    await delay(5000, undefined, { signal: shutdown.signal }).catch((error) => {
      if (!shutdown.signal.aborted) throw error;
    });
  }
} finally {
  health.close();
  await db.end();
}
