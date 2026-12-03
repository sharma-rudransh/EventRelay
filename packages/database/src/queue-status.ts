import type { Pool } from "pg";

export async function queueStatus(db: Pool) {
  // Match the worker's due predicate and the deliveries_ready partial index.
  // Processing rows become due when their lease expires.
  const query = {
    text: `SELECT floor(extract(epoch FROM statement_timestamp() - available_at) * 1000)::float8 AS age_ms
           FROM deliveries WHERE state IN ('pending','retry_wait','processing')
             AND available_at <= statement_timestamp()
           ORDER BY available_at,id LIMIT 1`,
    query_timeout: 2000,
  };
  const { rows } = await db.query<{ age_ms: number }>(query);
  return { oldestDueAgeMs: rows[0]?.age_ms ?? null };
}
