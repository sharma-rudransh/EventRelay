import type { Pool } from "pg";
import { transaction } from "./admission.ts";

export async function retentionCycle(db: Pool, signal: AbortSignal) {
  const deadline = performance.now() + 2000;
  const totals = { batches: 0, examined: 0, eligible: 0, deleted: 0 };
  while (
    !signal.aborted &&
    totals.batches < 6 &&
    performance.now() < deadline
  ) {
    const batch = await retentionBatch(db, "apply");
    totals.batches++;
    totals.examined += batch.examined;
    totals.eligible += batch.eligible;
    totals.deleted += batch.deleted;
    if (batch.examined < 50) break;
  }
  // Include locked rows in the lag signal; never scan the full history to count it.
  const {
    rows: [lag],
  } = await db.query<{ due: number; oldestSeconds: number }>(`
    SELECT count(*)::int AS due,
      coalesce(floor(extract(epoch FROM statement_timestamp()-min(retention_check_at))),0)::float8 AS "oldestSeconds"
    FROM (SELECT retention_check_at FROM events WHERE retention_check_at<=statement_timestamp()
          ORDER BY retention_check_at,id LIMIT 10001) backlog`);
  return { ...totals, ...lag };
}

export async function retentionBatch(db: Pool, mode: "preview" | "apply") {
  const apply = mode === "apply";
  return transaction(db, async (tx) => {
    if (!apply) await tx.query("SET TRANSACTION READ ONLY");
    const candidates = await tx.query<{ id: string }>(
      `SELECT id FROM events WHERE retention_check_at <= statement_timestamp()
       ORDER BY retention_check_at, id LIMIT 50 ${apply ? "FOR UPDATE SKIP LOCKED" : ""}`,
    );
    const ids = candidates.rows.map(({ id }) => id);
    if (!ids.length) return { examined: 0, eligible: 0, deleted: 0 };

    // Take a fresh snapshot after locking parents: no new delivery can attach
    // via its foreign key. Replay, claim and finish all lock the delivery row.
    // Never treat a skipped sibling as absent when deciding to cascade.
    const assessment = `WITH children AS MATERIALIZED (
        SELECT event_id, state, state_changed_at FROM deliveries
        WHERE event_id=ANY($1::uuid[]) ${apply ? "FOR UPDATE SKIP LOCKED" : ""}
      ), assessment AS MATERIALIZED (
        SELECT e.id, CASE
          WHEN count(c.event_id) <> (SELECT count(*) FROM deliveries d WHERE d.event_id=e.id)
            THEN statement_timestamp() + interval '1 minute'
          WHEN bool_or(c.state NOT IN ('delivered','dead_letter','canceled'))
            THEN statement_timestamp() + interval '1 hour'
          ELSE greatest(e.created_at, max(c.state_changed_at)) + interval '720 hours'
        END AS next_check
        FROM events e LEFT JOIN children c ON c.event_id=e.id
        WHERE e.id=ANY($1::uuid[]) GROUP BY e.id
      )`;
    if (!apply) {
      const preview = await tx.query<{ eligible: number }>(
        `${assessment} SELECT count(*)::int AS eligible FROM assessment
         WHERE next_check <= statement_timestamp()`,
        [ids],
      );
      return {
        examined: ids.length,
        eligible: preview.rows[0].eligible,
        deleted: 0,
      };
    }
    const deleted = await tx.query(
      `${assessment}, postponed AS (
         UPDATE events e SET retention_check_at=a.next_check FROM assessment a
         WHERE e.id=a.id AND a.next_check > statement_timestamp()
       ) DELETE FROM events e USING assessment a
         WHERE e.id=a.id AND a.next_check <= statement_timestamp()`,
      [ids],
    );
    return {
      examined: ids.length,
      eligible: deleted.rowCount!,
      deleted: deleted.rowCount!,
    };
  });
}
