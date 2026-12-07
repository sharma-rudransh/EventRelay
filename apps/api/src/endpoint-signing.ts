import type { Router } from "express";
import type { Pool } from "pg";
import {
  manageSigning,
  signingMetadata,
} from "../../../packages/database/src/endpoint-signing.ts";
import { masterKeys } from "../../../packages/webhooks/endpoint-keys.ts";

export function mountEndpointSigning(router: Router, db: Pool) {
  const ring = masterKeys(process.env.EVENTRELAY_ENDPOINT_MASTER_KEYS);
  const path = "/organizations/:org/endpoints/:endpoint/signing-key";
  router.get(path, async (req, res) => {
    const record = await signingMetadata(db, {
      ...req.params,
      owner: res.locals.userId,
    });
    if (!record) res.status(404).json({ error: "not_found" });
    else res.json(record);
  });
  router.post(path, async (req, res) => {
    const { action, expectedRevision, rotationId } = req.body ?? {};
    const targeted =
      action === "promote" ||
      action === "cancel" ||
      action === "sample-prepared";
    if (
      (action !== "issue" &&
        action !== "sample" &&
        action !== "revoke" &&
        action !== "prepare" &&
        !targeted) ||
      (targeted &&
        (typeof rotationId !== "string" ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(
            rotationId,
          ))) ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 ||
      expectedRevision > 2147483646 ||
      Object.keys(req.body).length !== (targeted ? 3 : 2)
    ) {
      res.status(400).json({ error: "invalid_signing_request" });
      return;
    }
    const result = await manageSigning(
      db,
      { ...req.params, owner: res.locals.userId },
      expectedRevision,
      action,
      ring,
      rotationId,
    );
    res.status(result.status).json(result.body);
  });
}
