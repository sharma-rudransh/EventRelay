import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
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
  onUnauthorized?: () => void,
  drainDeadline = () => Infinity,
) {
  if (Number.isFinite(drainDeadline())) return false;
  const claim = await claimDelivery(db);
  if (claim === null) return true;
  if (!claim) return false;
  // Use the time PostgreSQL reported after granting the claim. The local
  // timer bounds retries; PostgreSQL still checks ownership on every write.
  const retryDeadline = performance.now() + claim.lease_remaining_ms;
  let status: number | null = null;
  let retryAfter: string | null = null;
  const blockedDestination = claim.url !== mockEndpoint;
  if (!blockedDestination) {
    try {
      const body = Buffer.from(
        JSON.stringify({
          type: claim.type,
          data: claim.data,
          ...(claim.lab_scenario && {
            lab: { scenario: claim.lab_scenario, attempt: claim.attempt_count },
          }),
        }),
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
      retryAfter = response.headers.get("retry-after");
      if (status === 401) onUnauthorized?.();
      await response.body?.cancel();
    } catch {
      // Transport errors carry no HTTP status. Never persist the raw message or body.
    }
  }
  for (;;) {
    try {
      await finishDelivery(db, claim, status, blockedDestination, retryAfter);
      // A false result means this attempt no longer owns the delivery.
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "55P03" && code !== "57014") throw error;
      // A transport failure also needs a durable outcome and retry schedule.
      // Only the canceled database write repeats, never the webhook.
      if (performance.now() + 100 >= Math.min(retryDeadline, drainDeadline()))
        throw error;
      await delay(100);
      if (performance.now() >= Math.min(retryDeadline, drainDeadline()))
        throw error;
    }
  }
}

export class SigningNotReady extends Error {}

// Probe before the first claim and again after a real signature rejection.
// Normal network failures after startup retain the regular delivery retry policy.
export function verifiedWorker(
  db: Pool,
  receiver = mockEndpoint,
  key = signingKey(),
  drainDeadline = () => Infinity,
) {
  let ready = false;
  return async () => {
    if (!ready) {
      const body = Buffer.from("{}");
      try {
        const response = await fetch(new URL("/ready/signing", receiver), {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
          headers: {
            "content-type": "application/json",
            ...signedHeaders(key, randomUUID(), randomUUID(), body),
          },
          body,
        });
        await response.body?.cancel();
        ready = response.status === 204;
      } catch {
        /* Retry compatibility checks without consuming a lease. */
      }
      if (!ready) throw new SigningNotReady();
    }
    return deliverOne(
      db,
      receiver,
      key,
      () => {
        ready = false;
      },
      drainDeadline,
    );
  };
}
