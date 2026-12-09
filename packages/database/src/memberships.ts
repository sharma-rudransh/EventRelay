import type { Pool } from "pg";
import { admissionTransaction, lockTenant } from "./admission.ts";

export async function listMembers(
  db: Pool,
  org: string,
  actor: string,
  after: string,
) {
  const pageSize = 50;
  // The owner row distinguishes an exhausted page from an inaccessible roster.
  const { rows } = await db.query<{
    userId: string | null;
    name: string | null;
    role: string | null;
    version: string;
  }>(
    `SELECT p.user_id AS "userId",p.name,p.role,o.roster_version AS version FROM memberships owner
     JOIN organizations o ON o.id=owner.organization_id
     LEFT JOIN LATERAL (
       SELECT m.user_id,left(u.name,128) AS name,m.role FROM memberships m
       JOIN "user" u ON u.id=m.user_id
       WHERE m.organization_id=owner.organization_id AND m.user_id>$3
       ORDER BY m.user_id LIMIT $4
     ) p ON true
     WHERE owner.organization_id=$1 AND owner.user_id=$2 AND owner.role='owner'
     ORDER BY p.user_id`,
    [org, actor, after, pageSize + 1],
  );
  if (!rows.length) return null;
  const items =
    rows[0].userId === null
      ? []
      : rows
          .slice(0, pageSize)
          .map(({ userId, name, role }) => ({ userId, name, role }));
  return {
    items,
    version: rows[0].version,
    nextAfter: rows.length > pageSize ? items[pageSize - 1].userId : null,
  };
}

export async function changeMember(
  db: Pool,
  org: string,
  actor: string,
  target: string,
  action: "added" | "removed",
  expectedVersion: string,
) {
  return admissionTransaction(db, `${org}/${actor}`, async (tx) => {
    if (!(await lockTenant(tx, org, actor))) return 404;
    // Fresh READ COMMITTED snapshot after taking the org lock: a previous
    // change may have removed this actor. All membership mutations share it.
    const current = await tx.query<{ matches: boolean }>(
      `SELECT o.roster_version=$3::uuid AS matches FROM organizations o
       JOIN memberships m ON m.organization_id=o.id
       WHERE o.id=$1 AND m.user_id=$2 AND m.role='owner'`,
      [org, actor, expectedVersion],
    );
    if (!current.rowCount) return 404;
    if (!current.rows[0].matches) return 412;
    let role = "member";
    if (action === "added") {
      const added = await tx.query(
        `INSERT INTO memberships (organization_id,user_id,role)
         SELECT $1,id,'member' FROM "user" WHERE id=$2
         ON CONFLICT DO NOTHING`,
        [org, target],
      );
      if (!added.rowCount) return 404;
    } else {
      const { rows } = await tx.query<{ role: string; last_owner: boolean }>(
        `SELECT m.role,m.role='owner' AND NOT EXISTS (
           SELECT 1 FROM memberships o WHERE o.organization_id=m.organization_id
           AND o.role='owner' AND o.user_id<>m.user_id
         ) AS last_owner FROM memberships m
         WHERE m.organization_id=$1 AND m.user_id=$2`,
        [org, target],
      );
      if (!rows.length) return 404;
      if (rows[0].last_owner) return 409;
      role = rows[0].role;
      const removed = await tx.query(
        "DELETE FROM memberships WHERE organization_id=$1 AND user_id=$2",
        [org, target],
      );
      if (!removed.rowCount) return 404;
    }
    await tx.query(
      `INSERT INTO membership_audit (organization_id,actor_id,target_id,action,role)
      VALUES ($1,$2,$3,$4,$5)`,
      [org, actor, target, action, role],
    );
    await tx.query(
      "UPDATE organizations SET roster_version=gen_random_uuid() WHERE id=$1",
      [org],
    );
    return action === "added" ? 201 : 204;
  });
}
