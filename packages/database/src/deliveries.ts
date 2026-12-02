import type { Pool } from "pg";

export interface Claim {
  id: string;
  event_id: string;
  attempt_count: number;
  url: string;
  type: string;
  data: Record<string, unknown>;
}

export async function claimDelivery(db: Pool) {
  const result = await db.query<Claim>(
    `WITH candidate AS (
       SELECT id FROM deliveries WHERE state IN ('pending','processing') AND available_at <= now()
       ORDER BY available_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
     ), claimed AS (
       UPDATE deliveries d SET state = 'processing', available_at = clock_timestamp() + interval '30 seconds',
         attempt_count = attempt_count + 1 FROM candidate c WHERE d.id = c.id RETURNING d.*
     ), abandoned AS (
       UPDATE delivery_attempts a SET finished_at = clock_timestamp(), outcome = 'abandoned'
       FROM claimed c WHERE a.delivery_id = c.id AND a.number = c.attempt_count - 1 AND a.outcome IS NULL
     ), started AS (
       INSERT INTO delivery_attempts (delivery_id, number, started_at)
       SELECT id, attempt_count, clock_timestamp() FROM claimed
     ) SELECT c.id, c.event_id, c.attempt_count, ep.url, e.type, e.data
       FROM claimed c JOIN events e ON e.id = c.event_id JOIN endpoints ep ON ep.id = c.endpoint_id`,
  );
  return result.rows.at(0);
}

export async function finishDelivery(
  db: Pool,
  claim: Claim,
  status: number | null,
) {
  const outcome =
    status !== null && status >= 200 && status < 300 ? "delivered" : "failed";
  const result = await db.query(
    `WITH owned AS MATERIALIZED (
       SELECT id, available_at FROM deliveries
       WHERE id = $1 AND state = 'processing' AND attempt_count = $2 FOR UPDATE
     ), finished AS (
       -- Check the live deadline after acquiring ownership of the row lock.
       UPDATE deliveries d SET state = $3 FROM owned
       WHERE d.id = owned.id AND owned.available_at > clock_timestamp()
       RETURNING d.id
     ) UPDATE delivery_attempts a SET outcome = $3, finished_at = clock_timestamp(), http_status = $4
       FROM finished f WHERE a.delivery_id = f.id AND a.number = $2`,
    [claim.id, claim.attempt_count, outcome, status],
  );
  return result.rowCount === 1;
}
