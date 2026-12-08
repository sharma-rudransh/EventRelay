import type { Pool } from "pg";
import {
  AdmissionBusy,
  admissionTransaction,
  lockTenant,
} from "./admission.ts";
import type { ProofScope } from "./receiver-proofs.ts";

export type Activation = ProofScope & {
  id: string;
  destinationRevision: number;
  signingRevision: number;
};
type Result =
  | { kind: "active"; revision: number }
  | { kind: "absent" | "changed" | "cooldown" | "limit" }
  | { kind: "test"; url: string };

export async function activationKey(
  db: Pick<Pool, "query">,
  s: Activation,
  lockForDispatch = false,
) {
  return (
    await db.query<{
      url: string;
      revision: number;
      org: string;
      endpoint: string;
      master_id: string;
      sealed: Buffer;
    }>(
      `SELECT p.url,k.organization_id AS org,k.endpoint_id AS endpoint,k.master_id,k.sealed,k.revision
     FROM receiver_proofs p JOIN endpoint_signing_keys k USING(organization_id,endpoint_id)
     JOIN endpoints e ON e.organization_id=k.organization_id AND e.id=k.endpoint_id
     JOIN memberships m ON m.organization_id=e.organization_id AND m.user_id=$5 AND m.role='owner'
     WHERE p.organization_id=$1 AND p.endpoint_id=$2 AND p.challenge_id=$3 AND p.verified_at IS NOT NULL
       AND p.expires_at>clock_timestamp() AND k.revision=$4 AND k.sealed IS NOT NULL
       AND e.retired_at IS NULL AND e.current_revision=$6
       ${lockForDispatch ? "FOR SHARE OF p,k,e,m NOWAIT" : ""}`,
      [
        s.org,
        s.endpoint,
        s.id,
        s.signingRevision,
        s.owner,
        s.destinationRevision,
      ],
    )
  ).rows[0];
}

// Never hold a DB lock across the HTTPS test. Recheck owner, proof freshness,
// rotation and the prior destination under the same locks at cutover.
export function activationStep(
  db: Pool,
  s: Activation,
  reserveSlot?: (url: string) => void,
): Promise<Result> {
  return admissionTransaction(
    db,
    `${s.org}/${s.owner}`,
    async (tx): Promise<Result> => {
      if (!(await lockTenant(tx, s.org, s.owner))) return { kind: "absent" };
      const ep = (
        await tx
          .query<{
            current_revision: number;
            verified_challenge: string | null;
          }>(
            `SELECT e.current_revision,r.verified_challenge FROM endpoints e JOIN destination_revisions r
       ON (r.organization_id,r.endpoint_id,r.revision)=(e.organization_id,e.id,e.current_revision)
       JOIN memberships m ON m.organization_id=e.organization_id AND m.role='owner' AND m.user_id=$3
       WHERE e.organization_id=$1 AND e.id=$2 AND e.retired_at IS NULL FOR NO KEY UPDATE OF e NOWAIT FOR SHARE OF m NOWAIT`,
            [s.org, s.endpoint, s.owner],
          )
          .catch((err: unknown) => {
            if ((err as { code?: string })?.code === "55P03")
              throw new AdmissionBusy();
            throw err;
          })
      ).rows[0];
      if (!ep) return { kind: "absent" };
      if (ep.verified_challenge === s.id.toLowerCase())
        return ep.current_revision === s.destinationRevision ||
          ep.current_revision === s.destinationRevision + 1
          ? { kind: "active", revision: ep.current_revision }
          : { kind: "changed" };
      if (ep.current_revision !== s.destinationRevision)
        return { kind: "changed" };
      if (ep.current_revision >= 65) return { kind: "limit" };
      const candidate = await activationKey(tx, s);
      if (!candidate) return { kind: "changed" };
      if (reserveSlot) {
        const updated = await tx.query(
          `UPDATE receiver_proofs SET last_activation_test_at=clock_timestamp()
        WHERE organization_id=$1 AND endpoint_id=$2 AND (last_activation_test_at IS NULL OR last_activation_test_at<=clock_timestamp()-interval '1 minute')`,
          [s.org, s.endpoint],
        );
        if (!updated.rowCount) return { kind: "cooldown" };
        reserveSlot(candidate.url);
        return { kind: "test", url: candidate.url };
      }
      const revision = ep.current_revision + 1;
      await tx.query(
        `INSERT INTO destination_revisions(organization_id,endpoint_id,revision,url,verified_challenge) VALUES($1,$2,$3,$4,$5)`,
        [s.org, s.endpoint, revision, candidate.url, s.id],
      );
      await tx.query(
        `UPDATE endpoints SET current_revision=$3 WHERE organization_id=$1 AND id=$2`,
        [s.org, s.endpoint, revision],
      );
      return { kind: "active", revision };
    },
  );
}
