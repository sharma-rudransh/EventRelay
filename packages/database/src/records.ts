import type { Pool, PoolClient } from "pg";

type Connection = Pool | PoolClient;
type EventData = Record<string, unknown>;

export async function saveEvent(
  db: Connection,
  organizationId: string,
  type: string,
  data: EventData,
) {
  const result = await db.query<{ id: string }>(
    "INSERT INTO events (organization_id, type, data) VALUES ($1, $2, $3) RETURNING id",
    [organizationId, type, JSON.stringify(data)],
  );
  return result.rows[0].id;
}

export async function findEvent(
  db: Connection,
  organizationId: string,
  id: string,
) {
  const result = await db.query<{ id: string; type: string; data: EventData }>(
    "SELECT id, type, data FROM events WHERE organization_id = $1 AND id = $2",
    [organizationId, id],
  );
  return result.rows.at(0) ?? null;
}

export async function saveEndpoint(
  db: Connection,
  organizationId: string,
  url: string,
) {
  const result = await db.query<{ id: string }>(
    "INSERT INTO endpoints (organization_id, url) VALUES ($1, $2) RETURNING id",
    [organizationId, url],
  );
  return result.rows[0].id;
}

export async function findEndpoint(
  db: Connection,
  organizationId: string,
  id: string,
) {
  const result = await db.query<{ id: string; url: string }>(
    "SELECT id, url FROM endpoints WHERE organization_id = $1 AND id = $2",
    [organizationId, id],
  );
  return result.rows.at(0) ?? null;
}
