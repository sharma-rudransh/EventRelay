import { createHmac, timingSafeEqual } from "node:crypto";

export function signingKey() {
  const hex = process.env.WEBHOOK_SIGNING_KEY;
  if (!hex || !/^[a-f0-9]{64}$/i.test(hex))
    throw Error("Set WEBHOOK_SIGNING_KEY to a random 32-byte hex key");
  return Buffer.from(hex, "hex");
}

function digest(
  key: Buffer,
  time: string,
  delivery: string,
  event: string,
  body: Buffer,
) {
  return createHmac("sha256", key)
    .update(`v1.${time}.${delivery}.${event}.`)
    .update(body)
    .digest();
}

export function signedHeaders(
  key: Buffer,
  delivery: string,
  event: string,
  body: Buffer,
) {
  const time = String(Math.floor(Date.now() / 1000));
  return {
    "x-eventrelay-delivery-id": delivery,
    "x-eventrelay-event-id": event,
    "x-eventrelay-timestamp": time,
    "x-eventrelay-signature":
      "v1=" + digest(key, time, delivery, event, body).toString("hex"),
  };
}

export function verifySignature(
  key: Buffer,
  header: (name: string) => string | undefined,
  body: Buffer,
) {
  const time = header("x-eventrelay-timestamp") ?? "";
  const delivery = header("x-eventrelay-delivery-id") ?? "";
  const event = header("x-eventrelay-event-id") ?? "";
  const signature = header("x-eventrelay-signature") ?? "";
  const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  if (
    !id.test(delivery) ||
    !id.test(event) ||
    !/^\d{10}$/.test(time) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(time)) > 300 ||
    !/^v1=[a-f0-9]{64}$/.test(signature)
  )
    return false;
  return timingSafeEqual(
    digest(key, time, delivery, event, body),
    Buffer.from(signature.slice(3), "hex"),
  );
}
