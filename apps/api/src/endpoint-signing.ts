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
    const { action, expectedRevision } = req.body ?? {};
    if (
      (action !== "issue" && action !== "sample" && action !== "revoke") ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 ||
      expectedRevision > 2147483646 ||
      Object.keys(req.body).length !== 2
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
    );
    res.status(result.status).json(result.body);
  });
}
