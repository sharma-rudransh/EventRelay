import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "./pool.ts";
import { queueStatus } from "./queue-status.ts";
import { pollHealthcheck } from "./poll-health.ts";
import { monitorAlerts } from "./monitor-alerts.ts";
import { sampleHealthyUntil } from "./monitor-health.ts";

const db = createPool();
const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => shutdown.abort());
}
const reportSample = monitorAlerts(
  process.env.QUEUE_MONITOR_STATE_DIR ?? "tmp/queue-monitor",
);
let healthyUntil = -Infinity;
const health = pollHealthcheck(() => performance.now() < healthyUntil);
try {
  while (!shutdown.signal.aborted) {
    healthyUntil = await sampleHealthyUntil(
      () => queueStatus(db),
      reportSample,
    );
    await delay(5000, undefined, { signal: shutdown.signal }).catch((error) => {
      if (!shutdown.signal.aborted) throw error;
    });
  }
} finally {
  health.close();
  await db.end();
}
