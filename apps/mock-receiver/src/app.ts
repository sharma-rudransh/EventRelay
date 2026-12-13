import express, { type ErrorRequestHandler } from "express";
import { z } from "zod";
import { verifySignature } from "../../../packages/webhooks/signatures.ts";
import { envelopeBytes } from "../../../packages/webhooks/envelope.ts";
import type { DatabaseSync } from "node:sqlite";
import { receiverReceipts } from "./receipts.ts";

const eventSchema = z.object({
  control: z.enum(["receiver-activation", "signing-sample"]).optional(),
  type: z.string().trim().min(1).max(128),
  data: z.record(z.string(), z.unknown()),
  lab: z
    .object({
      scenario: z.enum(["retry_once", "reject"]),
      attempt: z.number().int().positive(),
    })
    .optional(),
});

export function createReceiver(key: Buffer, db: DatabaseSync) {
  const receipts = receiverReceipts(db);
  const app = express();
  app.disable("x-powered-by");
  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.post(
    ["/webhooks", "/ready/signing"],
    (req, res, next) => {
      if (!req.is("application/json")) {
        res.status(415).json({ error: "expected_json" });
        return;
      }
      next();
    },
    express.raw({
      type: "application/json",
      limit: envelopeBytes,
      inflate: false,
    }),
    (req, res) => {
      if (
        !Buffer.isBuffer(req.body) ||
        !verifySignature(key, (name) => req.get(name), req.body)
      ) {
        res.status(401).json({ error: "invalid_signature" });
        return;
      }
      // A probe authenticates the same bytes and clock as a delivery but
      // cannot dispatch an event. Its body is not a valid event envelope.
      if (req.path === "/ready/signing") {
        res.sendStatus(204);
        return;
      }
      let envelope: unknown;
      try {
        envelope = JSON.parse(req.body.toString("utf8"));
      } catch {
        res.status(400).json({ error: "invalid_request_body" });
        return;
      }
      const event = eventSchema.safeParse(envelope);
      if (!event.success) {
        res.status(400).json({ error: "invalid_event" });
        return;
      }
      if (event.data.control) {
        res.sendStatus(204);
        return;
      }
      const id = req.get("x-eventrelay-delivery-id")!.toLowerCase();
      try {
        const lab = event.data.lab;
        if (
          (lab?.scenario === "reject" ||
            (lab?.scenario === "retry_once" && lab.attempt === 1)) &&
          !receipts.has(id)
        ) {
          res
            .status(lab.scenario === "reject" ? 410 : 503)
            .json({ error: "lab_failure" });
          return;
        }
        receipts.accept(id, event.data.type);
      } catch {
        res.status(503).json({ error: "receiver_storage_unavailable" });
        return;
      }
      res.status(200).json({ received: true, type: event.data.type });
    },
  );

  // Parser errors can carry the raw body. Return only a fixed error code.
  const handleBodyError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    switch (error.status) {
      case 400:
        res.status(400).json({ error: "invalid_request_body" });
        return;
      case 413:
        res.status(413).json({ error: "payload_too_large" });
        return;
      case 415:
        res.status(415).json({ error: "unsupported_encoding" });
        return;
      default:
        res.status(500).json({ error: "internal_error" });
    }
  };

  app.use(handleBodyError);
  return app;
}
