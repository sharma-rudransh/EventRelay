import express, { type ErrorRequestHandler } from "express";
import { z } from "zod";

const eventSchema = z.object({
  type: z.string().trim().min(1).max(128),
  data: z.record(z.string(), z.unknown()),
});

export const app = express();
app.disable("x-powered-by");
app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.post(
  "/webhooks",
  (req, res, next) => {
    if (!req.is("application/json")) {
      res.status(415).json({ error: "expected_json" });
      return;
    }
    next();
  },
  express.json({ limit: "64kb", strict: false }),
  (req, res) => {
    const event = eventSchema.safeParse(req.body);
    if (!event.success) {
      res.status(400).json({ error: "invalid_event" });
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
