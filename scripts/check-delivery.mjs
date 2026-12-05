// Run against a disposable Compose stack. Creates one test account and organization.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { checkTeardownContention } from "./check-teardown-contention.mjs";
import {
  acquireDrill,
  checkStoppedWorker,
  checkWorkerRecovery,
} from "./check-worker-recovery.mjs";

const origin = `http://127.0.0.1:${process.env.API_PORT ?? 3000}`;
async function post(path, body, expected, headers = {}) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: { "content-type": "application/json", origin, ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, expected, path);
  return response;
}
async function run(drill) {
  const signup = await post(
    "/api/auth/sign-up/email",
    {
      name: "Delivery check",
      email: `smoke-${randomUUID()}@example.test`,
      password: randomBytes(32).toString("hex"),
    },
    200,
  );
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const session = { cookie, "X-EventRelay-Request": "1" };
  const org = await (
    await post("/v1/organizations", { name: "Delivery check" }, 201, session)
  ).json();
  const path = `/v1/organizations/${org.id}`;
  const endpoint = await (
    await post(path + "/endpoints", { type: "smoke.check" }, 201, session)
  ).json();
  async function token(scope) {
    const response = await post(
      path + "/keys",
      { name: "smoke", scope },
      201,
      session,
    );
    return "Bearer " + (await response.json()).token;
  }
  const publisher = await token("events:publish");
  const reader = await token("events:read");
  const body = { type: "smoke.check", data: { check: true } };
  async function publish(key = "smoke-1") {
    const headers = { authorization: publisher, "Idempotency-Key": key };
    const event = await (await post("/v1/events", body, 202, headers)).json();
    assert.deepEqual(
      await (await post("/v1/events", body, 200, headers)).json(),
      event,
    );
    return event;
  }
  async function verifyDelivery(event) {
    const deadline = Date.now() + 15000;
    while (true) {
      const response = await fetch(
        origin + `/v1/events/${event.id}/deliveries`,
        {
          headers: { authorization: reader },
          signal: AbortSignal.timeout(5000),
        },
      );
      assert.equal(response.status, 200);
      const { deliveries } = await response.json();
      assert.equal(deliveries.length, 1);
      const [delivery] = deliveries;
      assert.equal(delivery.endpointId, endpoint.id);
      if (delivery.state === "delivered") {
        assert.equal(delivery.attempts.length, 1);
        assert.equal(delivery.attempts[0].httpStatus, 200);
        console.log(
          "Publish, duplicate submission, worker delivery and recorded HTTP 200 verified.",
        );
        break;
      }
      assert.ok(
        ["pending", "processing"].includes(delivery.state),
        "Unexpected delivery state: " + delivery.state,
      );
      assert.ok(Date.now() < deadline, "Timed out waiting for delivery");
      await delay(250);
    }
  }

  if (process.argv.includes("--check-worker-recovery")) {
    await checkWorkerRecovery(drill, publish, verifyDelivery);
  } else if (process.argv.includes("--check-queue-progress")) {
    await checkStoppedWorker(drill, publish, verifyDelivery);
  } else {
    await verifyDelivery(await publish());
  }
}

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
  else await run(drill);
} finally {
  await drill?.release();
}
