import type { Pool } from "pg";
import {
  claimDelivery,
  finishDelivery,
} from "../../../packages/database/src/deliveries.ts";
import { mockEndpoint } from "../../../packages/database/src/ingestion.ts";
import {
  signedHeaders,
  signingKey,
} from "../../../packages/webhooks/signatures.ts";

export async function deliverOne(
  db: Pool,
  receiver = mockEndpoint,
  key = signingKey(),
) {
  const claim = await claimDelivery(db);
  if (!claim) return false;
  let status: number | null = null;
  const blockedDestination = claim.url !== mockEndpoint;
  if (!blockedDestination) {
    try {
      const body = Buffer.from(
        JSON.stringify({ type: claim.type, data: claim.data }),
      );
      const response = await fetch(receiver, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
        headers: {
          "content-type": "application/json",
          ...signedHeaders(key, claim.id, claim.event_id, body),
        },
        body,
      });
      status = response.status;
      await response.body?.cancel();
    } catch {
      // Transport errors carry no HTTP status. Never persist the raw message or body.
    }
  }
  await finishDelivery(db, claim, status, blockedDestination);
  return true;
}
