import type { Pool, PoolClient } from "pg";
import { deliveryBody, envelopeBytes } from "../../webhooks/envelope.ts";
import {
  admissionTransaction,
  fitsPublishQueue,
  lockTenant,
  tenantLimits,
} from "./admission.ts";

export const mockEndpoint = "http://127.0.0.1:4000/webhooks";

type PublishResult =
  | { status: 413; id?: never; error: "invalid_request" }
  | { status: 401; id?: never; error: "invalid_api_key" }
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
  httpsSetup = false,
  requestId?: string,
) {
  return admissionTransaction(db, `${org}/${owner}`, async (tx) => {
    if (!(await lockTenant(tx, org, owner))) return;
    if (requestId) {
      const {
        rows: [prior],
      } = await tx.query(
        `SELECT id,creation_type,https_setup FROM endpoints
         WHERE organization_id=$1 AND creation_actor=$2 AND creation_request=$3`,
        [org, owner, requestId],
      );
      if (prior)
        return prior.creation_type === type && prior.https_setup === httpsSetup
          ? { id: prior.id as string, recovered: true }
          : ("conflict" as const);
    }
    const endpoints = await tx.query<{ active: boolean }>(
      "SELECT retired_at IS NULL AS active FROM endpoints WHERE organization_id=$1 LIMIT $2",
      [org, tenantLimits.retainedEndpoints],
    );
    if (endpoints.rows.length >= tenantLimits.retainedEndpoints)
      return "inventory_limit" as const;
    if (
      endpoints.rows.filter((ep) => ep.active).length >=
        tenantLimits.subscriptions ||
      !(await subscriptionRoom(tx, org))
    )
      return "limit" as const;
    const result = await tx.query<{ id: string }>(
      `WITH ep AS (
        INSERT INTO endpoints(organization_id,enabled,https_setup,creation_actor,creation_request,creation_type)
        VALUES($1,NOT $4,$4,$5,$6,$7) RETURNING id
      ), destination AS (
        INSERT INTO destination_revisions(organization_id,endpoint_id,revision,url) SELECT $1,id,1,$2 FROM ep
      )
      INSERT INTO subscriptions(organization_id,endpoint_id,event_type)
      SELECT $1,id,$3 FROM ep RETURNING endpoint_id AS id`,
      [
        org,
        mockEndpoint,
        type,
        httpsSetup,
        requestId ? owner : null,
        requestId,
        requestId ? type : null,
      ],
    );
    return result.rows.at(0);
  });
}

async function subscriptionRoom(tx: PoolClient, org: string) {
  const r = await tx.query(
    `SELECT 1 FROM endpoints e JOIN subscriptions s ON s.organization_id=e.organization_id AND s.endpoint_id=e.id
    WHERE e.organization_id=$1 AND e.retired_at IS NULL LIMIT $2`,
    [org, tenantLimits.subscriptions],
  );
  return r.rows.length < tenantLimits.subscriptions;
}
export async function addSubscription(
  db: Pool,
  org: string,
  owner: string,
  id: string,
  type: string,
  expectedRevision = 1,
) {
  return admissionTransaction(db, `${org}/${owner}`, async (tx) => {
    if (!(await lockTenant(tx, org, owner))) return 404;
    const ep = await tx.query(
      `SELECT current_revision, EXISTS(SELECT 1 FROM subscriptions WHERE organization_id=$1 AND endpoint_id=$2 AND event_type=$3) AS present
      FROM endpoints WHERE organization_id=$1 AND id=$2 AND retired_at IS NULL`,
      [org, id, type],
    );
    if (!ep.rowCount) return 404;
    if (ep.rows[0].current_revision !== expectedRevision) return 412;
    if (ep.rows[0].present) return 200;
    if (!(await subscriptionRoom(tx, org))) return 409;
    await tx.query("INSERT INTO subscriptions VALUES($1,$2,$3)", [
      org,
      id,
      type,
    ]);
    return 201;
  });
}

export async function publishEvent(
  db: Pool,
  org: string,
  key: string,
  type: string,
  data: Record<string, unknown>,
  authority?:
    | { keyId: string }
    | {
        owner: string;
        lab?: { endpoint: string; scenario: "retry_once" | "reject" };
      },
): Promise<PublishResult> {
  const session = authority && "owner" in authority ? authority : undefined;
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
      // Exponent notation can expand on the wire. Reserve the largest attempt
      // number for lab replays, and preserve settled requests from older builds.
      if (
        deliveryBody(
          type,
          data,
          lab ? { scenario: lab.scenario, attempt: 2147483647 } : undefined,
        ).length > envelopeBytes
      )
        return { status: 413, error: "invalid_request" };
      // The initial lookup precedes body parsing. Order new writes against
      // revocation only now, without holding a key lock during client I/O.
      if (authority && "keyId" in authority) {
        const active = await tx.query(
          `SELECT id FROM api_keys WHERE id=$1 AND organization_id=$2
           AND scope='events:publish' AND revoked_at IS NULL FOR SHARE`,
          [authority.keyId, org],
        );
        if (!active.rowCount) return { status: 401, error: "invalid_api_key" };
      }
      const recent = await tx.query(
        "SELECT 1 FROM events WHERE organization_id=$1 AND created_at > statement_timestamp() - interval '1 minute' LIMIT $2",
        [org, tenantLimits.eventsPerMinute],
      );
      if (recent.rows.length >= tenantLimits.eventsPerMinute)
        return { status: 429, error: "publish_rate_limited" };
      const endpoints = await tx.query<{
        id: string;
        current_revision: number;
      }>(
        `SELECT e.id,e.current_revision FROM endpoints e JOIN destination_revisions r
         ON (r.organization_id,r.endpoint_id,r.revision)=(e.organization_id,e.id,e.current_revision)
         WHERE e.organization_id=$1 AND e.enabled AND e.retired_at IS NULL AND
          (($4::uuid IS NULL AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.organization_id=e.organization_id AND s.endpoint_id=e.id AND s.event_type=$2))
          OR (e.id=$4 AND r.url=$5)) LIMIT $3`,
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
        "INSERT INTO deliveries (organization_id,event_id,endpoint_id,destination_revision) SELECT $1,$2,* FROM unnest($3::uuid[],$4::integer[])",
        [
          org,
          id,
          endpoints.rows.map((ep) => ep.id),
          endpoints.rows.map((ep) => ep.current_revision),
        ],
      );
      return { status: 202, id };
    },
  );
}

const historyPageSize = 25;
type HistoryRow = {
  id: string;
  endpointId: string;
  state: string;
  nextAttemptAt: string | null;
  page: {
    number: number;
    startedAt: string;
    finishedAt: string | null;
    outcome: string | null;
    httpStatus: number | null;
    signingRevision?: number;
    replayAt: string | null;
  }[];
};

export async function deliveryHistory(
  db: Pool,
  org: string,
  event: string,
  cursor?: { delivery: string; before: number },
) {
  // Seek backwards within each delivery's primary key, with one lookahead.
  // A replay belongs to the page of the attempt that authorized it.
  const result = await db.query<{ deliveries: HistoryRow[] }>(
    `SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object(
       'id', d.id, 'endpointId', d.endpoint_id, 'state', d.state,
       'nextAttemptAt', CASE WHEN d.state = 'retry_wait' THEN d.available_at END,
       'page', COALESCE((SELECT jsonb_agg(jsonb_build_object(
         'number', a.number, 'startedAt', a.started_at, 'finishedAt', a.finished_at,
         'outcome', a.outcome, 'httpStatus', a.http_status,
         'replayAt', (SELECT requested_at FROM delivery_replays
           WHERE delivery_id=d.id AND after_attempt=a.number))
         || jsonb_strip_nulls(jsonb_build_object('signingRevision',a.signing_revision))
         ORDER BY a.number DESC)
         FROM (SELECT number, started_at, finished_at, outcome, http_status, signing_revision
           FROM delivery_attempts WHERE delivery_id=d.id AND number <= $4
           ORDER BY number DESC LIMIT $5) a), '[]'::jsonb))
       ORDER BY d.id) FROM deliveries d
       WHERE d.event_id=e.id AND ($3::uuid IS NULL OR d.id=$3)), '[]'::jsonb) AS deliveries
     FROM events e WHERE e.id=$2 AND e.organization_id=$1`,
    [
      org,
      event,
      cursor?.delivery ?? null,
      cursor ? cursor.before - 1 : 2147483647,
      historyPageSize + 1,
    ],
  );
  const row = result.rows.at(0);
  if (!row || (cursor && !row.deliveries.length)) return;
  const deliveries = row.deliveries.map(({ page, ...delivery }) => {
    const visible = page.slice(0, historyPageSize).reverse();
    const nextCursor =
      page.length > historyPageSize
        ? `${delivery.id}:${visible[0].number}`
        : null;
    const replays = visible.flatMap(({ number, replayAt }) =>
      replayAt ? [{ afterAttempt: number, requestedAt: replayAt }] : [],
    );
    return {
      ...delivery,
      attempts: visible.map(({ replayAt, ...attempt }) => attempt),
      replays,
      nextCursor,
    };
  });
  return { deliveries };
}
