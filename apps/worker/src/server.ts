import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "../../../packages/database/src/pool.ts";
import { deliverOne } from "./worker.ts";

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
try {
  while (!stopping) {
    if (!(await deliverOne(db, receiver))) await delay(500);
  }
} finally {
  await db.end();
}
