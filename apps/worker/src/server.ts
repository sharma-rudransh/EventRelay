import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import pino from "pino";
import { pollHealthcheck } from "../../../packages/database/src/poll-health.ts";
import { createPool } from "../../../packages/database/src/pool.ts";
import { deliveryLeaseMs } from "../../../packages/database/src/deliveries.ts";
import { SigningNotReady, verifiedWorker } from "./worker.ts";
import { signingKey } from "../../../packages/webhooks/signatures.ts";

// The controlled fixture's signing configuration only gates its own claims.
const key = /^[a-f0-9]{64}$/i.test(process.env.WEBHOOK_SIGNING_KEY ?? "")
  ? signingKey()
  : null;
const db = createPool("worker");
let drainUntil = Infinity;
const stopping = () => Number.isFinite(drainUntil);
function shutdown() {
  if (stopping()) return;
  drainUntil = performance.now() + deliveryLeaseMs;
  // Allow an already-started checkout and statement to settle and close the
  // pool. Compose gives the process 45s, including this last-resort deadline.
  setTimeout(() => {
    console.warn("Worker shutdown deadline reached");
    process.exit(1);
  }, 42000).unref();
  console.log("Worker draining active delivery");
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
const receiver =
  process.env.EVENTRELAY_COMPOSE === "1"
    ? "http://receiver:4000/webhooks"
    : undefined;
let retryDelayMs = 500;
const poll = verifiedWorker(db, receiver, key, {
  drainDeadline: () => drainUntil,
  logger: pino({ base: { workerId: randomUUID() } }),
});
// A successful empty poll is progress too. A responsive HTTP thread alone
// cannot establish that a worker blocked on a database operation is polling.
let lastPollMs = -Infinity;
const health = receiver
  ? pollHealthcheck(() => !stopping() && performance.now() - lastPollMs < 30000)
  : undefined;
try {
  while (!stopping()) {
    try {
      const delivered = await poll();
      lastPollMs = performance.now();
      retryDelayMs = 500;
      if (!delivered && !stopping()) await delay(500);
    } catch (error) {
      if (stopping()) break;
      console.warn(
        error instanceof SigningNotReady
          ? `Controlled receiver signing check failed. Retrying in ${retryDelayMs} ms.`
          : `Database operation failed. Retrying in ${retryDelayMs} ms.`,
      );
      await delay(retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, 5000);
    }
  }
} finally {
  health?.close();
  await db.end();
}
