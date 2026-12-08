import { createHash, timingSafeEqual, randomUUID } from "node:crypto";
import type { Router, Response } from "express";
import type { Pool } from "pg";
import {
  AdmissionBusy,
  transaction,
} from "../../../packages/database/src/admission.ts";
import {
  issueProof,
  reserveProof,
  confirmProof,
  proofStatus,
} from "../../../packages/database/src/receiver-proofs.ts";
import {
  receiverURL,
  readReceiverProof,
  postReceiver,
  receiverHosts,
  deliveryHosts,
  ReceiverPolicyDenied,
} from "../../../packages/webhooks/receiver-https.ts";
import {
  activationStep,
  activationKey,
} from "../../../packages/database/src/receiver-activation.ts";
import {
  masterKeys,
  signEndpointBody,
  SigningKeyUnavailable,
} from "../../../packages/webhooks/endpoint-keys.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class ProbeCapacityFull extends Error {}
class ActivationChanged extends Error {}
export function mountReceiverVerification(router: Router, db: Pool) {
  const hosts = receiverHosts();
  const allowedPosts = deliveryHosts();
  const ring = masterKeys(process.env.EVENTRELAY_ENDPOINT_MASTER_KEYS);
  const base = "/organizations/:org/endpoints/:endpoint/verification";
  let active = 0;
  const takeSlot = () => {
    if (active >= 4) throw new ProbeCapacityFull();
    active++;
  };
  router.param("endpoint", (_req, res, next, id) => {
    if (uuid.test(id)) next();
    else res.status(404).json({ error: "not_found" });
  });
  router.get(base, async (req, res) => {
    const status = await proofStatus(db, {
      ...req.params,
      owner: res.locals.userId,
    });
    if (status) res.json(status);
    else res.status(404).json({ error: "not_found" });
  });
  router.post(base, async (req, res) => {
    const url = receiverURL(req.body?.url, hosts);
    const issued = await issueProof(
      db,
      { ...req.params, owner: res.locals.userId },
      url && Object.keys(req.body).length === 1 ? url.href : null,
    );
    if (issued === "invalid")
      res.status(400).json({ error: "receiver_url_not_allowed" });
    else if (issued === "cooldown")
      res
        .set("Retry-After", "60")
        .status(429)
        .json({ error: "challenge_cooldown" });
    else if (!issued) res.status(404).json({ error: "not_found" });
    else res.status(201).json(issued);
  });
  router.post(`${base}/:id/check`, async (req, res) => {
    const scope = { ...req.params, owner: res.locals.userId };
    if (!uuid.test(scope.id)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    let acquired = false;
    try {
      const candidate = await reserveProof(db, scope, scope.id, () => {
        takeSlot();
        acquired = true;
      });
      if (!candidate) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      if (candidate === "unavailable") {
        res.status(409).json({ error: "challenge_unavailable" });
        return;
      }
      // The owner installs the issued value; the outbound GET never tells the
      // receiver what to return. Compare exact bytes, allowing one trailing LF.
      const body = await readReceiverProof(candidate.url, hosts).catch(
        () => null,
      );
      if (
        !body ||
        !timingSafeEqual(
          createHash("sha256")
            .update(body.at(-1) === 10 ? body.subarray(0, -1) : body)
            .digest(),
          candidate.proof_digest,
        )
      ) {
        res.status(422).json({ error: "receiver_proof_failed" });
        return;
      }
    } catch (error) {
      if (!(error instanceof ProbeCapacityFull)) throw error;
      res
        .set("Retry-After", "4")
        .status(429)
        .json({ error: "verification_busy" });
      return;
    } finally {
      if (acquired) active--;
    }
    try {
      const confirmed = await confirmProof(db, scope, scope.id);
      if (confirmed === null) res.status(404).json({ error: "not_found" });
      else if (!confirmed)
        res.status(409).json({ error: "challenge_unavailable" });
      else res.json({ id: scope.id, state: "verified" });
    } catch (error) {
      if (!(error instanceof AdmissionBusy)) throw error;
      res.status(409).json({
        error: "challenge_spent",
        message:
          "Verification could not be saved. Issue and install a fresh challenge.",
      });
    }
  });
  router.post(`${base}/:id/activate`, async (req, res) => {
    const { destinationRevision, signingRevision } = req.body ?? {};
    if (!uuid.test(req.params.id)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    if (
      ![destinationRevision, signingRevision].every(
        (n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647,
      ) ||
      Object.keys(req.body).length !== 2
    ) {
      res.status(400).json({ error: "invalid_activation" });
      return;
    }
    const scope = {
      ...req.params,
      destinationRevision,
      signingRevision,
      owner: res.locals.userId,
    };
    let acquired = false;
    try {
      const candidate = await activationStep(db, scope, (url) => {
        if (!receiverURL(url, allowedPosts)) throw new ReceiverPolicyDenied();
        takeSlot();
        acquired = true;
      });
      if (candidate.kind !== "test") {
        activationResponse(res, candidate);
        return;
      }
      const body = Buffer.from(
        '{"control":"receiver-activation","type":"eventrelay.activation.test","data":{}}',
      );
      let status: number;
      try {
        ({ status } = await postReceiver(
          candidate.url,
          allowedPosts,
          body,
          "activation",
          (start) =>
            transaction(db, async (tx) => {
              const current = await activationKey(tx, scope, true);
              if (!current || current.url !== candidate.url)
                throw new ActivationChanged();
              start(
                signEndpointBody(
                  current,
                  ring,
                  randomUUID(),
                  randomUUID(),
                  body,
                ),
              );
            }),
        ));
      } catch (e) {
        if ((e as { code?: string })?.code === "55P03")
          throw new AdmissionBusy();
        if (e instanceof ActivationChanged) {
          res.status(409).json({ error: "activation_changed" });
          return;
        }
        if (e instanceof SigningKeyUnavailable) {
          res.status(503).json({ error: "signing_key_unavailable" });
          return;
        }
        status = 0;
      }
      if (status < 200 || status >= 300) {
        res.status(422).json({ error: "receiver_test_failed" });
        return;
      }
      activationResponse(res, await activationStep(db, scope));
    } catch (e) {
      if (e instanceof ReceiverPolicyDenied) {
        res.status(409).json({ error: "receiver_delivery_disabled" });
        return;
      }
      if (!(e instanceof ProbeCapacityFull)) throw e;
      res
        .set("Retry-After", "4")
        .status(429)
        .json({ error: "verification_busy" });
    } finally {
      if (acquired) active--;
    }
  });
}

function activationResponse(
  res: Response,
  r: Awaited<ReturnType<typeof activationStep>>,
) {
  if (r.kind === "active") res.json({ destinationRevision: r.revision });
  else if (r.kind === "absent") res.status(404).json({ error: "not_found" });
  else if (r.kind === "cooldown")
    res
      .set("Retry-After", "60")
      .status(429)
      .json({ error: "activation_cooldown" });
  else
    res.status(409).json({
      error:
        r.kind === "limit"
          ? "destination_revision_limit"
          : "activation_changed",
    });
}
