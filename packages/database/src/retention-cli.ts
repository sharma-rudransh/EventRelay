import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "./pool.ts";
import { retentionBatch } from "./retention.ts";

const args = process.argv.slice(2);
const schedule = args.length === 1 && args[0] === "--schedule";
if (args.length && !schedule && !(args.length === 1 && args[0] === "--preview"))
  throw new Error("Use --preview (default) or --schedule.");

const db = createPool("worker");
const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
process.once("SIGINT", () => stop.abort());
try {
  do {
    const counts = await retentionBatch(db, schedule ? "apply" : "preview");
    if (!schedule || counts.examined)
      console.log(
        JSON.stringify({
          event: schedule ? "event_retention" : "retention_preview",
          ...counts,
        }),
      );
    if (!schedule || stop.signal.aborted) break;
    await delay(10_000, undefined, { signal: stop.signal });
  } while (!stop.signal.aborted);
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
