import { createHash, timingSafeEqual } from "node:crypto";
import type { Router } from "express";
import type { Pool } from "pg";
import { AdmissionBusy } from "../../../packages/database/src/admission.ts";
import {
  issueProof,
  reserveProof,
  confirmProof,
  proofStatus,
} from "../../../packages/database/src/receiver-proofs.ts";
import {
  receiverURL,
  readReceiverProof,
} from "../../../packages/webhooks/receiver-https.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class ProbeCapacityFull extends Error {}
export function mountReceiverVerification(router: Router, db: Pool) {
  const hosts = new Set(
    (process.env.EVENTRELAY_RECEIVER_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  const base = "/organizations/:org/endpoints/:endpoint/verification";
  let active = 0;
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
        if (active >= 4) throw new ProbeCapacityFull();
        active++;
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
}
