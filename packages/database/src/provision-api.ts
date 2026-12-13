import type { Pool } from "pg";
import { provisionRuntime } from "./provision-runtime.ts";

// Better Auth owns the data lifecycle in its four model tables. EventRelay
// queries use explicit writes; delivery attempts and the queue view are read-only.
const authModel = { SELECT: "*", INSERT: "*", UPDATE: "*", DELETE: "*" };
const grants = {
  user: authModel,
  session: authModel,
  account: authModel,
  verification: authModel,
  organizations: {
    SELECT: "*",
    INSERT: "name,creation_actor,creation_request",
    UPDATE: "roster_version",
  },
  memberships: {
    SELECT: "*",
    INSERT: "organization_id,user_id,role",
    DELETE: "*",
    UPDATE: "api_lock",
  },
  membership_audit: {
    SELECT: "organization_id",
    INSERT: "organization_id,actor_id,target_id,action,role",
  },
  api_keys: {
    SELECT: "*",
    INSERT: "organization_id,name,scope,token_hash,request_id",
    UPDATE: "revoked_at",
  },
  endpoints: {
    SELECT: "*",
    INSERT:
      "organization_id,enabled,https_setup,creation_actor,creation_request,creation_type",
    UPDATE: "enabled,current_revision,retired_at,retirement_receipt",
  },
  destination_revisions: {
    SELECT: "*",
    INSERT: "organization_id,endpoint_id,revision,url,verified_challenge",
  },
  subscriptions: {
    SELECT: "*",
    INSERT: "organization_id,endpoint_id,event_type",
  },
  receiver_proofs: {
    SELECT: "*",
    INSERT: "organization_id,endpoint_id,url,proof_digest",
    UPDATE:
      "url,challenge_id,issued_at,expires_at,proof_digest,attempted_at,verified_at,last_activation_test_at",
  },
  endpoint_signing_keys: {
    SELECT: "*",
    INSERT: "organization_id,endpoint_id,revision,master_id,sealed",
    UPDATE: "revision,master_id,sealed,changed_at",
    DELETE: "*",
  },
  endpoint_key_rotations: {
    SELECT: "*",
    INSERT: "organization_id,endpoint_id,base_revision,id,master_id,sealed",
    UPDATE: "base_revision,id,master_id,sealed,expires_at",
    DELETE: "*",
  },
  events: {
    SELECT: "*",
    INSERT: "organization_id,idempotency_key,type,data,created_at,lab_scenario",
  },
  deliveries: {
    SELECT: "*",
    INSERT: "organization_id,event_id,endpoint_id,destination_revision",
    UPDATE: "state,available_at,retry_until,cycle_start,stop_after_attempt",
  },
  delivery_replays: {
    SELECT: "*",
    INSERT: "delivery_id,after_attempt,requested_by",
  },
  delivery_attempts: { SELECT: "*" },
  queue_due_metric: { SELECT: "*" },
};

export function provisionApi(db: Pool) {
  return provisionRuntime(db, "api", grants);
}
