import type { Pool } from "pg";
import { admissionTransaction, lockTenant } from "./admission.ts";

type AffectedDelivery = { id: string; event: string };
type RetirementReceipt = {
  canceled: AffectedDelivery[];
  inFlight: AffectedDelivery[];
};
export async function retireEndpoint(
  db: Pool,
  org: string,
  owner: string,
  id: string,
) {
  return admissionTransaction(db, `${org}/${owner}`, async (tx) => {
    if (!(await lockTenant(tx, org, owner))) return null;
    const ep = await tx.query<{ retirement_receipt: RetirementReceipt | null }>(
      "SELECT retirement_receipt FROM endpoints WHERE organization_id=$1 AND id=$2",
      [org, id],
    );
    if (!ep.rowCount) return null;
    if (ep.rows[0].retirement_receipt) return ep.rows[0].retirement_receipt;
    // Lock/update the same rows the worker claims and finishes. RETURNING
    // classifies the actual winner, not an earlier count of the queue.
    const affected = await tx.query<{
      id: string;
      event: string;
      state: string;
    }>(
      `UPDATE deliveries SET
      stop_after_attempt=(state='processing'),
      state=CASE WHEN state='processing' THEN 'processing' ELSE 'canceled' END
      WHERE organization_id=$1 AND endpoint_id=$2 AND state IN ('pending','retry_wait','processing')
      RETURNING id,event_id AS event,state`,
      [org, id],
    );
    const items = (state: string) =>
      affected.rows
        .filter((r) => r.state === state)
        .map(({ id, event }) => ({ id, event }));
    const receipt = {
      canceled: items("canceled"),
      inFlight: items("processing"),
    };
    await tx.query(
      `UPDATE endpoints SET enabled=false,retired_at=clock_timestamp(),retirement_receipt=$3 WHERE organization_id=$1 AND id=$2`,
      [org, id, receipt],
    );
    await tx.query(
      "DELETE FROM endpoint_signing_keys WHERE organization_id=$1 AND endpoint_id=$2",
      [org, id],
    );
    return receipt;
  });
}
export async function listEndpoints(
  db: Pool,
  org: string,
  user: string,
  retired: boolean,
  after: string | null,
) {
  return (
    await db.query(
      `SELECT COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM (
    SELECT e.id,e.enabled,e.retired_at AS "retiredAt",e.current_revision AS revision,
      ARRAY(SELECT event_type FROM subscriptions WHERE endpoint_id=e.id AND organization_id=e.organization_id ORDER BY event_type) AS types
    FROM endpoints e WHERE e.organization_id=m.organization_id AND (e.retired_at IS NOT NULL)=$3
       AND ($4::uuid IS NULL OR e.id>$4) ORDER BY e.id LIMIT 16
    ) p),'[]') AS items FROM memberships m WHERE m.organization_id=$1 AND m.user_id=$2`,
      [org, user, retired, after],
    )
  ).rows.at(0);
}
export async function endpointDetail(
  db: Pool,
  org: string,
  user: string,
  id: string,
) {
  return (
    await db.query(
      `SELECT e.id,e.enabled,e.retired_at AS "retiredAt",e.retirement_receipt AS receipt,e.current_revision AS revision,
    ARRAY(SELECT event_type FROM subscriptions WHERE endpoint_id=e.id AND organization_id=e.organization_id ORDER BY event_type) AS types
    FROM endpoints e JOIN memberships m ON m.organization_id=e.organization_id
    WHERE e.organization_id=$1 AND m.user_id=$2 AND e.id=$3`,
      [org, user, id],
    )
  ).rows.at(0);
}
