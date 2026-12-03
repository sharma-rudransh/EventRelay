import type { Pool } from "pg";
import { admissionTransaction, fitsQueue, lockTenant } from "./admission.ts";

const maxAttempts = 3;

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

export async function claimDelivery(db: Pool) {
  const result = await db.query<
    Claim & { state: "processing" | "dead_letter" }
  >(
    `WITH candidate AS (
       SELECT id, attempt_count AS previous_number,
         (state = 'processing' AND attempt_count - cycle_start >= $1) AS exhausted
       FROM deliveries WHERE state IN ('pending','processing','retry_wait') AND available_at <= now()
       ORDER BY available_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
     ), claimed AS (
       UPDATE deliveries d
       SET state = CASE WHEN c.exhausted THEN 'dead_letter' ELSE 'processing' END,
         available_at = clock_timestamp() + interval '30 seconds',
         attempt_count = CASE WHEN c.exhausted THEN c.previous_number ELSE c.previous_number + 1 END
       FROM candidate c WHERE d.id = c.id RETURNING d.*, c.previous_number
     ), abandoned AS (
       UPDATE delivery_attempts a SET finished_at = clock_timestamp(), outcome = 'abandoned'
       FROM claimed c WHERE a.delivery_id = c.id AND a.number = c.previous_number AND a.outcome IS NULL
     ), started AS (
       INSERT INTO delivery_attempts (delivery_id, number, started_at)
       SELECT id, attempt_count, clock_timestamp() FROM claimed WHERE state = 'processing'
      ) SELECT c.state, c.id, c.event_id, c.attempt_count, c.attempt_count - c.cycle_start AS cycle_attempt, ep.url, e.type, e.data, e.lab_scenario
        FROM claimed c JOIN events e ON e.id = c.event_id JOIN endpoints ep ON ep.id = c.endpoint_id`,
    [maxAttempts],
  );
  const row = result.rows.at(0);
  // null means we retired an exhausted lease; undefined means no work was due.
  return row?.state === "dead_letter" ? null : row;
}

export async function finishDelivery(
  db: Pool,
  claim: Claim,
  status: number | null,
  blockedDestination = false,
) {
  const outcome =
    status !== null && status >= 200 && status < 300 ? "delivered" : "failed";
  const transient =
    !blockedDestination &&
    (status === null ||
      [408, 425, 429].includes(status) ||
      (status >= 500 && status <= 599));
  const retry = transient && claim.cycle_attempt < maxAttempts;
  const state =
    outcome === "delivered"
      ? "delivered"
      : retry
        ? "retry_wait"
        : "dead_letter";
  // Equal jitter: 500–1000 ms after attempt one, 1000–2000 ms after attempt two.
  const delayMs = retry
    ? Math.round(500 * 2 ** (claim.cycle_attempt - 1) * (1 + Math.random()))
    : 0;
  const result = await db.query(
    `WITH owned AS MATERIALIZED (
       SELECT id, available_at FROM deliveries
       WHERE id = $1 AND state = 'processing' AND attempt_count = $2 FOR UPDATE
     ), finished AS (
       -- Check the live deadline after acquiring ownership of the row lock.
       UPDATE deliveries d SET state = $3, available_at = clock_timestamp() + $5 * interval '1 millisecond' FROM owned
       WHERE d.id = owned.id AND owned.available_at > clock_timestamp()
       RETURNING d.id
     ) UPDATE delivery_attempts a SET outcome = $6, finished_at = clock_timestamp(), http_status = $4
       FROM finished f WHERE a.delivery_id = f.id AND a.number = $2`,
    [claim.id, claim.attempt_count, state, status, delayMs, outcome],
  );
  return result.rowCount === 1;
}

export async function replayDelivery(
  db: Pool,
  org: string,
  id: string,
  user: string,
  afterAttempt: number,
) {
  return admissionTransaction(db, `${org}/${user}`, async (tx) => {
    if (!(await lockTenant(tx, org, user))) return 404;
    const canQueue = await fitsQueue(tx, org, 1);
    const result = await tx.query<{
      state: string;
      attempt_count: number;
      already_replayed: boolean;
    }>(
      `WITH owned AS MATERIALIZED (
       SELECT d.id, d.state, d.attempt_count FROM deliveries d JOIN memberships m ON m.organization_id = d.organization_id
       WHERE d.id = $1 AND d.organization_id = $2 AND m.user_id = $3 AND m.role = 'owner'
       FOR UPDATE OF d
     ), replayed AS (
       UPDATE deliveries d SET state = 'pending', available_at = clock_timestamp(), cycle_start = d.attempt_count
        FROM owned WHERE d.id = owned.id AND owned.state = 'dead_letter'
          AND owned.attempt_count = $5 AND $4::boolean
       RETURNING d.id, d.attempt_count
     ), audited AS (
       INSERT INTO delivery_replays (delivery_id, after_attempt, requested_by)
       SELECT id, attempt_count, $3 FROM replayed
      ) SELECT state, attempt_count, EXISTS (
          SELECT 1 FROM delivery_replays r WHERE r.delivery_id = owned.id AND r.after_attempt = $5
        ) AS already_replayed FROM owned`,
      [id, org, user, canQueue, afterAttempt],
    );
    const delivery = result.rows.at(0);
    if (!delivery) return 404;
    if (delivery.already_replayed) return 200;
    if (
      delivery.state !== "dead_letter" ||
      delivery.attempt_count !== afterAttempt
    )
      return 409;
    return canQueue ? 202 : 429;
  });
}
