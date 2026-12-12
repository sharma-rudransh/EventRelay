import type { Pool, PoolClient } from "pg";
import {
  admissionTransaction,
  fitsQueue,
  lockTenant,
  tenantLimits,
  transaction,
} from "./admission.ts";

const maxBackoffMs = 300_000;
const maxReceiverWaitMs = 900_000;
export const deliveryLeaseMs = 30_000;

// Allow a delta in seconds or a standard HTTP date. Never pass an unbounded
// number or an unvalidated timestamp to SQL. DB time interprets absolute dates.
function receiverDelay(header: string | null): [number, Date | null] {
  if (!header) return [0, null];
  if (/^\d+$/.test(header))
    return [Math.min(Number(header), maxReceiverWaitMs / 1000) * 1000, null];
  if (header.length !== 29 || !header.endsWith(" GMT")) return [0, null];
  const date = new Date(header);
  return Number.isFinite(date.getTime()) && date.toUTCString() === header
    ? [0, date]
    : [0, null];
}

export interface Claim {
  id: string;
  event_id: string;
  attempt_count: number;
  cycle_attempt: number;
  url: string;
  type: string;
  lab_scenario: "retry_once" | "reject" | null;
  data: Record<string, unknown>;
}

export async function claimDelivery(
  db: Pick<Pool, "query">,
  worker?: { verifiedOnly: boolean; hosts: string[]; masterIds: string[] },
) {
  const due = `d.state IN ('pending','processing','retry_wait') AND d.available_at <= now()`;
  const eligible = worker
    ? `AND (d.stop_after_attempt OR d.retry_until<=clock_timestamp() OR EXISTS (
         SELECT 1 FROM destination_revisions r LEFT JOIN endpoint_signing_keys k
           ON (k.organization_id,k.endpoint_id)=(r.organization_id,r.endpoint_id)
         WHERE (r.organization_id,r.endpoint_id,r.revision)=(d.organization_id,d.endpoint_id,d.destination_revision)
           AND ((r.verified_challenge IS NULL AND NOT $4::boolean) OR
             (r.verified_challenge IS NOT NULL AND split_part(r.url,'/',3)=ANY($2::text[])
               AND (k.master_id IS NULL OR k.master_id=ANY($3::text[]))))))`
    : "";
  const claimFields = `d.id, d.attempt_count AS previous_number, d.retry_until <= clock_timestamp() AS expired`;
  // One tenant's entire admitted backlog cannot hide its next neighbor.
  const windowSize = tenantLimits.activeDeliveries + 1;
  // Stripe each tenant's due rows by position, offset by slots it already
  // holds. Concurrent claimers skip past one another in this shared order.
  // A newer oldest lease wins a tie so a slow in-flight send yields capacity.
  const result = await db.query<
    Claim & {
      state: "processing" | "dead_letter" | "canceled";
      lease_remaining_ms: number;
      verified_destination: boolean;
    }
  >({
    name: worker ? "claim_fair_worker_v1" : "claim_fair_v1",
    text: `WITH head AS MATERIALIZED (
       SELECT d.id,d.organization_id,d.available_at FROM deliveries d
       WHERE ${due} ${eligible}
       ORDER BY d.available_at,d.id LIMIT ${windowSize}
     ), leases AS (
       SELECT org.organization_id, count(l.id) AS live, min(l.available_at) AS oldest_lease
       FROM (SELECT DISTINCT organization_id FROM head) org LEFT JOIN deliveries l
         ON l.organization_id=org.organization_id AND l.state='processing' AND l.available_at>now()
       GROUP BY org.organization_id
     ), ranked AS (
       SELECT h.*, oldest_lease, live + row_number() OVER
         (PARTITION BY h.organization_id ORDER BY h.available_at,h.id) AS turn
       FROM head h JOIN leases USING (organization_id)
     ), preferred AS (
       SELECT ${claimFields} FROM ranked r JOIN deliveries d ON d.id=r.id
       WHERE ${due}
       ORDER BY r.turn,r.oldest_lease DESC NULLS FIRST,r.available_at,r.id
       LIMIT 1 FOR UPDATE OF d SKIP LOCKED
     ), overflow AS (
       -- If the entire window was locked, retain the old skip-locked behavior
       -- for available work beyond it. Never lock the whole lookahead window.
       SELECT ${claimFields} FROM deliveries d WHERE NOT EXISTS (SELECT FROM preferred)
         AND (SELECT count(*) FROM head)=${windowSize} AND ${due} ${eligible}
       ORDER BY d.available_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED
     ), candidate AS (
       SELECT * FROM preferred UNION ALL SELECT * FROM overflow
     ), claimed AS (
       UPDATE deliveries d
        SET state = CASE WHEN d.stop_after_attempt THEN 'canceled' WHEN c.expired THEN 'dead_letter' ELSE 'processing' END,
          available_at = clock_timestamp() + $1 * interval '1 millisecond',
          -- Even if the whole cycle elapsed before its first claim, record
          -- that abandoned claim so an owner can replay this distinct cycle.
          attempt_count = CASE WHEN d.stop_after_attempt OR (c.expired AND c.previous_number > d.cycle_start)
            THEN c.previous_number ELSE c.previous_number + 1 END
        FROM candidate c WHERE d.id = c.id RETURNING d.id,d.organization_id,d.event_id,
          d.endpoint_id,d.destination_revision,d.state,d.available_at,d.attempt_count,d.cycle_start,c.previous_number
     ), abandoned AS (
       UPDATE delivery_attempts a SET finished_at = clock_timestamp(), outcome = 'abandoned'
       FROM claimed c WHERE a.delivery_id = c.id AND a.number = c.previous_number AND a.outcome IS NULL
     ), started AS (
        INSERT INTO delivery_attempts (delivery_id, number, started_at, finished_at, outcome)
        SELECT id, attempt_count, clock_timestamp(),
          CASE WHEN state='dead_letter' THEN clock_timestamp() END,
          CASE WHEN state='dead_letter' THEN 'abandoned' END
        FROM claimed WHERE attempt_count > previous_number
      ) SELECT c.state, c.id, c.event_id, c.attempt_count, c.attempt_count - c.cycle_start AS cycle_attempt,
          greatest(0, extract(epoch FROM c.available_at - clock_timestamp()) * 1000)::int AS lease_remaining_ms,
           ep.url, ep.verified_challenge IS NOT NULL AS verified_destination, e.type, e.data, e.lab_scenario
         FROM claimed c JOIN events e ON e.id = c.event_id JOIN destination_revisions ep
         ON (ep.organization_id,ep.endpoint_id,ep.revision)=(c.organization_id,c.endpoint_id,c.destination_revision)`,
    values: worker
      ? [deliveryLeaseMs, worker.hosts, worker.masterIds, worker.verifiedOnly]
      : [deliveryLeaseMs],
  });
  const row = result.rows.at(0);
  // null means we retired expired work; undefined means no work was due.
  return row && row.state !== "processing" ? null : row;
}

type AttemptKey = {
  org: string;
  endpoint: string;
  revision: number;
  master_id: string;
  sealed: Buffer;
};
// Use the same authority and ownership checks before binding and before sending.
async function lockAttempt(
  tx: PoolClient,
  claim: Claim,
  boundRevision: number | null,
) {
  return (
    await tx.query<AttemptKey & { remaining: number }>(
      `
       SELECT d.organization_id AS org,d.endpoint_id AS endpoint,k.revision,k.master_id,k.sealed,
         floor(extract(epoch FROM d.available_at-clock_timestamp())*1000)::int AS remaining
      FROM deliveries d JOIN destination_revisions r ON
        (r.organization_id,r.endpoint_id,r.revision)=(d.organization_id,d.endpoint_id,d.destination_revision)
      JOIN endpoints e ON e.organization_id=d.organization_id AND e.id=d.endpoint_id
       JOIN endpoint_signing_keys k ON k.organization_id=e.organization_id AND k.endpoint_id=e.id
       JOIN delivery_attempts a ON a.delivery_id=d.id AND a.number=d.attempt_count
      WHERE d.id=$1 AND d.state='processing' AND d.attempt_count=$2 AND NOT d.stop_after_attempt
        AND d.available_at>clock_timestamp() AND r.verified_challenge IS NOT NULL AND r.url=$3
         AND e.retired_at IS NULL AND k.sealed IS NOT NULL AND a.outcome IS NULL
         AND a.signing_revision IS NOT DISTINCT FROM $4::int
       FOR SHARE OF e,k NOWAIT FOR UPDATE OF d,a NOWAIT`,
      [claim.id, claim.attempt_count, claim.url, boundRevision],
    )
  ).rows[0];
}

export async function dispatchAttempt(
  db: Pool,
  claim: Claim,
  start: (key: AttemptKey, deadline: number) => void,
) {
  const revision = await transaction(db, async (tx) => {
    const key = await lockAttempt(tx, claim, null);
    if (!key) return null;
    const bound = await tx.query(
      `
       UPDATE delivery_attempts a SET signing_revision=$3 FROM deliveries d
       WHERE a.delivery_id=d.id AND d.id=$1 AND a.number=$2 AND d.available_at>clock_timestamp()`,
      [claim.id, claim.attempt_count, key.revision],
    );
    return bound.rowCount ? key.revision : null;
  });
  if (revision === null) return false;
  // The audit record must survive loss of the dispatch transaction. Re-lock
  // after its commit: rotation, revocation or lease expiry may have won the gap.
  return transaction(db, async (tx) => {
    const before = performance.now();
    const key = await lockAttempt(tx, claim, revision);
    if (!key) return false;
    if (key.revision !== revision)
      throw new Error("signing revision changed before dispatch");
    const deadline = before + key.remaining;
    if (performance.now() >= deadline) throw Error("lease expired");
    start(key, deadline);
    return true;
  });
}

export async function finishDelivery(
  db: Pool,
  claim: Claim,
  status: number | null,
  blockedDestination = false,
  retryAfter: string | null = null,
) {
  const outcome =
    status !== null && status >= 200 && status < 300 ? "delivered" : "failed";
  const transient =
    !blockedDestination &&
    (status === null ||
      [408, 425, 429].includes(status) ||
      (status >= 500 && status <= 599));
  const state =
    outcome === "delivered"
      ? "delivered"
      : transient
        ? "retry_wait"
        : "dead_letter";
  const ceiling = Math.min(
    maxBackoffMs,
    1000 * 2 ** Math.min(9, claim.cycle_attempt - 1),
  );
  const [hintMs, hintDate] = receiverDelay(transient ? retryAfter : null);
  const delayMs = transient
    ? Math.max(hintMs, Math.round(ceiling * (0.5 + Math.random() / 2)))
    : 0;
  const result = await db.query(
    `WITH owned AS MATERIALIZED (
       SELECT id, available_at, retry_until, stop_after_attempt FROM deliveries
       WHERE id = $1 AND state = 'processing' AND attempt_count = $2 FOR UPDATE
     ), schedule AS MATERIALIZED (
       SELECT owned.*, least(
         greatest(clock_timestamp() + $5 * interval '1 millisecond', $7::timestamptz),
         clock_timestamp() + $8 * interval '1 millisecond'
       ) AS due
       FROM owned
     ), finished AS (
       -- Check the live deadline after acquiring ownership of the row lock.
       UPDATE deliveries d SET state = CASE WHEN $3='retry_wait' AND s.stop_after_attempt THEN 'canceled'
         WHEN $3 = 'retry_wait' AND s.due >= s.retry_until
         THEN 'dead_letter' ELSE $3 END, available_at = least(s.due,s.retry_until)
       FROM schedule s WHERE d.id = s.id AND s.available_at > clock_timestamp()
       RETURNING d.id
     ) UPDATE delivery_attempts a SET outcome = $6, finished_at = clock_timestamp(), http_status = $4
       FROM finished f WHERE a.delivery_id = f.id AND a.number = $2`,
    [
      claim.id,
      claim.attempt_count,
      state,
      status,
      delayMs,
      outcome,
      hintDate,
      maxReceiverWaitMs,
    ],
  );
  return result.rowCount === 1;
}

export async function replayDelivery(
  db: Pool,
  org: string,
  id: string,
  user: string,
  afterAttempt: number,
  expectedCurrentRevision?: number,
) {
  return admissionTransaction(db, `${org}/${user}`, async (tx) => {
    if (!(await lockTenant(tx, org, user))) return 404;
    const canQueue = await fitsQueue(tx, org, 1);
    const result = await tx.query<{
      state: string;
      attempt_count: number;
      already_replayed: boolean;
      retired_at: Date | null;
      current_revision: number;
    }>(
      `WITH owned AS MATERIALIZED (
       SELECT d.id, d.state, d.attempt_count, ep.retired_at, ep.current_revision FROM deliveries d JOIN endpoints ep ON ep.id=d.endpoint_id JOIN memberships m ON m.organization_id = d.organization_id
       WHERE d.id = $1 AND d.organization_id = $2 AND m.user_id = $3 AND m.role = 'owner'
       FOR UPDATE OF d
     ), replayed AS (
       UPDATE deliveries d SET state = 'pending', available_at = clock_timestamp(), retry_until = DEFAULT, cycle_start = d.attempt_count
        FROM owned WHERE d.id = owned.id AND owned.state = 'dead_letter' AND owned.retired_at IS NULL
           AND owned.attempt_count = $5 AND $4::boolean
           AND ($6::int IS NULL OR owned.current_revision=$6)
       RETURNING d.id, d.attempt_count
     ), audited AS (
       INSERT INTO delivery_replays (delivery_id, after_attempt, requested_by)
       SELECT id, attempt_count, $3 FROM replayed
       ) SELECT state, attempt_count, retired_at, current_revision, EXISTS (
          SELECT 1 FROM delivery_replays r WHERE r.delivery_id = owned.id AND r.after_attempt = $5
        ) AS already_replayed FROM owned`,
      [id, org, user, canQueue, afterAttempt, expectedCurrentRevision ?? null],
    );
    const delivery = result.rows.at(0);
    if (!delivery) return 404;
    if (delivery.already_replayed) return 200;
    if (
      expectedCurrentRevision !== undefined &&
      delivery.current_revision !== expectedCurrentRevision
    )
      return 409;
    if (delivery.retired_at) return 409;
    if (
      delivery.state !== "dead_letter" ||
      delivery.attempt_count !== afterAttempt
    )
      return 409;
    return canQueue ? 202 : 429;
  });
}
