import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";
import {
  findEndpoint,
  findEvent,
  saveEndpoint,
  saveEvent,
} from "../src/records.ts";

const pool = createPool();
const organizationId = randomUUID();
const otherOrganizationId = randomUUID();

beforeAll(async () => {
  await migrate(pool);
  await pool.query(
    "INSERT INTO organizations (id, name) VALUES ($1, $2), ($3, $4)",
    [
      organizationId,
      "integration test A",
      otherOrganizationId,
      "integration test B",
    ],
  );
});

afterAll(async () => {
  try {
    await pool.query("DELETE FROM events WHERE organization_id = $1", [
      organizationId,
    ]);
    await pool.query("DELETE FROM endpoints WHERE organization_id = $1", [
      organizationId,
    ]);
    await pool.query("DELETE FROM organizations WHERE id IN ($1, $2)", [
      organizationId,
      otherOrganizationId,
    ]);
  } finally {
    await pool.end();
  }
});

it("can rerun the migrations concurrently", async () => {
  expect(await Promise.all([migrate(pool), migrate(pool)])).toEqual([[], []]);
});

it("preserves terminal history on upgrade and dates active retry windows from enqueue or the latest replay", async () => {
  const connection = await pool.connect();
  const schema = "upgrade_" + randomUUID().replaceAll("-", "");
  const apply = async (name: string) =>
    connection.query(
      await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    );
  try {
    await connection.query("BEGIN");
    await connection.query("CREATE SCHEMA " + schema);
    await connection.query("SET LOCAL search_path TO " + schema);
    for (const file of [
      "001_initial.sql",
      "002_tenant_access.sql",
      "003_auth_sessions.sql",
      "004_ingestion.sql",
    ])
      await apply(file);
    await connection.query(
      "INSERT INTO organizations (id, name) VALUES ($1,'Upgrade test')",
      [organizationId],
    );
    const event = await saveEvent(connection, organizationId, "test", {});
    const legacyEndpoint = async () =>
      (
        await connection.query(
          "INSERT INTO endpoints(organization_id,url) VALUES($1,'http://127.0.0.1:4000/webhooks') RETURNING id",
          [organizationId],
        )
      ).rows[0].id;
    const endpoint = await legacyEndpoint();
    const delivery = await connection.query(
      "INSERT INTO deliveries (organization_id,event_id,endpoint_id,state,attempt_count) VALUES ($1,$2,$3,'failed',1) RETURNING id",
      [organizationId, event, endpoint],
    );
    await connection.query(
      "INSERT INTO delivery_attempts (delivery_id,number,finished_at,outcome,http_status) VALUES ($1,1,now(),'failed',503)",
      [delivery.rows[0].id],
    );
    const attempts = () => connection.query("SELECT * FROM delivery_attempts");
    const before = await attempts();
    await apply("005_delivery_reliability.sql");
    expect(
      (
        await connection.query(
          "SELECT id,state,attempt_count,cycle_start FROM deliveries",
        )
      ).rows,
    ).toEqual([
      {
        id: delivery.rows[0].id,
        state: "dead_letter",
        attempt_count: 1,
        cycle_start: 0,
      },
    ]);
    expect((await attempts()).rows).toEqual(before.rows);
    await apply("006_tenant_admission.sql");
    await apply("007_dashboard.sql");
    await connection.query(
      "UPDATE events SET created_at=now()-interval '3 hours' WHERE id=$1",
      [event],
    );
    const queueLegacy = async (replayed: boolean) => {
      const ep = await legacyEndpoint();
      const {
        rows: [row],
      } = await connection.query(
        "INSERT INTO deliveries(organization_id,event_id,endpoint_id,attempt_count,cycle_start) VALUES($1,$2,$3,$4,$4) RETURNING id",
        [organizationId, event, ep, replayed ? 1 : 0],
      );
      if (replayed) {
        await connection.query(
          "INSERT INTO delivery_attempts(delivery_id,number,outcome,http_status,finished_at) VALUES($1,1,'failed',410,now()-interval '3 hours')",
          [row.id],
        );
        await connection.query(
          "INSERT INTO delivery_replays(delivery_id,after_attempt,requested_at) VALUES($1,1,now()-interval '5 minutes')",
          [row.id],
        );
      }
      return row.id;
    };
    const pending = await queueLegacy(false);
    const replayed = await queueLegacy(true);
    await apply("008_retry_window.sql");
    const {
      rows: [check],
    } = await connection.query(
      `SELECT
      (SELECT retry_until=now()-interval '1 hour' FROM deliveries WHERE id=$1) AS original,
      (SELECT retry_until=now()+interval '115 minutes' FROM deliveries WHERE id=$2) AS replay,
      (SELECT state FROM deliveries WHERE id=$3) AS terminal`,
      [pending, replayed, delivery.rows[0].id],
    );
    expect(check).toEqual({
      original: true,
      replay: true,
      terminal: "dead_letter",
    });
    expect(
      (
        await connection.query(
          "SELECT * FROM delivery_attempts WHERE delivery_id=$1",
          [delivery.rows[0].id],
        )
      ).rows,
    ).toEqual(before.rows);
    await connection.query(
      "UPDATE endpoints SET event_type='test' WHERE id<>$1",
      [endpoint],
    );
    await connection.query(
      "UPDATE endpoints SET enabled=false WHERE id=(SELECT endpoint_id FROM deliveries WHERE id=$1)",
      [replayed],
    );
    await connection.query("SAVEPOINT before_endpoint_migration");
    await apply("012_endpoint_subscriptions.sql");
    expect(
      (
        await connection.query(
          "SELECT count(*)::int AS n FROM deliveries d JOIN destination_revisions r ON (d.organization_id,d.endpoint_id,d.destination_revision)=(r.organization_id,r.endpoint_id,r.revision)",
        )
      ).rows[0].n,
    ).toBe(3);
    expect(
      (
        await connection.query(
          "SELECT enabled,count(*)::int AS n FROM subscriptions s JOIN endpoints e ON e.id=s.endpoint_id GROUP BY enabled ORDER BY enabled",
        )
      ).rows,
    ).toEqual([
      { enabled: false, n: 1 },
      { enabled: true, n: 1 },
    ]);
    expect(
      (
        await connection.query(
          "SELECT count(*)::int AS n FROM delivery_replays WHERE delivery_id=$1",
          [replayed],
        )
      ).rows[0].n,
    ).toBe(1);
    await connection.query("ROLLBACK TO before_endpoint_migration");
    expect(
      (
        await connection.query("SELECT id FROM deliveries WHERE id=ANY($1)", [
          [pending, replayed, delivery.rows[0].id],
        ])
      ).rowCount,
    ).toBe(3);
  } finally {
    await connection.query("ROLLBACK");
    connection.release();
  }
});

it("reads committed records from a separate connection only for their organization", async () => {
  const writer = await pool.connect();
  try {
    const data = { orderId: "order-'1" };
    const url = "http://127.0.0.1:4000/webhooks";
    const eventId = await saveEvent(
      writer,
      organizationId,
      "order.created",
      data,
    );
    const endpointId = await saveEndpoint(writer, organizationId, url);
    expect(await findEvent(pool, organizationId, eventId)).toEqual({
      id: eventId,
      type: "order.created",
      data,
    });
    expect(await findEndpoint(pool, organizationId, endpointId)).toEqual({
      id: endpointId,
      url,
    });
    expect(await findEvent(pool, otherOrganizationId, eventId)).toBeNull();
    expect(
      await findEndpoint(pool, otherOrganizationId, endpointId),
    ).toBeNull();
  } finally {
    writer.release();
  }
});

it("rejects records that reference a missing organization", async () => {
  await expect(
    saveEndpoint(pool, randomUUID(), "http://127.0.0.1:4000/webhooks"),
  ).rejects.toMatchObject({ code: "23503" });
});

it("rolls back a valid insert when a later insert violates a constraint", async () => {
  const writer = await pool.connect();
  let id: string;
  try {
    await writer.query("BEGIN");
    id = await saveEvent(writer, organizationId, "order.created", {});
    await expect(
      saveEvent(writer, organizationId, "", {}),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    try {
      await writer.query("ROLLBACK");
    } finally {
      writer.release();
    }
  }
  expect(await findEvent(pool, organizationId, id)).toBeNull();
});
