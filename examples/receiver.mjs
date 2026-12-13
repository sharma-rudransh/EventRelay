import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

// A receiver-owned inbox is the sample business effect: one durable entry per
// delivery. Further local effects belong in the same database transaction.
export function createInboxReceiver(key, db) {
  db.exec(`CREATE TABLE IF NOT EXISTS inbox (
    delivery_id TEXT PRIMARY KEY NOT NULL, event_id TEXT NOT NULL, event_type TEXT NOT NULL
  ) STRICT`);
  const record = db.prepare(
    `INSERT INTO inbox VALUES (?, ?, ?) ON CONFLICT(delivery_id) DO NOTHING`,
  );
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  return createServer({ requestTimeout: 10000 }, async (req, res) => {
    function reply(status) {
      res.writeHead(status).end();
    }
    if (req.method !== "POST" || req.url !== "/webhooks") return reply(404);
    const delivery = req.headers["x-eventrelay-delivery-id"];
    const event = req.headers["x-eventrelay-event-id"];
    const time = req.headers["x-eventrelay-timestamp"];
    const signature = req.headers["x-eventrelay-signature"];
    if (
      !uuid.test(delivery) ||
      !uuid.test(event) ||
      !/^\d{10}$/.test(time) ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(time)) > 300 ||
      !/^v1=[a-f0-9]{64}$/.test(signature)
    )
      return reply(401);
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 64 * 1024) return reply(413);
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      const expected = createHmac("sha256", key)
        .update(`v1.${time}.${delivery}.${event}.`)
        .update(raw)
        .digest();
      if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex")))
        return reply(401);
      let envelope;
      try {
        envelope = JSON.parse(raw.toString("utf8"));
      } catch {
        return reply(400);
      }
      if (
        typeof envelope?.type !== "string" ||
        !envelope.type ||
        !envelope.data ||
        typeof envelope.data !== "object" ||
        Array.isArray(envelope.data)
      )
        return reply(400);
      // Only the authenticated top-level marker identifies a control request.
      if (
        envelope.control === "receiver-activation" ||
        envelope.control === "signing-sample"
      )
        return reply(204);
      record.run(delivery.toLowerCase(), event.toLowerCase(), envelope.type);
      reply(200);
    } catch {
      if (!res.destroyed && !res.headersSent) reply(503);
    }
  });
}

if (import.meta.main) {
  const hex = process.env.WEBHOOK_SIGNING_KEY ?? "";
  if (!/^[a-f0-9]{64}$/i.test(hex))
    throw Error("Set a 32-byte hex WEBHOOK_SIGNING_KEY");
  const path = process.argv[2];
  if (!path) throw Error("Pass a path for the receiver's SQLite inbox");
  const db = new DatabaseSync(path);
  createInboxReceiver(Buffer.from(hex, "hex"), db).listen(
    4100,
    "127.0.0.1",
    () => console.log("Sample receiver: http://127.0.0.1:4100/webhooks"),
  );
}
