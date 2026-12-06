import type { Pool, PoolClient } from "pg";
import {
  admissionTransaction,
  fitsPublishQueue,
  lockTenant,
  tenantLimits,
} from "./admission.ts";

export const mockEndpoint = "http://127.0.0.1:4000/webhooks";

type PublishResult =
  | { status: 200 | 202; id: string; error?: never }
  | { status: 404; id?: never; error: "not_found" }
  | { status: 409; id?: never; error?: never }
  | {
      status: 429;
      id?: never;
      error: "publish_rate_limited" | "delivery_queue_full";
    };

export async function subscribeEndpoint(
  db: Pool,
  org: string,
  owner: string,
  type: string,
) {
  return admissionTransaction(db, `${org}/${owner}`, async (tx) => {
    if (!(await lockTenant(tx, org, owner))) return;
    const endpoints = await tx.query(
      "SELECT 1 FROM endpoints WHERE organization_id=$1 LIMIT $2",
      [org, tenantLimits.subscriptions],
    );
    if (endpoints.rows.length >= tenantLimits.subscriptions)
      return "limit" as const;
    const result = await tx.query<{ id: string }>(
      `INSERT INTO endpoints (organization_id, url, event_type)
     SELECT organization_id, $3, $4 FROM memberships
     WHERE organization_id = $1 AND user_id = $2 AND role = 'owner' RETURNING id`,
      [org, owner, mockEndpoint, type],
    );
    return result.rows.at(0);
  });
}

export async function publishEvent(
  db: Pool,
  org: string,
  key: string,
  type: string,
  data: Record<string, unknown>,
  session?: {
    owner: string;
    lab?: { endpoint: string; scenario: "retry_once" | "reject" };
  },
): Promise<PublishResult> {
  const lab = session?.lab;
  const args = [org, key, type, JSON.stringify(data)];
  async function settled(
    connection: Pool | PoolClient,
  ): Promise<PublishResult | undefined> {
    const prior = await connection.query<{ id: string; matches: boolean }>(
      `SELECT id, type=$3 AND data=$4::jsonb AS matches FROM events WHERE organization_id=$1 AND idempotency_key=$2`,
      args,
    );
    if (prior.rowCount)
      return prior.rows[0].matches
        ? { status: 200, id: prior.rows[0].id }
        : { status: 409 };
  }
  // Session callers must pass the owner check even for an already accepted key.
  const existing = !session && (await settled(db));
  if (existing) return existing;
  return admissionTransaction<PublishResult>(
    db,
    session ? `${org}/${session.owner}` : org,
    async (tx) => {
      if (!(await lockTenant(tx, org, session?.owner)))
        return { status: 404, error: "not_found" };
      const winner = await settled(tx);
      if (winner) return winner;
      const recent = await tx.query(
        "SELECT 1 FROM events WHERE organization_id=$1 AND created_at > statement_timestamp() - interval '1 minute' LIMIT $2",
        [org, tenantLimits.eventsPerMinute],
      );
      if (recent.rows.length >= tenantLimits.eventsPerMinute)
        return { status: 429, error: "publish_rate_limited" };
      const endpoints = await tx.query<{ id: string }>(
        "SELECT id FROM endpoints WHERE organization_id=$1 AND enabled AND (($4::uuid IS NULL AND event_type=$2) OR (id=$4 AND url=$5)) LIMIT $3",
        [
          org,
          type,
          tenantLimits.activeDeliveries + 1,
          lab?.endpoint ?? null,
          mockEndpoint,
        ],
      );
      if (lab && !endpoints.rowCount)
        return { status: 404, error: "not_found" };
      if (!(await fitsPublishQueue(tx, org, endpoints.rows.length)))
        return { status: 429, error: "delivery_queue_full" };
      const inserted = await tx.query<{ id: string }>(
        "INSERT INTO events (organization_id,idempotency_key,type,data,created_at,lab_scenario) VALUES ($1,$2,$3,$4,clock_timestamp(),$5) RETURNING id",
        [...args, lab?.scenario ?? null],
      );
      const id = inserted.rows[0].id;
      await tx.query(
        "INSERT INTO deliveries (organization_id,event_id,endpoint_id) SELECT $1,$2,unnest($3::uuid[])",
        [org, id, endpoints.rows.map((ep) => ep.id)],
      );
      return { status: 202, id };
    },
  );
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
