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

it("upgrades a previously failed delivery without resending it or changing its attempts", async () => {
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
    const endpoint = await saveEndpoint(
      connection,
      organizationId,
      "http://127.0.0.1:4000/webhooks",
    );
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
