import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";

export type KeyScope = "events:read" | "events:publish";

export async function createOrganization(
  db: Pool,
  name: string,
  userId: string,
) {
  const result = await db.query<{ id: string }>(
    `WITH org AS (INSERT INTO organizations (name) VALUES ($1) RETURNING id)
     INSERT INTO memberships (organization_id, user_id, role)
     SELECT id, $2, 'owner' FROM org RETURNING organization_id AS id`,
    [name, userId],
  );
  return result.rows[0];
}

export async function listOrganizations(db: Pool, userId: string) {
  return (
    await db.query<{ id: string; name: string; role: string }>(
      `SELECT o.id, o.name, m.role FROM memberships m
     JOIN organizations o ON o.id = m.organization_id WHERE m.user_id = $1 ORDER BY o.id`,
      [userId],
    )
  ).rows;
}

export async function addMember(
  db: Pool,
  org: string,
  owner: string,
  member: string,
) {
  const result = await db.query(
    `INSERT INTO memberships (organization_id, user_id, role)
     SELECT organization_id, $3, 'member' FROM memberships
     WHERE organization_id = $1 AND user_id = $2 AND role = 'owner'
     AND EXISTS (SELECT 1 FROM "user" WHERE id = $3)
     ON CONFLICT DO NOTHING RETURNING user_id`,
    [org, owner, member],
  );
  return result.rowCount === 1;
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
): Promise<KeyMetadata[] | null> {
  // A matching owner with no keys still produces a row through the LEFT JOIN.
  type EmptyKey = { [K in keyof KeyMetadata]: null };
  const { rows } = await db.query<KeyMetadata | EmptyKey>(
    `SELECT k.id, k.name, k.scope, k.created_at AS "createdAt", k.revoked_at AS "revokedAt"
     FROM memberships m LEFT JOIN api_keys k ON k.organization_id = m.organization_id
     WHERE m.organization_id = $1 AND m.user_id = $2 AND m.role = 'owner'
     ORDER BY k.created_at DESC, k.id DESC`,
    [org, owner],
  );
  return rows.length ? rows.filter((row) => row.id !== null) : null;
}

export async function issueKey(
  db: Pool,
  org: string,
  owner: string,
  name: string,
  scope: KeyScope,
) {
  const token = "er_" + randomBytes(32).toString("base64url");
  const result = await db.query<{ id: string }>(
    `INSERT INTO api_keys (organization_id, name, scope, token_hash)
     SELECT organization_id, $3, $4, $5 FROM memberships
     WHERE organization_id = $1 AND user_id = $2 AND role = 'owner' RETURNING id`,
    [org, owner, name, scope, digest(token)],
  );
  const row = result.rows.at(0);
  return row ? { id: row.id, token, scope } : null;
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
  const result = await db.query<{ organization_id: string; scope: KeyScope }>(
    "SELECT organization_id, scope FROM api_keys WHERE token_hash = $1 AND revoked_at IS NULL",
    [digest(token)],
  );
  return result.rows.at(0) ?? null;
}
