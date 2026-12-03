import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "./pool.ts";
import { queueStatus } from "./queue-status.ts";
import { pollHealthcheck } from "./poll-health.ts";
import { monitorAlerts } from "./monitor-alerts.ts";

const db = createPool();
const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => shutdown.abort());
}
const reportSample = await monitorAlerts(
  process.env.QUEUE_MONITOR_STATE_DIR ?? "tmp/queue-monitor",
);
let healthy = false;
let lastSampleMs = -Infinity;
const health = pollHealthcheck(
  () => healthy && performance.now() - lastSampleMs < 30000,
);
try {
  while (!shutdown.signal.aborted) {
    let age: number | null | undefined;
    try {
      age = (await queueStatus(db)).oldestDueAgeMs;
    } catch {
      age = undefined;
    }
    healthy = await reportSample(age);
    lastSampleMs = performance.now();
    await delay(5000, undefined, { signal: shutdown.signal }).catch((error) => {
      if (!shutdown.signal.aborted) throw error;
    });
  }
} finally {
  health.close();
  await db.end();
}
