import type { Pool } from "pg";
import type { Logger } from "pino";
import { transportReason } from "./attempt-diagnostics.ts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  claimDelivery,
  finishDelivery,
  dispatchAttempt,
} from "../../../packages/database/src/deliveries.ts";
import { mockEndpoint } from "../../../packages/database/src/ingestion.ts";
import { deliveryBody } from "../../../packages/webhooks/envelope.ts";
import {
  signedHeaders,
  signingKey,
} from "../../../packages/webhooks/signatures.ts";
import {
  masterKeys,
  signEndpointBody,
  SigningKeyUnavailable,
} from "../../../packages/webhooks/endpoint-keys.ts";
import {
  postReceiver,
  deliveryHosts,
  ReceiverAddressDenied,
  ReceiverPolicyDenied,
} from "../../../packages/webhooks/receiver-https.ts";

type WorkerOptions = {
  drainDeadline?: () => number;
  logger?: Pick<Logger, "warn">;
  external?: { hosts: ReadonlySet<string>; ring: ReadonlyMap<string, Buffer> };
};

export async function deliverOne(
  db: Pool,
  receiver = mockEndpoint,
  key: Buffer | null = signingKey(),
  {
    onUnauthorized,
    drainDeadline = () => Infinity,
    logger,
    external,
    verifiedOnly = false,
  }: WorkerOptions & {
    onUnauthorized?: () => void;
    verifiedOnly?: boolean;
  } = {},
) {
  if (Number.isFinite(drainDeadline())) return false;
  const claim = await claimDelivery(db, {
    verifiedOnly,
    hosts: [...(external?.hosts ?? [])],
    masterIds: [...(external?.ring.keys() ?? [])],
  });
  if (claim === null) return true;
  if (!claim) return false;
  // Use the time PostgreSQL reported after granting the claim. The local
  // timer bounds retries; PostgreSQL still checks ownership on every write.
  const retryDeadline = performance.now() + claim.lease_remaining_ms;
  let status: number | null = null;
  let retryAfter: string | null = null;
  const demo = claim.url === mockEndpoint && !claim.verified_destination;
  let blockedDestination = demo
    ? !key
    : !external || !claim.verified_destination;
  let reason:
    | ReturnType<typeof transportReason>
    | "blocked_destination"
    | "endpoint_key_unavailable"
    | "http_response" = blockedDestination
    ? "blocked_destination"
    : "transport_unknown";
  if (!blockedDestination) {
    try {
      const body = deliveryBody(
        claim.type,
        claim.data,
        claim.lab_scenario
          ? { scenario: claim.lab_scenario, attempt: claim.attempt_count }
          : undefined,
      );
      if (!demo && external) {
        const response = await postReceiver(
          claim.url,
          external.hosts,
          body,
          "delivery",
          async (start) => {
            const started = await dispatchAttempt(
              db,
              claim,
              (envelope, deadline) => {
                start(
                  signEndpointBody(
                    envelope,
                    external.ring,
                    claim.id,
                    claim.event_id,
                    body,
                  ),
                  deadline,
                );
              },
            );
            if (!started) throw new EndpointAuthorityLost();
          },
        );
        status = response.status;
        retryAfter = response.retryAfter;
        reason = "http_response";
      } else {
        const response = await fetch(receiver, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
          headers: {
            "content-type": "application/json",
            ...signedHeaders(key!, claim.id, claim.event_id, body),
          },
          body,
        });
        status = response.status;
        reason = "http_response";
        retryAfter = response.headers.get("retry-after");
        if (status === 401) onUnauthorized?.();
        await response.body?.cancel();
      }
    } catch (error) {
      if (
        error instanceof ReceiverPolicyDenied ||
        error instanceof SigningKeyUnavailable ||
        error instanceof EndpointAuthorityLost
      ) {
        reason =
          error instanceof ReceiverPolicyDenied
            ? "blocked_destination"
            : "endpoint_key_unavailable";
        // A local DNS answer or unwrap failure can differ on the next worker.
        // Reject this send, but only terminal policy/authority ends the job.
        blockedDestination = !(
          error instanceof SigningKeyUnavailable ||
          error instanceof ReceiverAddressDenied
        );
      } else if (status === null) reason = transportReason(error);
    }
  }
  const fields = {
    eventId: claim.event_id,
    deliveryId: claim.id,
    attempt: claim.attempt_count,
    httpStatus: status,
    reason,
  };
  let recorded: boolean;
  try {
    for (;;) {
      try {
        recorded = await finishDelivery(
          db,
          claim,
          status,
          blockedDestination,
          retryAfter,
        );
        break;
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
  } catch (error) {
    logger?.warn({ event: "completion_unconfirmed", ...fields });
    throw error;
  }
  if (!recorded) logger?.warn({ event: "stale_completion", ...fields });
  else if (status === null || status < 200 || status >= 300)
    logger?.warn({ event: "delivery_attempt_failed", ...fields });
  return true;
}

export class SigningNotReady extends Error {}
class EndpointAuthorityLost extends Error {}

// Probe before the first claim and again after a real signature rejection.
// Normal network failures after startup retain the regular delivery retry policy.
export function verifiedWorker(
  db: Pool,
  receiver = mockEndpoint,
  key: Buffer | null = signingKey(),
  options: WorkerOptions = {},
) {
  let ready = false;
  let nextProbe = 0;
  const external = options.external ?? {
    hosts: deliveryHosts(),
    ring: masterKeys(process.env.EVENTRELAY_ENDPOINT_MASTER_KEYS),
  };
  let probing: Promise<void> | undefined;
  async function checkDemo(key: Buffer) {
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
    if (!ready && external.hosts.size) nextProbe = performance.now() + 5000;
  }
  return async () => {
    if (Number.isFinite(options.drainDeadline?.() ?? Infinity)) return false;
    if (!ready && key && performance.now() >= nextProbe) {
      probing ??= checkDemo(key).finally(() => {
        probing = undefined;
      });
      // A slow fixture must not hold up a verified endpoint's poll.
      if (!external.hosts.size) await probing;
    }
    if (!ready && !external.hosts.size) throw new SigningNotReady();
    return deliverOne(db, receiver, key, {
      ...options,
      external,
      verifiedOnly: !ready,
      onUnauthorized() {
        ready = false;
      },
    });
  };
}
