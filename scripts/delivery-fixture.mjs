// Run against a disposable Compose stack. Creates one test account and organization.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { publishEvent } from "../examples/publish.mjs";

export async function checkDelivery(
  origin,
  {
    body = { type: "smoke.check", data: { check: true } },
    credentials,
    signal,
    exercise = async (publish, verifyDelivery) =>
      verifyDelivery(await publish()),
  } = {},
) {
  const requestSignal = () =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
      : AbortSignal.timeout(5000);
  async function post(path, body, expected, headers = {}) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", origin, ...headers },
      body: JSON.stringify(body),
      redirect: "error",
      signal: requestSignal(),
    });
    assert.equal(response.status, expected, path);
    return response;
  }
  const login = await post(
    credentials ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email",
    credentials ?? {
      name: "Delivery check",
      email: `smoke-${randomUUID()}@example.test`,
      password: randomBytes(32).toString("hex"),
    },
    200,
  );
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const session = { cookie, "X-EventRelay-Request": "1" };
  const org = await (
    await post("/v1/organizations", { name: "Delivery check" }, 201, session)
  ).json();
  const path = `/v1/organizations/${org.id}`;
  const endpoint = await (
    await post(path + "/endpoints", { type: body.type }, 201, session)
  ).json();
  async function token(scope) {
    const response = await post(
      path + "/keys",
      { name: "smoke", scope },
      201,
      session,
    );
    return (await response.json()).token;
  }
  const publisher = await token("events:publish");
  const reader = await token("events:read");
  async function publish(key = "smoke-1") {
    signal?.throwIfAborted();
    const first = await publishEvent(origin, publisher, key, body);
    assert.equal(first.status, 202);
    signal?.throwIfAborted();
    assert.deepEqual(await publishEvent(origin, publisher, key, body), {
      status: 200,
      id: first.id,
    });
    return { id: first.id };
  }
  async function verifyDelivery(event) {
    const deadline = Date.now() + 15000;
    while (true) {
      const response = await fetch(
        origin + `/v1/events/${event.id}/deliveries`,
        {
          headers: { authorization: "Bearer " + reader },
          redirect: "error",
          signal: requestSignal(),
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
          `Event ${event.id}: publish HTTP 202, same-key retry HTTP 200. Delivery ${delivery.id}: receiver HTTP 200.`,
        );
        break;
      }
      assert.ok(
        ["pending", "processing"].includes(delivery.state),
        "Unexpected delivery state: " + delivery.state,
      );
      assert.ok(Date.now() < deadline, "Timed out waiting for delivery");
      await delay(250, undefined, { signal });
    }
  }

  await exercise(publish, verifyDelivery);
}
