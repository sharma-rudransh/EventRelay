import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { signedHeaders } from "./signatures.ts";

// First entry wraps new keys; remaining entries can open older envelopes.
export function masterKeys(config: string | undefined) {
  const ring = new Map<string, Buffer>();
  if (!config || config.length > 800) return ring;
  for (const entry of config.split(",")) {
    const pair = /^([a-zA-Z0-9_-]{1,32}):([a-fA-F0-9]{64})$/.exec(entry);
    if (!pair || ring.has(pair[1]) || ring.size >= 8)
      return new Map<string, Buffer>();
    ring.set(pair[1], Buffer.from(pair[2], "hex"));
  }
  return ring;
}

type Slot = {
  org: string;
  endpoint: string;
  revision: number;
  rotationId?: string;
};
function context(slot: Slot, master: string) {
  return Buffer.from(
    JSON.stringify([
      "EventRelay:signing-key:v1",
      slot.org.toLowerCase(),
      slot.endpoint.toLowerCase(),
      slot.revision,
      master,
      ...(slot.rotationId ? ["rotation", slot.rotationId.toLowerCase()] : []),
    ]),
  );
}
export function wrapKey(key: Buffer, slot: Slot, id: string, master: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", master, iv);
  cipher.setAAD(context(slot, id));
  return Buffer.concat([
    iv,
    cipher.update(key),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}
export function unwrapKey(row: Buffer, slot: Slot, id: string, master: Buffer) {
  if (row.length !== 60) throw Error("Invalid signing key envelope");
  const cipher = createDecipheriv("aes-256-gcm", master, row.subarray(0, 12));
  cipher.setAAD(context(slot, id));
  cipher.setAuthTag(row.subarray(44));
  return Buffer.concat([cipher.update(row.subarray(12, 44)), cipher.final()]);
}

export class SigningKeyUnavailable extends Error {}
export function signEndpointBody(
  row: {
    org: string;
    endpoint: string;
    revision: number;
    master_id: string | null;
    sealed: Buffer | null;
  },
  ring: ReadonlyMap<string, Buffer>,
  delivery: string,
  event: string,
  body: Buffer,
) {
  const master = row.master_id && ring.get(row.master_id);
  if (!master || !row.master_id || !row.sealed)
    throw new SigningKeyUnavailable();
  let key: Buffer;
  try {
    key = unwrapKey(row.sealed, row, row.master_id, master);
  } catch {
    throw new SigningKeyUnavailable();
  }
  try {
    return signedHeaders(key, delivery, event, body);
  } finally {
    key.fill(0);
  }
}
