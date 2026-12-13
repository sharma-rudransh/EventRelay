import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import {
  AdmissionBusy,
  admissionTransaction,
  lockTenant,
} from "./admission.ts";

export type KeyScope = "events:read" | "events:publish";

export const inventoryPageSize = 50;
export function inventoryLimits() {
  function limit(name: string, fallback: number) {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isInteger(value) || value < 1 || value > 100000)
      throw Error(`Invalid ${name}`);
    return value;
  }
  return {
    owned: limit("EVENTRELAY_MAX_OWNED_ORGS", 32),
    total: limit("EVENTRELAY_MAX_ORGS", 256),
    active: limit("EVENTRELAY_MAX_ACTIVE_KEYS", 32),
    perMinute: limit("EVENTRELAY_KEYS_PER_MINUTE", 10),
  };
}

export async function createOrganization(
  db: Pool,
  name: string,
  userId: string,
  limits = inventoryLimits(),
  requestId?: string,
) {
  return admissionTransaction(db, "organizations", async (tx) => {
    // Serialize founders across API processes. Count in a fresh snapshot.
    const lock = await tx.query(
      "SELECT pg_try_advisory_xact_lock(hashtext(current_schema()),hashtext('organization-creation')) AS held",
    );
    if (!lock.rows[0].held) throw new AdmissionBusy();
    if (requestId) {
      const {
        rows: [prior],
      } = await tx.query(
        `SELECT o.id,o.name,EXISTS(SELECT FROM memberships m WHERE m.organization_id=o.id
         AND m.user_id=$1 AND m.role='owner') AS owned
         FROM organizations o WHERE creation_actor=$1 AND creation_request=$2`,
        [userId, requestId],
      );
      if (prior)
        return prior.owned && prior.name === name
          ? { id: prior.id as string, recovered: true }
          : ("conflict" as const);
    }
    const full = await tx.query(
      `SELECT
    EXISTS(SELECT FROM organizations OFFSET $1 LIMIT 1) OR
    EXISTS(SELECT FROM memberships WHERE user_id=$3 AND role='owner' OFFSET $2 LIMIT 1) AS full`,
      [limits.total - 1, limits.owned - 1, userId],
    );
    if (full.rows[0].full) return null;
    const result = await tx.query<{ id: string }>(
      `WITH org AS (INSERT INTO organizations ${requestId ? "(name,creation_actor,creation_request) VALUES ($1,$2,$3)" : "(name) VALUES ($1)"} RETURNING id), founder AS (
     INSERT INTO memberships (organization_id, user_id, role)
     SELECT id, $2, 'owner' FROM org RETURNING organization_id, user_id, role)
     INSERT INTO membership_audit (organization_id,actor_id,target_id,action,role)
     SELECT organization_id,user_id,user_id,'added',role FROM founder RETURNING organization_id AS id`,
      requestId ? [name, userId, requestId] : [name, userId],
    );
    return result.rows[0];
  });
}

export async function listOrganizations(
  db: Pool,
  userId: string,
  after?: string,
) {
  return (
    await db.query<{ id: string; name: string; role: string }>(
      `SELECT o.id, o.name, m.role FROM memberships m
     JOIN organizations o ON o.id = m.organization_id WHERE m.user_id = $1
     AND ($2::uuid IS NULL OR o.id>$2) ORDER BY o.id LIMIT $3`,
      [userId, after, inventoryPageSize + 1],
    )
  ).rows;
}

function digest(token: string) {
  return createHash("sha256").update(token).digest();
}

export interface KeyMetadata {
  id: string;
  name: string;
  scope: KeyScope;
  createdAt: Date;
  revokedAt: Date | null;
}

export async function listKeyMetadata(
  db: Pool,
  org: string,
  owner: string,
  after?: string,
): Promise<KeyMetadata[] | null> {
  // A matching owner with no keys still produces a row through the LEFT JOIN.
  type EmptyKey = { [K in keyof KeyMetadata]: null };
  const { rows } = await db.query<KeyMetadata | EmptyKey>(
    `SELECT k.id, k.name, k.scope, k.created_at AS "createdAt", k.revoked_at AS "revokedAt"
     FROM memberships m LEFT JOIN api_keys k ON k.organization_id = m.organization_id
     AND ($3::uuid IS NULL OR (k.created_at,k.id) < (SELECT created_at,id FROM api_keys WHERE organization_id=$1 AND id=$3))
     WHERE m.organization_id = $1 AND m.user_id = $2 AND m.role = 'owner'
     ORDER BY k.created_at DESC, k.id DESC LIMIT $4`,
    [org, owner, after, inventoryPageSize + 1],
  );
  return rows.length ? rows.filter((row) => row.id !== null) : null;
}

export async function issueKey(
  db: Pool,
  org: string,
  owner: string,
  name: string,
  scope: KeyScope,
  requestId?: string,
  limits = inventoryLimits(),
) {
  return admissionTransaction(db, `${org}/${owner}`, async (tx) => {
    if (!(await lockTenant(tx, org, owner))) return null;
    if (requestId) {
      const {
        rows: [existing],
      } = await tx.query<Pick<KeyMetadata, "id" | "name" | "scope">>(
        `SELECT k.id, k.name, k.scope FROM api_keys k
         JOIN memberships m USING (organization_id)
         WHERE k.organization_id=$1 AND m.user_id=$2 AND m.role='owner' AND k.request_id=$3`,
        [org, owner, requestId],
      );
      if (existing) {
        if (existing.name !== name || existing.scope !== scope)
          return { status: 409, body: { error: "idempotency_conflict" } };
        return { status: 200, body: { id: existing.id, scope } };
      }
    }
    const {
      rows: [budget],
    } = await tx.query(
      `SELECT
      EXISTS(SELECT FROM api_keys WHERE organization_id=$1 AND revoked_at IS NULL OFFSET $2 LIMIT 1) AS full,
      EXISTS(SELECT FROM api_keys WHERE organization_id=$1 AND created_at>statement_timestamp()-interval '1 minute' OFFSET $3 LIMIT 1) AS throttled`,
      [org, limits.active - 1, limits.perMinute - 1],
    );
    if (budget.full)
      return { status: 409, body: { error: "active_key_limit" } };
    if (budget.throttled)
      return { status: 429, body: { error: "key_rate_limited" } };
    // Recheck ownership in the INSERT's fresh snapshot while holding the same
    // lock as offboarding. A successful removal cannot miss an uncommitted key.
    const token = "er_" + randomBytes(32).toString("base64url");
    const result = await tx.query<{ id: string }>(
      `INSERT INTO api_keys (organization_id, name, scope, token_hash, request_id)
     SELECT organization_id, $3, $4, $5, $6 FROM memberships
     WHERE organization_id = $1 AND user_id = $2 AND role = 'owner' RETURNING id`,
      [org, owner, name, scope, digest(token), requestId],
    );
    const row = result.rows.at(0);
    return row ? { status: 201, body: { id: row.id, token, scope } } : null;
  });
}

export async function revokeKey(
  db: Pool,
  org: string,
  owner: string,
  keyId: string,
) {
  const result = await db.query(
    `UPDATE api_keys k SET revoked_at = COALESCE(k.revoked_at, now())
     FROM memberships m WHERE k.id = $3 AND k.organization_id = $1
     AND m.organization_id = k.organization_id AND m.user_id = $2 AND m.role = 'owner'`,
    [org, owner, keyId],
  );
  return result.rowCount === 1;
}

export async function lookupKey(db: Pool, token: string) {
  const result = await db.query<{
    id: string;
    organization_id: string;
    scope: KeyScope;
  }>(
    "SELECT id, organization_id, scope FROM api_keys WHERE token_hash = $1 AND revoked_at IS NULL",
    [digest(token)],
  );
  return result.rows.at(0) ?? null;
}
