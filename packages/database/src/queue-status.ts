import type { Pool } from "pg";

export async function queueStatus(db: Pool) {
  const query = {
    text: "SELECT age_ms FROM queue_due_metric",
    query_timeout: 2000,
  };
  const { rows } = await db.query<{ age_ms: number }>(query);
  return { oldestDueAgeMs: rows[0]?.age_ms ?? null };
}
