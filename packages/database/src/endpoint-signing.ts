import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AdmissionBusy, admissionTransaction } from "./admission.ts";
import { wrapKey, unwrapKey } from "../../webhooks/endpoint-keys.ts";
import { signedHeaders } from "../../webhooks/signatures.ts";

type Scope = { org: string; endpoint: string; owner: string };
type Keys = ReadonlyMap<string, Buffer>;
type Envelope = { master_id: string | null; sealed: Buffer | null };
export type SigningAction =
  | "issue"
  | "revoke"
  | "sample"
  | "prepare"
  | "sample-prepared"
  | "promote"
  | "cancel";

function openEnvelope(
  row: Envelope,
  s: Scope,
  revision: number,
  ring: Keys,
  rotationId?: string,
) {
  const master = row.master_id && ring.get(row.master_id);
  if (!master || !row.master_id || !row.sealed) return null;
  try {
    return unwrapKey(
      row.sealed,
      { ...s, revision, rotationId },
      row.master_id,
      master,
    );
  } catch {
    return null;
  }
}
function sample(key: Buffer, revision: number) {
  const body =
    '{"control":"signing-sample","type":"eventrelay.signing.test","data":{}}';
  return {
    status: 200,
    body: {
      revision,
      body,
      headers: signedHeaders(
        key,
        randomUUID(),
        randomUUID(),
        Buffer.from(body),
      ),
    },
  };
}

const owned = `FROM endpoints e JOIN memberships m ON m.organization_id=e.organization_id
  WHERE e.organization_id=$1 AND e.id=$2 AND e.retired_at IS NULL AND m.user_id=$3 AND m.role='owner'`;

export async function signingMetadata(db: Pool, s: Scope) {
  const result = await db.query(
    `SELECT COALESCE(k.revision,0) AS revision,
    CASE WHEN k.revision IS NULL THEN 'none' WHEN k.master_id IS NULL THEN 'revoked' ELSE 'staged' END AS state,
    k.changed_at AS "changedAt", CASE WHEN r.id IS NOT NULL THEN jsonb_build_object(
      'id',r.id,'expiresAt',r.expires_at,'state',CASE WHEN r.expires_at>statement_timestamp() THEN 'prepared' ELSE 'expired' END
    ) END AS rotation
    FROM (SELECT e.id,e.organization_id ${owned}) ep LEFT JOIN endpoint_signing_keys k
    ON (k.organization_id,k.endpoint_id)=(ep.organization_id,ep.id)
    LEFT JOIN endpoint_key_rotations r ON (r.organization_id,r.endpoint_id,r.base_revision)=(k.organization_id,k.endpoint_id,k.revision)`,
    [s.org, s.endpoint, s.owner],
  );
  return result.rows.at(0);
}

// Serialize setup, samples and retirement on the endpoint row. No remote IO
// or fresh-publish admission lock is needed while key material is in use.
export async function manageSigning(
  db: Pool,
  s: Scope,
  expected: number,
  action: SigningAction,
  ring: Keys,
  rotationId?: string,
) {
  return admissionTransaction(db, `${s.org}/${s.owner}`, async (tx) => {
    const authorized = await tx
      .query(
        `SELECT e.id ${owned} FOR NO KEY UPDATE OF e NOWAIT FOR SHARE OF m NOWAIT`,
        [s.org, s.endpoint, s.owner],
      )
      .catch((err: unknown) => {
        if ((err as { code?: string })?.code === "55P03")
          throw new AdmissionBusy();
        throw err;
      });
    if (!authorized.rowCount)
      return { status: 404, body: { error: "not_found" } };
    const row = (
      await tx.query<{
        revision: number;
        master_id: string | null;
        sealed: Buffer | null;
      }>(
        "SELECT revision,master_id,sealed FROM endpoint_signing_keys WHERE organization_id=$1 AND endpoint_id=$2",
        [s.org, s.endpoint],
      )
    ).rows.at(0);
    if (expected !== (row?.revision ?? 0))
      return { status: 409, body: { error: "key_revision_changed" } };
    const revision = expected + 1;
    if (action !== "issue" && !row?.sealed)
      return { status: 409, body: { error: "no_staged_key" } };
    if (action === "revoke") {
      await tx.query(
        `UPDATE endpoint_signing_keys SET revision=$3,master_id=NULL,sealed=NULL,changed_at=clock_timestamp()
        WHERE organization_id=$1 AND endpoint_id=$2`,
        [s.org, s.endpoint, revision],
      );
      return { status: 200, body: { revision, state: "revoked" } };
    }
    if (action === "sample") {
      const key = openEnvelope(row!, s, expected, ring);
      if (!key)
        return { status: 503, body: { error: "signing_key_unavailable" } };
      try {
        return sample(key, expected);
      } finally {
        key.fill(0);
      }
    }
    const match = [s.org, s.endpoint, expected, rotationId];
    const candidateWhere = `organization_id=$1 AND endpoint_id=$2 AND base_revision=$3 AND id=$4`;
    if (action === "cancel") {
      const removed = await tx.query(
        `DELETE FROM endpoint_key_rotations WHERE ${candidateWhere}`,
        match,
      );
      return removed.rowCount
        ? { status: 200, body: { revision: expected, state: "staged" } }
        : { status: 409, body: { error: "rotation_unavailable" } };
    }
    if (action === "sample-prepared" || action === "promote") {
      const prepared = (
        await tx.query<Envelope>(
          `SELECT master_id,sealed FROM endpoint_key_rotations WHERE ${candidateWhere} AND expires_at>clock_timestamp()`,
          match,
        )
      ).rows.at(0);
      if (!prepared)
        return { status: 409, body: { error: "rotation_unavailable" } };
      const key = openEnvelope(prepared, s, revision, ring, rotationId);
      if (!key)
        return { status: 503, body: { error: "signing_key_unavailable" } };
      try {
        if (action === "sample-prepared") return sample(key, revision);
        const [id, master] = ring.entries().next().value!;
        const sealed = wrapKey(key, { ...s, revision }, id, master);
        // Recheck expiry in the write itself. The revision trigger discards
        // the candidate in this transaction, including its old envelope.
        const switched = await tx.query(
          `UPDATE endpoint_signing_keys SET revision=$3+1,master_id=$5,sealed=$6,changed_at=clock_timestamp()
          WHERE organization_id=$1 AND endpoint_id=$2 AND revision=$3 AND EXISTS (
            SELECT 1 FROM endpoint_key_rotations WHERE ${candidateWhere} AND expires_at>clock_timestamp())`,
          [...match, id, sealed],
        );
        return switched.rowCount
          ? { status: 200, body: { revision, state: "staged" } }
          : { status: 409, body: { error: "rotation_unavailable" } };
      } finally {
        key.fill(0);
      }
    }
    const current = ring.entries().next().value;
    if (!current)
      return { status: 503, body: { error: "signing_key_unavailable" } };
    const [id, master] = current;
    const key = randomBytes(32);
    try {
      if (action === "prepare") {
        const idForRotation = randomUUID();
        const sealed = wrapKey(
          key,
          { ...s, revision, rotationId: idForRotation },
          id,
          master,
        );
        const inserted = await tx.query<{ expiresAt: Date }>(
          `INSERT INTO endpoint_key_rotations AS r(organization_id,endpoint_id,base_revision,id,master_id,sealed)
          VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(organization_id,endpoint_id) DO UPDATE
          SET base_revision=excluded.base_revision,id=excluded.id,master_id=excluded.master_id,sealed=excluded.sealed,expires_at=excluded.expires_at
          WHERE r.expires_at<=clock_timestamp() RETURNING expires_at AS "expiresAt"`,
          [s.org, s.endpoint, expected, idForRotation, id, sealed],
        );
        if (!inserted.rowCount)
          return { status: 409, body: { error: "rotation_pending" } };
        return {
          status: 201,
          body: {
            revision: expected,
            rotationId: idForRotation,
            expiresAt: inserted.rows[0].expiresAt,
            secret: key.toString("hex"),
          },
        };
      }
      const sealed = wrapKey(key, { ...s, revision }, id, master);
      await tx.query(
        `INSERT INTO endpoint_signing_keys(organization_id,endpoint_id,revision,master_id,sealed) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(organization_id,endpoint_id) DO UPDATE SET revision=excluded.revision,master_id=excluded.master_id,
          sealed=excluded.sealed,changed_at=clock_timestamp()`,
        [s.org, s.endpoint, revision, id, sealed],
      );
      return {
        status: 201,
        body: { revision, state: "staged", secret: key.toString("hex") },
      };
    } finally {
      key.fill(0);
    }
  });
}
