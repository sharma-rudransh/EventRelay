import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  capacityRun,
  load,
  meetsTarget,
  verifyDeliveries,
} from "./measure-capacity.mjs";

test("a queue sample still in flight at generator exit counts toward peak age", async () => {
  const db = {
    async query() {
      await nextTurn();
      return { rows: [{ age_ms: 4200 }] };
    },
  };
  const result = await load(
    db,
    "test",
    "",
    new AbortController().signal,
    async () => ({}),
  );
  assert.equal(result.maxDueAgeMs, 4200);
});

test("a third overdue sample arriving after generator exit fails the run", async () => {
  const exit = Promise.withResolvers();
  let samples = 0;
  const db = {
    async query() {
      if (++samples === 3) {
        exit.resolve({});
        await nextTurn();
      }
      return { rows: [{ age_ms: 5000 }] };
    },
  };
  await assert.rejects(
    load(db, "test", "", AbortSignal.timeout(10000), () => exit.promise),
    /Sustained queue delay/,
  );
});

test("invalid or incomplete capacity profiles never start a Compose workload", () => {
  for (const args of [
    [],
    ["smoke", "3"],
    ["25", "5"],
    ["10000", "5", "3"],
    ["25", "50", "3"],
    ["25", "5", "4"],
  ])
    assert.throws(() => capacityRun(args), /Use --capacity/);
});

test("steady workloads require complete delivery, no throttling and strict p95 targets", () => {
  const report = {
    smoke: false,
    rate: 5,
    seconds: 300,
    accepted: 1500,
    verifiedDeliveries: 1500,
    http429: 0,
    dashboardMs: { p95: 499 },
    publishMs: { p95: 499 },
    deliveryMs: { p95: 4999 },
  };
  assert.ok(meetsTarget(report));
  for (const failure of [
    { http429: 1 },
    { accepted: 1499, verifiedDeliveries: 1499 },
    { verifiedDeliveries: 1499 },
    { dashboardMs: { p95: 500 } },
    { publishMs: { p95: 500 } },
    { deliveryMs: { p95: 5000 } },
    { publishMs: undefined },
  ])
    assert.equal(meetsTarget({ ...report, ...failure }), false);
  assert.ok(
    meetsTarget({
      ...report,
      rate: 0,
      accepted: 0,
      verifiedDeliveries: 0,
      publishMs: undefined,
      deliveryMs: null,
    }),
  );
});

test("equal counts cannot mask missing event IDs, retries or swapped tenant receipts", () => {
  const publishers = [
    { org: "a", type: "one" },
    { org: "b", type: "two" },
  ];
  const ledger = [
    [0, "event-a"],
    [1, "event-b"],
  ];
  const rows = publishers
    .map(({ org, type }, i) => ({
      id: `event-${org}`,
      organization_id: org,
      type,
      sequence: String(i),
      idempotency_key: `capacity-${i}`,
      delivery: `delivery-${org}`,
      attempt_count: 1,
      outcome: "delivered",
      http_status: 200,
      ms: 20 - i,
    }))
    .reverse();
  const receipts = rows.map((r) => ({
    delivery_id: r.delivery,
    event_type: r.type,
  }));
  const check = () => verifyDeliveries(publishers, ledger, rows, receipts);
  assert.equal(check().verifiedDeliveries, 2);
  ledger[0][1] = "event-b";
  assert.throws(check, /Event ID mismatch/);
  ledger[0][1] = "event-a";
  rows[0].attempt_count = 2;
  assert.throws(check, assert.AssertionError);
  rows[0].attempt_count = 1;
  receipts[0].event_type = "one";
  assert.throws(check, /receiver receipt/);
  assert.equal(verifyDeliveries([], [], [], []).deliveryMs, null);
});
