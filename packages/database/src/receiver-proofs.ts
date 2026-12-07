import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { admissionTransaction, lockTenant } from "./admission.ts";

export type ProofScope = { org: string; endpoint: string; owner: string };
function withEndpoint<T>(
  db: Pool,
  { org, endpoint, owner }: ProofScope,
  fn: (tx: PoolClient) => Promise<T>,
) {
  return admissionTransaction(db, `${org}/${owner}`, async (tx) => {
    if (!(await lockTenant(tx, org, owner))) return null;
    if (
      !(
        await tx.query(
          "SELECT 1 FROM endpoints WHERE organization_id=$1 AND id=$2 AND retired_at IS NULL",
          [org, endpoint],
        )
      ).rowCount
    )
      return null;
    return fn(tx);
  });
}
export function issueProof(db: Pool, scope: ProofScope, url: string | null) {
  return withEndpoint(db, scope, async (tx) => {
    if (url === null) return "invalid" as const;
    const proof = "er-proof-" + randomBytes(32).toString("base64url");
    const issued = await tx.query<{ id: string; expiresAt: Date }>(
      `INSERT INTO receiver_proofs(organization_id,endpoint_id,url,proof_digest) VALUES($1,$2,$3,$4)
      ON CONFLICT (organization_id,endpoint_id) DO UPDATE SET url=excluded.url,challenge_id=excluded.challenge_id,issued_at=excluded.issued_at,
      expires_at=excluded.expires_at,proof_digest=excluded.proof_digest,attempted_at=NULL,verified_at=NULL
      WHERE receiver_proofs.issued_at<=statement_timestamp()-interval '1 minute'
      RETURNING challenge_id AS id,expires_at AS "expiresAt"`,
      [
        scope.org,
        scope.endpoint,
        url,
        createHash("sha256").update(proof).digest(),
      ],
    );
    return issued.rows[0]
      ? { ...issued.rows[0], url, proof }
      : ("cooldown" as const);
  });
}
export function reserveProof(db: Pool, scope: ProofScope, id: string) {
  return withEndpoint(
    db,
    scope,
    async (tx) =>
      (
        await tx.query<{ url: string; proof_digest: Buffer }>(
          `UPDATE receiver_proofs SET attempted_at=statement_timestamp()
    WHERE organization_id=$1 AND endpoint_id=$2 AND challenge_id=$3 AND attempted_at IS NULL AND expires_at>statement_timestamp()
    RETURNING url,proof_digest`,
          [scope.org, scope.endpoint, id],
        )
      ).rows.at(0) ?? ("unavailable" as const),
  );
}
export function confirmProof(db: Pool, scope: ProofScope, id: string) {
  return withEndpoint(
    db,
    scope,
    async (tx) =>
      (
        await tx.query(
          `UPDATE receiver_proofs SET verified_at=statement_timestamp()
    WHERE organization_id=$1 AND endpoint_id=$2 AND challenge_id=$3 AND attempted_at IS NOT NULL AND expires_at>statement_timestamp()`,
          [scope.org, scope.endpoint, id],
        )
      ).rowCount === 1,
  );
}
export function proofStatus(db: Pool, scope: ProofScope) {
  return withEndpoint(db, scope, async (tx) => ({
    candidate:
      (
        await tx.query(
          `SELECT challenge_id AS id,url,expires_at AS "expiresAt",verified_at AS "verifiedAt",
    CASE WHEN verified_at IS NOT NULL THEN 'verified' WHEN expires_at<=statement_timestamp() THEN 'expired'
    WHEN attempted_at IS NOT NULL THEN 'attempted' ELSE 'pending' END AS state
    FROM receiver_proofs WHERE organization_id=$1 AND endpoint_id=$2`,
          [scope.org, scope.endpoint],
        )
      ).rows[0] ?? null,
  }));
}
