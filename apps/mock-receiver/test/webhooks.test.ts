import { createHmac, randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { createReceiver } from "../src/app.ts";

const key = randomBytes(32);
const app = createReceiver(key);
function headers(body: string, offset = 0) {
  const time = String(Math.floor(Date.now() / 1000) + offset);
  const delivery = randomUUID();
  const event = randomUUID();
  return {
    "x-eventrelay-delivery-id": delivery,
    "x-eventrelay-event-id": event,
    "x-eventrelay-timestamp": time,
    "x-eventrelay-signature":
      "v1=" +
      createHmac("sha256", key)
        .update(`v1.${time}.${delivery}.${event}.${body}`)
        .digest("hex"),
  };
}
function postSigned(body: string) {
  return request(app)
    .post("/webhooks")
    .type("json")
    .set(headers(body))
    .send(body);
}

it("acknowledges the event type without echoing the payload", async () => {
  const response = await postSigned(
    '{"type": "order.created","data":{"message":"café"}}',
  ).expect(200);
  expect(response.body).toEqual({ received: true, type: "order.created" });
});

it("rejects missing, stale, future and modified signatures before processing JSON", async () => {
  const body = '{"type":"order.created","data":{}}';
  for (const h of [
    {},
    headers(body, -310),
    headers(body, 310),
    headers(body + " "),
    { ...headers(body), "x-eventrelay-delivery-id": randomUUID() },
    { ...headers(body), "x-eventrelay-signature": "v1=00" },
  ]) {
    await request(app)
      .post("/webhooks")
      .type("json")
      .set(h)
      .send(body)
      .expect(401, { error: "invalid_signature" });
  }
});

it.each([
  { type: "  ", data: {} },
  { type: "order.created" },
  { type: "order.created", data: [] },
])("rejects an invalid envelope %j", async (body) => {
  await postSigned(JSON.stringify(body)).expect(400, {
    error: "invalid_event",
  });
});

it("rejects malformed JSON with a fixed error response", async () => {
  await postSigned('{"private":').expect(400, {
    error: "invalid_request_body",
  });
});

it("requires the JSON media type", async () => {
  await request(app)
    .post("/webhooks")
    .type("text")
    .send("sample")
    .expect(415, { error: "expected_json" });
});

it("rejects bodies larger than 64 KiB", async () => {
  await request(app)
    .post("/webhooks")
    .send({ type: "order.created", data: { sample: "x".repeat(65_536) } })
    .expect(413, { error: "payload_too_large" });
});
