import type { Pool } from "pg";
import { transaction } from "./admission.ts";
import {
  lockRuntimeLogin,
  loginRetired,
  provisionRuntime,
} from "./provision-runtime.ts";

// Static identifiers only. Use the same allowlist to grant on first install
// and to check effective column privileges (including PUBLIC) on rotation.
const grants = {
  events: { SELECT: "id,type,data,lab_scenario" },
  endpoints: { SELECT: "id,organization_id,retired_at", UPDATE: "worker_lock" },
  destination_revisions: {
    SELECT: "organization_id,endpoint_id,revision,verified_challenge,url",
  },
  endpoint_signing_keys: {
    SELECT: "organization_id,endpoint_id,revision,master_id,sealed",
    UPDATE: "worker_lock",
  },
  deliveries: {
    SELECT:
      "id,organization_id,event_id,endpoint_id,destination_revision,state,available_at,attempt_count,cycle_start,retry_until,stop_after_attempt",
    UPDATE: "state,available_at,attempt_count",
  },
  delivery_attempts: {
    SELECT: "delivery_id,number,outcome,signing_revision",
    INSERT: "delivery_id,number,started_at,finished_at,outcome",
    UPDATE: "finished_at,outcome,http_status,signing_revision",
  },
};

export async function provisionWorker(db: Pool) {
  return provisionRuntime(db, "worker", grants);
}

export async function retireWorkerLogin(db: Pool) {
  await transaction(db, async (tx) => {
    const oid = await lockRuntimeLogin(tx, "worker");
    if (oid === null) throw new Error("No registered worker login to retire");
    const members = await tx.query(
      "SELECT FROM pg_auth_members WHERE roleid=$1 OR member=$1",
      [oid],
    );
    if (members.rowCount)
      throw new Error(
        "Review unexpected worker role memberships before retirement",
      );
    await tx.query("ALTER ROLE eventrelay_worker NOLOGIN PASSWORD NULL");
  });

  // NOLOGIN only gates new connections. Keep it committed even when an old
  // connection remains, and never kill a backend on the operator's behalf.
  await transaction(db, async (tx) => {
    const oid = await lockRuntimeLogin(tx, "worker");
    if (!(await loginRetired(tx, oid)))
      throw new Error(
        "Worker retirement incomplete: check login state and close remaining worker sessions",
      );
  });
}

export async function reactivateWorkerLogin(db: Pool) {
  return provisionRuntime(db, "worker", grants, "reactivate");
}
