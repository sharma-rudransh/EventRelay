import type { Pool } from "pg";

export const mockEndpoint = "http://127.0.0.1:4000/webhooks";

export async function subscribeEndpoint(
  db: Pool,
  org: string,
  owner: string,
  type: string,
) {
  const result = await db.query<{ id: string }>(
    `INSERT INTO endpoints (organization_id, url, event_type)
     SELECT organization_id, $3, $4 FROM memberships
     WHERE organization_id = $1 AND user_id = $2 AND role = 'owner' RETURNING id`,
    [org, owner, mockEndpoint, type],
  );
  return result.rows.at(0);
}

export async function publishEvent(
  db: Pool,
  org: string,
  key: string,
  type: string,
  data: Record<string, unknown>,
) {
  const args = [org, key, type, JSON.stringify(data)];
  const inserted = await db.query<{ id: string }>(
    `WITH accepted AS (
       INSERT INTO events (organization_id, idempotency_key, type, data) VALUES ($1,$2,$3,$4)
       ON CONFLICT (organization_id, idempotency_key) DO NOTHING RETURNING id, organization_id, type
     ), fanout AS (
       INSERT INTO deliveries (organization_id, event_id, endpoint_id)
       SELECT a.organization_id, a.id, ep.id FROM accepted a
       JOIN endpoints ep ON ep.organization_id = a.organization_id AND ep.event_type = a.type
     ) SELECT id FROM accepted`,
    args,
  );
  if (inserted.rowCount) return { status: 202, id: inserted.rows[0].id };
  // A new statement sees the winner of a concurrent insert under READ COMMITTED.
  const prior = await db.query<{ id: string }>(
    `SELECT id FROM events WHERE organization_id = $1 AND idempotency_key = $2 AND type = $3 AND data = $4::jsonb`,
    args,
  );
  return prior.rowCount
    ? { status: 200, id: prior.rows[0].id }
    : { status: 409 };
}

export async function deliveryHistory(db: Pool, org: string, event: string) {
  const result = await db.query<{ deliveries: unknown[] }>(
    `SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', d.id, 'endpointId', d.endpoint_id, 'state', d.state,
        'nextAttemptAt', CASE WHEN d.state = 'retry_wait' THEN d.available_at END,
        'replays', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'afterAttempt', r.after_attempt, 'requestedAt', r.requested_at) ORDER BY r.after_attempt)
          FROM delivery_replays r WHERE r.delivery_id = d.id), '[]'::jsonb),
        'attempts', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'number', a.number, 'startedAt', a.started_at, 'finishedAt', a.finished_at,
          'outcome', a.outcome, 'httpStatus', a.http_status) ORDER BY a.number)
          FROM delivery_attempts a WHERE a.delivery_id = d.id), '[]'::jsonb))
        ORDER BY d.id) FROM deliveries d WHERE d.event_id = e.id), '[]'::jsonb) AS deliveries
     FROM events e WHERE e.id = $2 AND e.organization_id = $1`,
    [org, event],
  );
  return result.rows.at(0);
}
