import type { Pool, PoolClient } from "pg";

export const tenantLimits = {
  subscriptions: 16,
  retainedEndpoints: 64,
  eventsPerMinute: 60,
  activeDeliveries: 64,
};

export class AdmissionBusy extends Error {}

// Only the first request in a lane checks out a database connection. Owner
// operations use an actor-specific lane so a non-owner cannot queue ahead of
// the owner's work simply by supplying their organization ID.
const lanes = new WeakMap<Pool, Map<string, Set<() => void>>>();
async function enterLane(db: Pool, key: string) {
  let active = lanes.get(db);
  if (!active) lanes.set(db, (active = new Map()));
  let queue = active.get(key);
  if (queue) {
    const waiting = queue;
    if (waiting.size >= 16) throw new AdmissionBusy();
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        clearTimeout(timeout);
        resolve();
      };
      const timeout = setTimeout(() => {
        waiting.delete(wake);
        reject(new AdmissionBusy());
      }, 1000);
      waiting.add(wake);
    });
  } else active.set(key, (queue = new Set()));
  return () => {
    const next = queue.values().next().value;
    if (!next) active.delete(key);
    else {
      queue.delete(next);
      next();
    }
  };
}

// A separate statement after the lock sees the previous admission's commit.
// Workers only release capacity or move between active states.
export async function admissionTransaction<T>(
  db: Pool,
  lane: string,
  operation: (tx: PoolClient) => Promise<T>,
) {
  const leave = await enterLane(db, lane);
  try {
    return await transaction(db, operation);
  } finally {
    leave();
  }
}

export async function transaction<T>(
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
  const locked = await tx
    .query(
      `SELECT o.id FROM organizations o WHERE o.id=$1 AND
       ($2::text IS NULL OR EXISTS (SELECT 1 FROM memberships m
        WHERE m.organization_id=o.id AND m.user_id=$2 AND m.role='owner'))
     FOR NO KEY UPDATE OF o NOWAIT`,
      [org, owner ?? null],
    )
    .catch((error: unknown) => {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "55P03"
      )
        throw new AdmissionBusy();
      throw error;
    });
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

// Called with the tenant admission lock. Under pressure, retire only waiting
// retries: their last attempt is already finished, and no worker owns a lease.
export async function fitsPublishQueue(
  tx: PoolClient,
  org: string,
  added: number,
) {
  if (await fitsQueue(tx, org, added)) return true;
  const retired = await tx.query(
    `WITH expired AS (
       SELECT id FROM deliveries
       WHERE organization_id=$1 AND state='retry_wait' AND retry_until <= statement_timestamp()
       ORDER BY retry_until,id LIMIT $2 FOR UPDATE SKIP LOCKED
     ) UPDATE deliveries d SET state='dead_letter' FROM expired WHERE d.id=expired.id`,
    [org, added],
  );
  return !!retired.rowCount && fitsQueue(tx, org, added);
}
