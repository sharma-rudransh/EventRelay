import type { Pool } from "pg";

// One read-only statement gives backlog and recent attempts the same snapshot.
export async function queueDetails(db: Pool) {
  const { rows } = await db.query(`
    WITH recent AS MATERIALIZED (
      SELECT a.number, a.outcome, a.started_at, d.endpoint_id, d.event_id
      FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id
      WHERE a.started_at >= statement_timestamp() - interval '15 minutes'
        AND a.started_at <= statement_timestamp()
    ), failures AS (
      SELECT endpoint_id AS "endpointId", count(*) AS "failedAttempts"
      FROM recent WHERE outcome = 'failed'
      GROUP BY endpoint_id ORDER BY count(*) DESC, endpoint_id LIMIT 10
    )
    SELECT statement_timestamp() AS "asOf",
      (SELECT age_ms FROM queue_due_metric) AS "oldestDueAgeMs",
      (SELECT json_build_object(
        'due', count(*) FILTER (WHERE available_at <= statement_timestamp()),
        'scheduled', count(*) FILTER (WHERE available_at > statement_timestamp()))
       FROM deliveries WHERE state = 'retry_wait') AS retries,
      (SELECT json_build_object('samples', count(*), 'p95Ms',
        percentile_disc(0.95) WITHIN GROUP (ORDER BY
          floor(extract(epoch FROM (a.started_at - e.created_at)) * 1000)))
       FROM recent a JOIN events e ON e.id = a.event_id WHERE a.number = 1) AS "firstAttemptWait",
      (SELECT json_build_object(
        'delivered', count(*) FILTER (WHERE outcome = 'delivered'),
        'failed', count(*) FILTER (WHERE outcome = 'failed'),
        'abandoned', count(*) FILTER (WHERE outcome = 'abandoned'),
        'unfinished', count(*) FILTER (WHERE outcome IS NULL))
       FROM recent) AS "attemptsLast15Minutes",
      COALESCE((SELECT json_agg(f ORDER BY "failedAttempts" DESC, "endpointId")
        FROM failures f), '[]'::json) AS "endpointsWithFailures"
  `);
  return rows[0];
}
