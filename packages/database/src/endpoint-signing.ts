import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AdmissionBusy, admissionTransaction } from "./admission.ts";
import { wrapKey, unwrapKey } from "../../webhooks/endpoint-keys.ts";
import { signedHeaders } from "../../webhooks/signatures.ts";

type Scope = { org: string; endpoint: string; owner: string };
type Keys = ReadonlyMap<string, Buffer>;

const owned = `FROM endpoints e JOIN memberships m ON m.organization_id=e.organization_id
  WHERE e.organization_id=$1 AND e.id=$2 AND e.retired_at IS NULL AND m.user_id=$3 AND m.role='owner'`;

export async function signingMetadata(db: Pool, s: Scope) {
  const result = await db.query(
    `SELECT COALESCE(k.revision,0) AS revision,
    CASE WHEN k.revision IS NULL THEN 'none' WHEN k.master_id IS NULL THEN 'revoked' ELSE 'staged' END AS state,
    k.changed_at AS "changedAt"
    FROM (SELECT e.id,e.organization_id ${owned}) ep LEFT JOIN endpoint_signing_keys k
    ON (k.organization_id,k.endpoint_id)=(ep.organization_id,ep.id)`,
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
  action: "issue" | "revoke" | "sample",
  ring: Keys,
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
    if (action === "revoke") {
      if (!row?.sealed)
        return { status: 409, body: { error: "no_staged_key" } };
      await tx.query(
        `UPDATE endpoint_signing_keys SET revision=$3,master_id=NULL,sealed=NULL,changed_at=clock_timestamp()
        WHERE organization_id=$1 AND endpoint_id=$2`,
        [s.org, s.endpoint, revision],
      );
      return { status: 200, body: { revision, state: "revoked" } };
    }
    if (action === "sample") {
      if (!row?.sealed || !row.master_id)
        return { status: 409, body: { error: "no_staged_key" } };
      const master = ring.get(row.master_id);
      if (!master)
        return { status: 503, body: { error: "signing_key_unavailable" } };
      let key: Buffer;
      try {
        key = unwrapKey(
          row.sealed,
          { ...s, revision: expected },
          row.master_id,
          master,
        );
      } catch {
        return { status: 503, body: { error: "signing_key_unavailable" } };
      }
      try {
        const body = '{"type":"eventrelay.signing.test","data":{}}';
        return {
          status: 200,
          body: {
            revision: expected,
            body,
            headers: signedHeaders(
              key,
              randomUUID(),
              randomUUID(),
              Buffer.from(body),
            ),
          },
        };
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
