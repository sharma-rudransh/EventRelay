import assert from "node:assert/strict";
import { checkDelivery } from "./delivery-fixture.mjs";
import { checkTeardownContention } from "./check-teardown-contention.mjs";
import {
  acquireDrill,
  checkStoppedWorker,
  checkWorkerRecovery,
} from "./check-worker-recovery.mjs";

const origin = new URL(`http://127.0.0.1:${process.env.API_PORT ?? 3000}`)
  .origin;
const flags = process.argv.slice(2);
assert.ok(
  flags.length === 0 ||
    (flags.length === 1 &&
      [
        "--check-worker-recovery",
        "--check-queue-progress",
        "--check-teardown-contention",
      ].includes(flags[0])),
  "Unknown delivery check",
);
const drill = flags.length ? await acquireDrill() : null;
try {
  if (flags[0] === "--check-teardown-contention")
    await checkTeardownContention(drill);
  else if (flags.length) {
    const check =
      flags[0] === "--check-worker-recovery"
        ? checkWorkerRecovery
        : checkStoppedWorker;
    await checkDelivery(origin, {
      exercise: (publish, verify) => check(drill, publish, verify),
    });
  } else await checkDelivery(origin);
} finally {
  await drill?.release();
}
