import express from "express";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import type { Pool } from "pg";
import { tenantRoutes } from "./tenants.ts";
import { apiErrorHandler, apiLogger } from "./api-errors.ts";
import type { Logger } from "pino";
import { readinessProbe } from "./readiness.ts";
import { browserHeaders, dashboardHeaders } from "./browser-security.ts";

export function createApp(
  database: Pool,
  baseURL: string,
  secret: string,
  {
    allowSignup = false,
    isDraining = () => false,
    logger = apiLogger,
    dashboard = fileURLToPath(new URL("../../dashboard/out/", import.meta.url)),
  }: {
    allowSignup?: boolean;
    isDraining?: () => boolean;
    logger?: Pick<Logger, "error" | "warn">;
    dashboard?: string;
  } = {},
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
    // Translate known diagnostics to fixed events without forwarding adapter
    // messages or their arguments (which may include database details).
    logger: {
      log(level, message) {
        // Sign-out can return success despite a failed server-side deletion.
        if (
          level === "error" &&
          message === "Failed to delete session from database"
        ) {
          logger.error({ event: "session_deletion_failed" });
          return;
        }
        if (
          level === "warn" &&
          (message ===
            "[better-auth] Warning: your BETTER_AUTH_SECRET appears low-entropy. Use a randomly generated secret for production." ||
            message ===
              "[better-auth] Warning: the current secret appears low-entropy. Use a randomly generated secret for production.")
        ) {
          logger.warn(
            { event: "weak_auth_secret" },
            "Use a randomly generated authentication secret.",
          );
        }
      },
    },
  });
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set(browserHeaders);
    next();
  });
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

  app.all("/api/auth/*splat", (req, res) => {
    // The Node adapter passes headers to Better Auth. Only the transport,
    // never the caller or an unconfigured proxy, supplies this identity.
    req.headers[peerHeader] = req.socket.remoteAddress;
    return toNodeHandler(async (request) => {
      const response = await auth.handler(request);
      // Classify the library's completed response once, not its raw diagnostics
      // (development builds can log the same database exception twice).
      if (
        response.status === 422 &&
        response.headers.get("content-type")?.includes("application/json")
      ) {
        const failure = await response
          .clone()
          .json()
          .catch(() => null);
        if (failure?.code === "FAILED_TO_CREATE_USER")
          logger.error({ event: "account_creation_failed" });
      }
      if (response.status !== 500) return response;
      // Preserve cookie deletions already issued by Better Auth, including
      // their original scope, without forwarding a fresh session or error body.
      for (const cookie of response.headers.getSetCookie()) {
        if (/^[^=;]+=;/.test(cookie) && /;\s*Max-Age=0(?:;|$)/i.test(cookie))
          res.append("Set-Cookie", cookie);
      }
      throw new Error("Authentication request failed");
    })(req, res);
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
    apiErrorHandler(logger, "/v1"),
  );
  app.use(apiErrorHandler(logger, ""));
  app.use(
    express.static(dashboard, {
      setHeaders: dashboardHeaders(dashboard, logger),
    }),
  );
  return app;
}
