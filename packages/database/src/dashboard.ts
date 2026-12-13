import type { Pool } from "pg";
import { admissionTransaction, lockTenant } from "./admission.ts";

export async function setEndpointEnabled(
  db: Pool,
  org: string,
  owner: string,
  id: string,
  enabled: boolean,
  expectedRevision = 1,
) {
  return admissionTransaction(db, `${org}/${owner}`, async (tx) => {
    if (!(await lockTenant(tx, org, owner))) return false;
    // Activation and edits share the tenant lock. Pause never requires review.
    if (enabled) {
      const {
        rows: [ep],
      } = await tx.query(
        `SELECT current_revision,https_setup FROM endpoints
         WHERE organization_id=$1 AND id=$2 AND retired_at IS NULL`,
        [org, id],
      );
      if (!ep) return false;
      if (ep.current_revision !== expectedRevision) return "changed" as const;
      if (ep.https_setup && ep.current_revision === 1)
        return "activation_required" as const;
    }
    const result = await tx.query(
      "UPDATE endpoints SET enabled=$3 WHERE organization_id=$1 AND id=$2 AND retired_at IS NULL",
      [org, id, enabled],
    );
    return result.rowCount === 1;
  });
}

export async function eventPayload(
  db: Pool,
  org: string,
  user: string,
  event: string,
) {
  const result = await db.query<{ id: string; data: Record<string, unknown> }>(
    `SELECT e.id,e.data FROM events e
     JOIN memberships m ON m.organization_id=e.organization_id
     WHERE e.organization_id=$1 AND m.user_id=$2 AND e.id=$3`,
    [org, user, event],
  );
  return result.rows.at(0);
}

// Keep ORDER BY and LIMIT inside the tenant lookup so the recency index can stop at 24.
export async function dashboard(
  db: Pool,
  org: string,
  user: string,
  selected: string | null,
) {
  const result = await db.query(
    `WITH member AS MATERIALIZED (
      SELECT organization_id AS org, role FROM memberships WHERE organization_id=$1 AND user_id=$2
    ), recent AS MATERIALIZED (
      SELECT e.id,e.type,e.created_at FROM member CROSS JOIN LATERAL (
        SELECT id,type,created_at FROM events WHERE organization_id=member.org
        ORDER BY created_at DESC,id DESC LIMIT 24
      ) e
    ), activity AS (
      SELECT r.*,count(d.id)::int AS total,
        count(*) FILTER (WHERE d.state='delivered')::int AS delivered,
        count(*) FILTER (WHERE d.state='dead_letter')::int AS dead,
        count(*) FILTER (WHERE d.state='canceled')::int AS canceled,
        count(*) FILTER (WHERE d.state IN ('pending','retry_wait','processing'))::int AS active
      FROM recent r LEFT JOIN deliveries d ON d.event_id=r.id GROUP BY r.id,r.type,r.created_at
    ), inspected AS (
      SELECT e.id,e.type,e.lab_scenario FROM events e JOIN member ON e.organization_id=member.org
      WHERE e.id=COALESCE($3::uuid,(SELECT id FROM recent ORDER BY created_at DESC,id DESC LIMIT 1))
    )
    SELECT $2::text AS "viewerId", member.role AS "viewerRole",
      COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY created_at DESC,id DESC) FROM activity a),'[]') AS events,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'type',types[1],'types',types,'enabled',enabled)
        || CASE WHEN r.verified_challenge IS NOT NULL THEN '{"verifiedDestination":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN e.https_setup AND e.current_revision=1 THEN '{"awaitingActivation":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN member.role='owner' THEN jsonb_build_object('revision',e.current_revision,
          'recipient',CASE WHEN r.verified_challenge IS NULL THEN 'Controlled receiver' ELSE split_part(r.url,'/',3) END)
          ELSE '{}'::jsonb END ORDER BY created_at,id)
        FROM endpoints e JOIN destination_revisions r ON (r.organization_id,r.endpoint_id,r.revision)=(e.organization_id,e.id,e.current_revision)
        CROSS JOIN LATERAL (SELECT array_agg(s.event_type ORDER BY s.event_type) AS types FROM subscriptions s
          WHERE s.organization_id=e.organization_id AND s.endpoint_id=e.id) sub
        WHERE e.organization_id=member.org AND e.retired_at IS NULL AND types IS NOT NULL),'[]') AS endpoints,
      (SELECT jsonb_build_object('id',i.id,'type',i.type,'lab_scenario',i.lab_scenario,'deliveries',COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id',d.id,'state',d.state,'endpoint',d.endpoint_id,'count',d.attempt_count,
          'retired',ep.retired_at IS NOT NULL,'revision',d.destination_revision,
          'currentRevision',ep.current_revision,'recipient',CASE WHEN member.role='owner' THEN
            CASE WHEN dest.verified_challenge IS NULL THEN 'Controlled receiver' ELSE split_part(dest.url,'/',3) END END,
          'replayed',d.cycle_start > 0,'attempts',COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY number DESC) FROM
            (SELECT number,outcome,http_status,started_at FROM delivery_attempts WHERE delivery_id=d.id ORDER BY number DESC LIMIT 6) a),'[]'))
          || CASE WHEN d.state='retry_wait' THEN jsonb_build_object('retryInMs',
            greatest(0,ceil(extract(epoch FROM d.available_at-statement_timestamp())*1000))) ELSE '{}'::jsonb END
          ORDER BY d.id) FROM deliveries d JOIN endpoints ep ON ep.id=d.endpoint_id
          JOIN destination_revisions dest ON (dest.organization_id,dest.endpoint_id,dest.revision)=(d.organization_id,d.endpoint_id,d.destination_revision)
          WHERE d.event_id=i.id),'[]')) FROM inspected i) AS detail
    FROM member`,
    [org, user, selected],
  );
  return result.rows.at(0);
}
