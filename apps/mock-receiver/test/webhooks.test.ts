import { createHmac, randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { signedHeaders } from "../../../packages/webhooks/signatures.ts";
import { createReceiver } from "../src/app.ts";

const key = randomBytes(32);
const db = new DatabaseSync(":memory:");
const app = createReceiver(key, db);
afterAll(() => db.close());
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

function send(id: string, event: string, body: string) {
  return request(app)
    .post("/webhooks")
    .type("json")
    .set(signedHeaders(key, id, event, Buffer.from(body)))
    .send(body);
}

it("authenticates control messages without recording business receipts", async () => {
  const id = randomUUID(),
    event = randomUUID();
  const type = "eventrelay.signing.test";
  for (const control of ["receiver-activation", "signing-sample"]) {
    const body = JSON.stringify({ control, type, data: {} });
    await request(app)
      .post("/webhooks")
      .type("json")
      .set(headers("{}"))
      .send(body)
      .expect(401);
    await send(id, event, body).expect(204);
  }
  const receipt = db.prepare(
    "SELECT event_type FROM receipts WHERE delivery_id=?",
  );
  expect(receipt.get(id)).toBeUndefined();
  await send(
    id,
    event,
    JSON.stringify({ type, data: { control: "signing-sample" } }),
  ).expect(200);
  expect(receipt.get(id)).toEqual({ event_type: type });
});

it("deduplicates overlapping requests by delivery, not event", async () => {
  const id = randomUUID(),
    event = randomUUID();
  const body = '{"type":"overlap","data":{}}';
  await Promise.all(
    Array.from({ length: 8 }, () => send(id, event, body).expect(200)),
  );
  // Two subscriptions to the same event have distinct delivery IDs.
  await send(randomUUID(), event, body).expect(200);
  expect(
    db
      .prepare("SELECT accepted FROM event_counts WHERE event_type='overlap'")
      .get(),
  ).toEqual({ accepted: 2 });
});

it("leaves the delivery retryable when applying the effect fails", async () => {
  const id = randomUUID(),
    event = randomUUID();
  const body = '{"type":"rollback","data":{}}';
  db.exec(
    "CREATE TEMP TRIGGER fail_effect BEFORE INSERT ON event_counts BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
  );
  try {
    await send(id, event, body).expect(503, {
      error: "receiver_storage_unavailable",
    });
    expect(
      db
        .prepare("SELECT delivery_id FROM receipts WHERE delivery_id=?")
        .get(id),
    ).toBeUndefined();
  } finally {
    db.exec("DROP TRIGGER fail_effect");
  }
  await send(id, event, body).expect(200);
  expect(
    db
      .prepare("SELECT accepted FROM event_counts WHERE event_type='rollback'")
      .get(),
  ).toEqual({ accepted: 1 });
});

it("does not reserve a delivery ID on an invalid signature or a rejected lab attempt", async () => {
  const id = randomUUID(),
    event = randomUUID();
  const body = JSON.stringify({
    type: "lab.retry",
    data: {},
    lab: { scenario: "retry_once", attempt: 1 },
  });
  await request(app)
    .post("/webhooks")
    .type("json")
    .set(signedHeaders(randomBytes(32), id, event, Buffer.from(body)))
    .send(body)
    .expect(401);
  await send(id, event, body).expect(503, { error: "lab_failure" });
  expect(
    db.prepare("SELECT delivery_id FROM receipts WHERE delivery_id=?").get(id),
  ).toBeUndefined();
  const retry = body.replace('"attempt":1', '"attempt":2');
  await send(id, event, retry).expect(200);
  await send(id, event, body).expect(200);
  expect(
    db
      .prepare("SELECT accepted FROM event_counts WHERE event_type='lab.retry'")
      .get(),
  ).toEqual({ accepted: 1 });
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
