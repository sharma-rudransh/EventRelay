import type { Pool } from "pg";
import { provisionRuntime } from "./provision-runtime.ts";

export function provisionRetention(db: Pool) {
  return provisionRuntime(db, "retention", {
    events: {
      SELECT: "id,created_at,retention_check_at",
      UPDATE: "retention_check_at",
      DELETE: "*",
    },
    deliveries: {
      SELECT: "event_id,state,state_changed_at",
      UPDATE: "retention_lock",
    },
  });
}
