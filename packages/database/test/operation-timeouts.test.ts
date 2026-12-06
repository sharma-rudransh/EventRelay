import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import pino from "pino";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { admissionTransaction } from "../src/admission.ts";
import { claimDelivery, finishDelivery } from "../src/deliveries.ts";
import { publishEvent, mockEndpoint } from "../src/ingestion.ts";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";
import { deliverOne } from "../../../apps/worker/src/worker.ts";

const schema = "timeouts_" + randomUUID().replaceAll("-", "");
const org = randomUUID();
const admin = createPool();
const api = createPool("api");
const worker = createPool("worker");
beforeAll(async () => {
  // Give even a misconfigured test pool a backstop against held locks.
  vi.stubEnv("PGOPTIONS", `-c search_path=${schema} -c statement_timeout=12s`);
  await admin.query("CREATE SCHEMA " + schema);
  await migrate(admin);
  await admin.query(
    "INSERT INTO organizations(id,name) VALUES ($1,'timeouts')",
    [org],
  );
  await admin.query(
    "INSERT INTO endpoints(organization_id,url,event_type) VALUES ($1,$2,'test')",
    [org, mockEndpoint],
  );
});
afterAll(async () => {
  try {
    await Promise.all([api.end(), worker.end()]);
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  } finally {
    await admin.end();
    vi.unstubAllEnvs();
  }
});

it("applies separate server-side budgets without changing maintenance sessions", async () => {
  const settings = async (pool: Pool) =>
    (
      await pool.query(`SELECT
    current_setting('statement_timeout') AS statement,
    current_setting('lock_timeout') AS lock,
    current_setting('idle_in_transaction_session_timeout') AS idle`)
    ).rows[0];
  expect(await settings(api)).toEqual({
    statement: "3s",
    lock: "750ms",
    idle: "5s",
  });
  expect(await settings(worker)).toEqual({
    statement: "5s",
    lock: "1500ms",
    idle: "10s",
  });
  const inherited = new Pool();
  try {
    expect(await settings(admin)).toEqual(await settings(inherited));
  } finally {
    await inherited.end();
  }
});

it("rolls back a publish when fan-out is locked and accepts the same key after release", async () => {
  const key = randomUUID();
  const publish = () => publishEvent(api, org, key, "test", {});
  const holder = await admin.connect();
  try {
    await holder.query("BEGIN");
    // Readers can count the queue, but the final fan-out INSERT must wait.
    await holder.query("LOCK TABLE deliveries IN SHARE MODE");
    await expect(publish()).rejects.toMatchObject({ code: "55P03" });
    expect(
      (
        await admin.query("SELECT id FROM events WHERE idempotency_key=$1", [
          key,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  const accepted = await publish();
  expect(accepted.status).toBe(202);
  expect(await publish()).toEqual({ status: 200, id: accepted.id });
  expect(
    (
      await admin.query("SELECT id FROM deliveries WHERE event_id=$1", [
        accepted.id,
      ])
    ).rowCount,
  ).toBe(1);
  await admin.query("DELETE FROM events WHERE id=$1", [accepted.id]);
});

it("keeps a timed-out worker completion and its attempt atomic, then recovers the lease", async () => {
  const event = await publishEvent(api, org, randomUUID(), "test", {});
  const claim = (await claimDelivery(worker))!;
  expect(claim.event_id).toBe(event.id);
  const holder = await admin.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT 1 FROM delivery_attempts WHERE delivery_id=$1 FOR UPDATE",
      [claim.id],
    );
    await expect(finishDelivery(worker, claim, 200)).rejects.toMatchObject({
      code: "55P03",
    });
    expect(
      (
        await admin.query(
          `SELECT state,outcome FROM deliveries d JOIN delivery_attempts a ON a.delivery_id=d.id WHERE d.id=$1`,
          [claim.id],
        )
      ).rows,
    ).toEqual([{ state: "processing", outcome: null }]);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  await admin.query("UPDATE deliveries SET available_at=now() WHERE id=$1", [
    claim.id,
  ]);
  const retry = (await claimDelivery(worker))!;
  expect(retry).toMatchObject({ id: claim.id, attempt_count: 2 });
  expect(await finishDelivery(worker, retry, 200)).toBe(true);
  expect(
    (
      await admin.query(
        "SELECT outcome FROM delivery_attempts WHERE delivery_id=$1 ORDER BY number",
        [claim.id],
      )
    ).rows,
  ).toEqual([{ outcome: "abandoned" }, { outcome: "delivered" }]);
});

it.each([
  {
    scenario: "delayed checkout",
    state: "delivered",
    outcome: "delivered",
    status: 204,
    number: 1,
  },
  {
    scenario: "expired lease",
    state: "dead_letter",
    outcome: "abandoned",
    status: null,
    number: 1,
  },
  {
    scenario: "rate limited",
    state: "retry_wait",
    outcome: "failed",
    status: 429,
    number: 1,
  },
  {
    scenario: "transport failure",
    state: "retry_wait",
    outcome: "failed",
    status: null,
    number: 7,
  },
  {
    scenario: "completion unavailable",
    state: "processing",
    outcome: null,
    status: null,
    number: 1,
  },
])(
  "records a delivery outcome under contention: $scenario",
  async ({ scenario, state, outcome, status, number }) => {
    const event = await publishEvent(api, org, randomUUID(), "test", {
      private: "payload-not-for-logs",
    });
    // Build a later attempt using real claim/history transitions without
    // waiting through the preceding backoffs.
    for (let i = 1; i < number; i++) {
      const claim = (await claimDelivery(worker))!;
      expect(claim.event_id).toBe(event.id);
      expect(await finishDelivery(worker, claim, null)).toBe(true);
      await admin.query(
        "UPDATE deliveries SET available_at=now() WHERE id=$1",
        [claim.id],
      );
    }
    let sends = 0;
    const receiver = createServer((_req, res) => {
      if (++sends > 1) res.writeHead(204).end();
    }).listen(0, "127.0.0.1");
    await once(receiver, "listening");
    const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/webhooks`;
    const holder = await admin.connect();
    // Occupy every worker connection, then advance the local monotonic clock
    // during checkout only. The database grants a fresh, real lease afterwards.
    const held =
      scenario === "delayed checkout"
        ? await Promise.all(Array.from({ length: 5 }, () => worker.connect()))
        : [];
    const monotonic = performance.now.bind(performance);
    let offset = 0;
    const clock = held.length
      ? vi
          .spyOn(performance, "now")
          .mockImplementation(() => monotonic() + offset)
      : undefined;
    // pg-pool reports the actual failed statement; release the lock only once
    // we know the worker hit its configured timeout, not after a guessed sleep.
    let timedOut = false;
    const observe = (err: Error | undefined) => {
      if ((err as NodeJS.ErrnoException)?.code === "55P03") timedOut = true;
    };
    worker.on("release", observe);
    const received = once(receiver, "request", {
      signal: AbortSignal.timeout(5000),
    });
    const logs: string[] = [];
    const logger = pino(
      { base: { workerId: "test-worker" }, timestamp: false },
      {
        write: (line) => {
          logs.push(line);
        },
      },
    );
    let drainUntil = Infinity;
    const finishing = deliverOne(worker, url, randomBytes(32), {
      logger,
      drainDeadline: () => drainUntil,
    }).catch((err: unknown) => err);
    try {
      if (held.length) {
        expect(worker.waitingCount).toBe(1);
        offset = 31_000;
        held.splice(0).forEach((client) => client.release());
      }
      const [req, res] = (await received) as [
        import("node:http").IncomingMessage,
        ServerResponse,
      ];
      const deliveryId = req.headers["x-eventrelay-delivery-id"];
      expect(deliveryId).toEqual(expect.any(String));
      await holder.query("BEGIN");
      let due: Date | undefined;
      if (scenario === "rate limited") {
        const result = await holder.query<{ due: Date }>(
          `SELECT date_trunc('second',clock_timestamp()) + interval '5 minutes' AS due
           FROM deliveries WHERE event_id=$1 FOR UPDATE`,
          [event.id],
        );
        due = result.rows[0].due;
        res.writeHead(429, { "Retry-After": due.toUTCString() }).end();
      } else if (scenario === "transport failure") {
        await holder.query(
          "SELECT id FROM deliveries WHERE event_id=$1 FOR UPDATE",
          [event.id],
        );
        res.destroy();
      } else {
        // The retry window closes during this send; a later reclaim cannot resend.
        await holder.query(
          `UPDATE deliveries SET retry_until=clock_timestamp() WHERE event_id=$1`,
          [event.id],
        );
        if (scenario === "completion unavailable")
          drainUntil = performance.now();
        res.writeHead(204).end();
      }
      await expect.poll(() => timedOut, { timeout: 5000 }).toBe(true);
      if (scenario === "expired lease") {
        await holder.query(
          `UPDATE deliveries SET available_at=clock_timestamp() WHERE event_id=$1`,
          [event.id],
        );
      }
      await holder.query("COMMIT");
      if (scenario === "completion unavailable")
        expect(await finishing).toMatchObject({ code: "55P03" });
      else expect(await finishing).toBe(true);
      // Check the actual serialized record, including the allowed field set:
      // no payload, endpoint, signed headers, Retry-After, response body or raw errors.
      const observed =
        scenario === "transport failure" ? null : (status ?? 204);
      expect(logs.map((line) => JSON.parse(line))).toEqual(
        scenario === "delayed checkout"
          ? []
          : [
              {
                level: 40,
                workerId: "test-worker",
                eventId: event.id,
                deliveryId,
                attempt: number,
                event:
                  scenario === "completion unavailable"
                    ? "completion_unconfirmed"
                    : scenario === "expired lease"
                      ? "stale_completion"
                      : "delivery_attempt_failed",
                httpStatus: observed,
                reason: observed === null ? "connection_lost" : "http_response",
              },
            ],
      );
      if (scenario === "expired lease")
        expect(await claimDelivery(worker)).toBeNull();
      const history = await admin.query(
        `SELECT d.state, a.number, a.outcome, a.http_status FROM deliveries d
         JOIN delivery_attempts a ON a.delivery_id=d.id WHERE d.event_id=$1 ORDER BY a.number`,
        [event.id],
      );
      expect(history.rows).toHaveLength(number);
      expect(history.rows.at(-1)).toEqual({
        state,
        number,
        outcome,
        http_status: status,
      });
      if (scenario === "transport failure") {
        const schedule = await admin.query(
          `SELECT extract(epoch FROM d.available_at-a.finished_at)::float8 AS seconds
           FROM deliveries d JOIN delivery_attempts a ON a.delivery_id=d.id AND a.number=d.attempt_count
           WHERE d.event_id=$1`,
          [event.id],
        );
        // The due time and finished_at are sampled separately by PostgreSQL.
        expect(schedule.rows[0].seconds).toBeGreaterThan(31.9);
        expect(schedule.rows[0].seconds).toBeLessThanOrEqual(64);
        expect(await claimDelivery(worker)).toBeUndefined();
      }
      if (due) {
        expect(
          (
            await admin.query(
              "SELECT available_at FROM deliveries WHERE event_id=$1",
              [event.id],
            )
          ).rows[0].available_at,
        ).toEqual(due);
        expect(await claimDelivery(worker)).toBeUndefined();
      }
      expect(sends).toBe(1);
    } finally {
      held.forEach((client) => client.release());
      clock?.mockRestore();
      worker.off("release", observe);
      await holder.query("ROLLBACK");
      holder.release();
      receiver.closeAllConnections();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
      await finishing;
      await admin.query("DELETE FROM events WHERE id=$1", [event.id]);
    }
  },
  10000,
);

it("cancels an executing statement and rolls back prior writes in its transaction", async () => {
  const id = randomUUID();
  await expect(
    admissionTransaction(api, id, async (tx) => {
      await tx.query(
        "INSERT INTO organizations(id,name) VALUES ($1,'interrupted')",
        [id],
      );
      await tx.query("SELECT pg_sleep(6)");
    }),
  ).rejects.toMatchObject({ code: "57014" });
  expect(
    (await admin.query("SELECT id FROM organizations WHERE id=$1", [id]))
      .rowCount,
  ).toBe(0);
  expect(
    await admissionTransaction(
      api,
      id,
      async (tx) => (await tx.query("SELECT 1")).rowCount,
    ),
  ).toBe(1);
}, 10000);

it("survives server termination of an idle transaction and gets a usable replacement connection", async () => {
  const id = randomUUID();
  await expect(
    admissionTransaction(api, id, async (tx) => {
      await tx.query("INSERT INTO organizations(id,name) VALUES ($1,'idle')", [
        id,
      ]);
      const closed = new Promise<void>((resolve) => tx.once("end", resolve));
      // Exercise the real idle timeout without pausing CI for the full budget.
      await tx.query("SET LOCAL idle_in_transaction_session_timeout='200ms'");
      await closed;
    }),
  ).rejects.toThrow();
  expect(
    (await api.query("SELECT id FROM organizations WHERE id=$1", [id]))
      .rowCount,
  ).toBe(0);
});
