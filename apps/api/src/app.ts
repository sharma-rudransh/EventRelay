import express, { type ErrorRequestHandler } from "express";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import type { Pool } from "pg";
import { tenantRoutes } from "./tenants.ts";
import { AdmissionBusy } from "../../../packages/database/src/admission.ts";
import { readinessProbe } from "./readiness.ts";

export function createApp(
  database: Pool,
  baseURL: string,
  secret: string,
  { allowSignup = false, isDraining = (): boolean => false } = {},
) {
  if (secret.length < 32)
    throw new Error(
      "Set BETTER_AUTH_SECRET to a random secret of at least 32 characters",
    );
  const peerHeader = "x-eventrelay-socket-ip";
  const auth = betterAuth({
    database,
    baseURL,
    secret,
    emailAndPassword: { enabled: true, disableSignUp: !allowSignup },
    advanced: { ipAddress: { ipAddressHeaders: [peerHeader] } },
    rateLimit: {
      enabled: true,
      storage: "memory",
      customRules: {
        "/sign-in/email": { max: 5, window: 60 },
        "/sign-up/email": { max: 5, window: 300 },
        "/sign-out": false,
        "/revoke-session": false,
        "/revoke-other-sessions": false,
        "/revoke-sessions": false,
      },
    },
    session: { cookieCache: { enabled: false } },
    telemetry: { enabled: false },
  });
  const app = express();
  app.disable("x-powered-by");
  // A keep-alive socket may still submit a request after the listener closes.
  app.use((_req, res, next) => {
    if (!isDraining()) return next();
    res.set({ Connection: "close", "Cache-Control": "no-store" });
    res.status(503).json({ status: "unavailable" });
  });

  app.get("/api/registration", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ open: allowSignup });
  });

  app.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ status: "ok" });
  });
  const checkReady = readinessProbe(database);
  app.get("/ready", async (_req, res) => {
    const ready = (await checkReady()) && !isDraining();
    res
      .set("Cache-Control", "no-store")
      .status(ready ? 200 : 503)
      .json({ status: ready ? "ready" : "unavailable" });
  });

  const handleAuth = toNodeHandler(auth);
  app.all("/api/auth/*splat", (req, res) => {
    // The Node adapter passes headers to Better Auth. Only the transport,
    // never the caller or an unconfigured proxy, supplies this identity.
    req.headers[peerHeader] = req.socket.remoteAddress;
    return handleAuth(req, res);
  });
  app.use(
    "/v1",
    tenantRoutes(database, async (req, res) => {
      const { headers, response: session } = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
        returnHeaders: true,
      });
      for (const cookie of headers.getSetCookie())
        res.append("Set-Cookie", cookie);
      return session?.user.id ?? null;
    }),
  );
  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof AdmissionBusy) {
      res.set("Retry-After", "1").status(429).json({ error: "admission_busy" });
      return;
    }
    let status = 500;
    if ([400, 413, 415].includes(error.status)) status = error.status;
    // PostgreSQL rejects NUL characters and invalid Unicode in text or jsonb.
    if (["22P05", "22021", "22P02"].includes(error.code)) status = 400;
    res
      .status(status)
      .json({ error: status === 500 ? "internal_error" : "invalid_request" });
  };
  app.use(handleError);
  app.use(
    express.static(
      fileURLToPath(new URL("../../dashboard/out/", import.meta.url)),
    ),
  );
  return app;
}
