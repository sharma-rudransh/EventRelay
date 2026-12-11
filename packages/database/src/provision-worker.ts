import type { Pool } from "pg";
import { provisionRuntime } from "./provision-runtime.ts";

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
