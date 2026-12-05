import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler } from "express";
import pino, { type Logger } from "pino";
import { AdmissionBusy } from "../../../packages/database/src/admission.ts";

export const apiLogger = pino({ base: null });

// Only these classifications can reach the log, never an exception's text,
// SQL detail, arbitrary error code, request object or raw URL.
const classifications = new Map<string, string>([
  ["ECONNREFUSED", "db_connection_failed"],
  ["57P01", "db_unavailable"],
  ["53300", "db_connections_exhausted"],
  ["55P03", "db_lock_unavailable"],
  ["57014", "db_query_canceled"],
  ["42P01", "db_missing_relation"],
]);

export function apiErrorHandler(
  logger: Pick<Logger, "error">,
  prefix: "" | "/v1",
): ErrorRequestHandler {
  return (error, req, res, _next) => {
    if (!res.headersSent) {
      if (error instanceof AdmissionBusy) {
        res
          .set("Retry-After", "1")
          .status(429)
          .json({ error: "admission_busy" });
        return;
      }
      let status = error?.status;
      // PostgreSQL rejects NUL characters and invalid Unicode in text or jsonb.
      if (["22P05", "22021", "22P02"].includes(error?.code)) status = 400;
      if ([400, 413, 415].includes(status)) {
        res.status(status).json({ error: "invalid_request" });
        return;
      }
    }
    const requestId = randomUUID();
    const template = req.route?.path;
    logger.error({
      event: "api_request_error",
      requestId,
      method: req.method,
      route: prefix + (typeof template === "string" ? template : "/*"),
      code: classifications.get(error?.code) ?? "internal_error",
    });
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res
      .set({ "X-Request-ID": requestId, "Cache-Control": "no-store" })
      .status(500)
      .json({ error: "internal_error" });
  };
}
