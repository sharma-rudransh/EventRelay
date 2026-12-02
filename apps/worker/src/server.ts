import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "../../../packages/database/src/pool.ts";
import { deliverOne } from "./worker.ts";
import { signingKey } from "../../../packages/webhooks/signatures.ts";

const key = signingKey();
const db = createPool();
let stopping = false;
process.once("SIGTERM", () => {
  stopping = true;
});
process.once("SIGINT", () => {
  stopping = true;
});
const receiver =
  process.env.EVENTRELAY_COMPOSE === "1"
    ? "http://receiver:4000/webhooks"
    : undefined;
let retryDelayMs = 500;
try {
  while (!stopping) {
    try {
      const delivered = await deliverOne(db, receiver, key);
      retryDelayMs = 500;
      if (!delivered && !stopping) await delay(500);
    } catch {
      if (stopping) break;
      console.warn(
        `Database operation failed. Retrying in ${retryDelayMs} ms.`,
      );
      await delay(retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, 5000);
    }
  }
} finally {
  await db.end();
}
