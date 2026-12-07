import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  masterKeys,
  wrapKey,
  unwrapKey,
} from "../../../packages/webhooks/endpoint-keys.ts";

it("keeps older envelopes readable across wrapping-key changes and authenticates slot metadata", () => {
  const old = randomBytes(32),
    fresh = randomBytes(32);
  const ring = masterKeys(
    `new:${fresh.toString("hex")},old:${old.toString("hex")}`,
  );
  expect([...ring.keys()]).toEqual(["new", "old"]);
  const slot = { org: randomUUID(), endpoint: randomUUID(), revision: 1 },
    key = randomBytes(32);
  const envelope = wrapKey(key, slot, "old", old);
  expect(unwrapKey(envelope, slot, "old", ring.get("old")!)).toEqual(key);
  for (const bad of [
    { ...slot, org: randomUUID() },
    { ...slot, endpoint: randomUUID() },
    { ...slot, revision: 2 },
  ])
    expect(() => unwrapKey(envelope, bad, "old", old)).toThrow();
  expect(() => unwrapKey(envelope, slot, "new", old)).toThrow();
  expect(() => unwrapKey(envelope, slot, "old", fresh)).toThrow();
});
it("disables signing for an absent or partially invalid keyring", () => {
  const entry = "x:" + randomBytes(32).toString("hex");
  for (const bad of [
    undefined,
    "",
    entry + ",bad",
    entry + "," + entry,
    entry + ",",
  ])
    expect(masterKeys(bad).size).toBe(0);
});
