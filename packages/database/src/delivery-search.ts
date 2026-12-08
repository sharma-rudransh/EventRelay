import type { Pool } from "pg";

export type DeliveryFilters = {
  deliveryId?: string;
  endpointId?: string;
  status?: string;
  eventType?: string;
  from?: string;
  until?: string;
};
export type DeliveryPosition = [
  createdAt: string,
  eventId: string,
  deliveryId: string,
];

type DeliverySummary = {
  id: string;
  endpointId: string;
  eventId: string;
  eventType: string;
  eventCreatedAt: string;
  state: string;
  attemptCount: number;
  lastAttempt: {
    number: number;
    outcome: string | null;
    httpStatus: number | null;
  } | null;
  nextAttemptAt: Date | null;
};

export async function searchDeliveries(
  db: Pool,
  org: string,
  user: string,
  filters: DeliveryFilters,
  after: DeliveryPosition | null,
  limit: number,
) {
  // The outer membership row distinguishes an empty page from a missing grant
  // in the same snapshot. Only the limit+1 selected rows need attempt metadata.
  const values: (string | number)[] = [org, user];
  const param = (value: string | number) => `$${values.push(value)}`;
  const where = ["e.organization_id=m.organization_id"];
  if (filters.deliveryId) where.push(`d.id=${param(filters.deliveryId)}`);
  if (filters.endpointId)
    where.push(`d.endpoint_id=${param(filters.endpointId)}`);
  if (filters.status) where.push(`d.state=${param(filters.status)}`);
  if (filters.eventType) where.push(`e.type=${param(filters.eventType)}`);
  if (filters.from) where.push(`e.created_at>=${param(filters.from)}`);
  if (filters.until) where.push(`e.created_at<${param(filters.until)}`);
  if (after) {
    const [ts, event, delivery] = after.map(param);
    // The first predicate lets the event recency index seek to the cursor.
    where.push(`(e.created_at,e.id)<=(${ts},${event})
      AND (e.created_at,e.id,d.id)<(${ts},${event},${delivery})`);
  }
  const { rows } = await db.query<DeliverySummary>(
    `SELECT p.id,p.event_id AS "eventId",p.type AS "eventType",p.endpoint_id AS "endpointId",
       to_char(p.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "eventCreatedAt",
       p.state,p.attempt_count AS "attemptCount",
       CASE WHEN p.state='retry_wait' THEN p.available_at END AS "nextAttemptAt",
       CASE WHEN a.number IS NOT NULL THEN jsonb_build_object('number',a.number,'outcome',a.outcome,'httpStatus',a.http_status) END AS "lastAttempt"
     FROM memberships m LEFT JOIN LATERAL (
       SELECT e.created_at,e.type,d.id,d.event_id,d.endpoint_id,d.state,d.attempt_count,d.available_at
       FROM events e JOIN deliveries d ON (d.organization_id,d.event_id)=(e.organization_id,e.id)
       WHERE ${where.join(" AND ")}
       ORDER BY e.created_at DESC,e.id DESC,d.id DESC LIMIT ${param(limit + 1)}
     ) p ON true
     LEFT JOIN delivery_attempts a ON a.delivery_id=p.id AND a.number=p.attempt_count
     WHERE m.organization_id=$1 AND m.user_id=$2
     ORDER BY p.created_at DESC,p.event_id DESC,p.id DESC`,
    values,
  );
  if (!rows.length) return null;
  const items = rows[0].id ? rows.slice(0, limit) : [];
  const last = items.at(-1);
  const next: DeliveryPosition | null =
    rows.length > limit && last
      ? [last.eventCreatedAt, last.eventId, last.id]
      : null;
  return { items, next };
}
