import { randomUUID } from "node:crypto";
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
