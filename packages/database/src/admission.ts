import type { Pool, PoolClient } from "pg";

export const tenantLimits = {
  subscriptions: 16,
  eventsPerMinute: 60,
  activeDeliveries: 64,
};

// A separate statement after the lock sees the previous admission's commit.
// Workers only release capacity or move between active states.
export async function admissionTransaction<T>(
  db: Pool,
  operation: (tx: PoolClient) => Promise<T>,
) {
  const tx = await db.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await operation(tx);
    await tx.query("COMMIT");
    return result;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}

export async function lockTenant(tx: PoolClient, org: string, owner?: string) {
  const locked = await tx.query(
    `SELECT o.id FROM organizations o WHERE o.id=$1 AND
       ($2::text IS NULL OR EXISTS (SELECT 1 FROM memberships m
        WHERE m.organization_id=o.id AND m.user_id=$2 AND m.role='owner'))
     FOR NO KEY UPDATE OF o`,
    [org, owner ?? null],
  );
  return locked.rowCount === 1;
}

export async function fitsQueue(tx: PoolClient, org: string, added: number) {
  if (!added) return true;
  const active = await tx.query(
    `SELECT 1 FROM deliveries WHERE organization_id=$1
     AND state IN ('pending','processing','retry_wait') LIMIT $2`,
    [org, tenantLimits.activeDeliveries],
  );
  return active.rows.length + added <= tenantLimits.activeDeliveries;
}
