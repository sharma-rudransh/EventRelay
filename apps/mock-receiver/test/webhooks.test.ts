import request from "supertest";
import { expect, it } from "vitest";
import { app } from "../src/app.ts";

it("acknowledges the event type without echoing the payload", async () => {
  const response = await request(app)
    .post("/webhooks")
    .send({ type: "order.created", data: { orderId: "demo-1" } })
    .expect(200);
  expect(response.body).toEqual({ received: true, type: "order.created" });
});

it.each([
  { type: "  ", data: {} },
  { type: "order.created" },
  { type: "order.created", data: [] },
])("rejects an invalid envelope %j", async (body) => {
  await request(app)
    .post("/webhooks")
    .send(body)
    .expect(400, { error: "invalid_event" });
});

it("rejects malformed JSON with a fixed error response", async () => {
  await request(app)
    .post("/webhooks")
    .type("json")
    .send('{"private":')
    .expect(400, { error: "invalid_request_body" });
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
