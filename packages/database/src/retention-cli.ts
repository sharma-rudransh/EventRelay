import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "./pool.ts";
import { retentionBatch, retentionCycle } from "./retention.ts";

const args = process.argv.slice(2);
const schedule = args.length === 1 && args[0] === "--schedule";
if (args.length && !schedule && !(args.length === 1 && args[0] === "--preview"))
  throw new Error("Use --preview (default) or --schedule.");

const db = createPool("worker");
const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
process.once("SIGINT", () => stop.abort());
try {
  if (!schedule)
    console.log(
      JSON.stringify({
        event: "retention_preview",
        ...(await retentionBatch(db, "preview")),
      }),
    );
  let previous = 0,
    delayed = 0;
  while (schedule && !stop.signal.aborted) {
    const counts = await retentionCycle(db, stop.signal);
    delayed = counts.oldestSeconds >= 300 ? delayed + 1 : 0;
    if (counts.examined || counts.due || previous)
      console.log(
        JSON.stringify({
          event: "event_retention",
          ...counts,
          dueChange: counts.due - previous,
        }),
      );
    if (delayed >= 3)
      console.warn(
        JSON.stringify({
          event: "retention_lag",
          oldestSeconds: counts.oldestSeconds,
          due: counts.due,
        }),
      );
    previous = counts.due;
    if (stop.signal.aborted) break;
    await delay(10_000, undefined, { signal: stop.signal });
  }
} catch {
  if (!stop.signal.aborted) {
    console.error(
      "Event retention did not complete. Check database connectivity and migrations.",
    );
    process.exitCode = 1;
  }
} finally {
  await db.end();
}
