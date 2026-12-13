import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { signedHeaders } from "../packages/webhooks/signatures.ts";
import { createInboxReceiver } from "./receiver.mjs";

test("receiver accepts worker signatures once and rejects tampered or stale deliveries", async () => {
  const db = new DatabaseSync(":memory:");
  const key = randomBytes(32);
  const server = createInboxReceiver(key, db).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const delivery = randomUUID(),
      event = randomUUID();
    const body = Buffer.from('{ "type": "order.created", "data": {} }\n');
    const headers = signedHeaders(key, delivery, event, body);
    const post = async (headers, bytes = body) =>
      (
        await fetch(`http://127.0.0.1:${server.address().port}/webhooks`, {
          method: "POST",
          headers,
          body: bytes,
          signal: AbortSignal.timeout(3000),
        })
      ).status;
    assert.equal(
      await post(signedHeaders(randomBytes(32), delivery, event, body)),
      401,
    );
    assert.equal(await post(headers, Buffer.from(body.toString().trim())), 401);
    const time = String(Math.floor(Date.now() / 1000) - 360);
    const stale = createHmac("sha256", key)
      .update(`v1.${time}.${delivery}.${event}.`)
      .update(body)
      .digest("hex");
    assert.equal(
      await post({
        ...headers,
        "x-eventrelay-timestamp": time,
        "x-eventrelay-signature": "v1=" + stale,
      }),
      401,
    );
    const control = "receiver-activation",
      type = "eventrelay.activation.test";
    const activation = Buffer.from(JSON.stringify({ control, type, data: {} }));
    assert.equal(await post(headers, activation), 401);
    assert.equal(
      await post(signedHeaders(key, delivery, event, activation), activation),
      204,
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM inbox").get().n, 0);
    const sample = Buffer.from(
      '{"control":"signing-sample","type":"eventrelay.signing.test","data":{}}',
    );
    assert.equal(await post(headers, sample), 401);
    assert.equal(
      await post(signedHeaders(key, delivery, event, sample), sample),
      204,
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM inbox").get().n, 0);
    assert.equal(await post(headers), 200);
    assert.equal(await post(headers), 200);
    assert.deepEqual(
      db
        .prepare("SELECT delivery_id,event_id,event_type FROM inbox")
        .all()
        .map((row) => ({ ...row })),
      [{ delivery_id: delivery, event_id: event, event_type: "order.created" }],
    );
    const ordinary = Buffer.from(JSON.stringify({ type, data: { control } }));
    assert.equal(
      await post(signedHeaders(key, randomUUID(), event, ordinary), ordinary),
      200,
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM inbox WHERE event_type=?").get(type)
        .n,
      1,
    );
    const ordinarySample = Buffer.from(
      '{"type":"eventrelay.signing.test","data":{"control":"signing-sample"}}',
    );
    assert.equal(
      await post(
        signedHeaders(key, randomUUID(), event, ordinarySample),
        ordinarySample,
      ),
      200,
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM inbox WHERE event_type='eventrelay.signing.test'",
        )
        .get().n,
      1,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
