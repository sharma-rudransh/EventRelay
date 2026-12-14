import express from "express";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { createAuthMiddleware, isAPIError } from "better-auth/api";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import type { Pool } from "pg";
import { tenantRoutes } from "./tenants.ts";
import { apiErrorHandler, apiLogger } from "./api-errors.ts";
import type { Logger } from "pino";
import { readinessProbe } from "./readiness.ts";
import { browserHeaders, dashboardHeaders } from "./browser-security.ts";
import { revocableSignOut } from "./sign-out.ts";
import { sessionListLimit } from "./session-list-limit.ts";

const peerHeader = "x-eventrelay-socket-ip";

export function createAuth(
  database: Pool,
  baseURL: string,
  secret: string,
  mode: "closed" | "open" | "bootstrap",
  logger: Pick<Logger, "error" | "warn"> = apiLogger,
) {
  if (secret.length < 32)
    throw new Error(
      "Set BETTER_AUTH_SECRET to a random secret of at least 32 characters",
    );
  return betterAuth({
    database,
    baseURL,
    secret,
    emailAndPassword: {
      enabled: true,
      disableSignUp: mode === "closed",
      autoSignIn: mode !== "bootstrap",
    },
    plugins: [revocableSignOut(logger)],
    hooks: {
      before: sessionListLimit(),
      // Only project successful HTTP responses. The server-side session API
      // and Better Auth's cookie and revocation logic need the original record.
      after: createAuthMiddleware(async (ctx) => {
        if (
          !ctx.request ||
          !["/sign-up/email", "/sign-in/email", "/get-session"].includes(
            ctx.path,
          )
        )
          return;
        const result = ctx.context.returned;
        if (!result || isAPIError(result)) return;
        const record = result as {
          user?: { id: string };
          session?: { id: string; expiresAt: Date };
        };
        if (typeof record.user?.id !== "string")
          throw ctx.error("INTERNAL_SERVER_ERROR");
        const user = { id: record.user.id };
        if (ctx.path === "/get-session") {
          if (!record.session) throw ctx.error("INTERNAL_SERVER_ERROR");
          const { id, expiresAt } = record.session;
          return ctx.json({ user, session: { id, expiresAt } });
        }
        return ctx.json({ user });
      }),
    },
    advanced: { ipAddress: { ipAddressHeaders: [peerHeader] } },
    rateLimit: {
      enabled: true,
      storage: "memory",
      customRules: {
        "/sign-in/email": { max: 5, window: 60 },
        "/sign-up/email": { max: 5, window: 300 },
        "/sign-out": false,
        // Discovery for targeted revocation has its own per-account limit.
        "/list-sessions": false,
        "/revoke-session": false,
        "/revoke-other-sessions": false,
        "/revoke-sessions": false,
      },
    },
    // PostgreSQL additionally caps renewals at seven days from creation.
    session: {
      cookieCache: { enabled: false },
      expiresIn: 86400,
      updateAge: 3600,
    },
    telemetry: { enabled: false },
    // Translate known diagnostics to fixed events without forwarding adapter
    // messages or their arguments (which may include database details).
    logger: {
      log(level, message) {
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
}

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
  const auth = createAuth(
    database,
    baseURL,
    secret,
    allowSignup ? "open" : "closed",
    logger,
  );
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

  // Bound the stream before the auth adapter parses JSON or form fields.
  // Pass text, not a parsed object, so the adapter preserves the body format.
  app.use(
    "/api/auth",
    (_req, res, next) => {
      res.set("Cache-Control", "no-store");
      next();
    },
    express.raw({ type: () => true, limit: "16kb", inflate: false }),
  );
  app.all("/api/auth/*splat", (req, res) => {
    if (Buffer.isBuffer(req.body)) req.body = req.body.toString("utf8");
    // The Node adapter passes headers to Better Auth. Only the transport,
    // never the caller or an unconfigured proxy, supplies this identity.
    req.headers[peerHeader] = req.socket.remoteAddress;
    return toNodeHandler(async (request) => {
      const response = await auth.handler(request);
      if (
        response.status === 404 &&
        !response.headers.get("content-type")?.includes("application/json")
      )
        return Response.json({ error: "not_found" }, { status: 404 });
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
      // A delayed inspector response must neither replace a newer sign-in
      // nor clear it when the original session has expired.
      const readOnly = /\/(?:dashboard|events\/[^/]+\/payload)\/?$/i.test(
        req.path,
      );
      const { headers, response: session } = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
        query: { disableRefresh: readOnly },
        returnHeaders: true,
      });
      if (!readOnly) {
        for (const cookie of headers.getSetCookie())
          res.append("Set-Cookie", cookie);
      }
      return session?.user.id ?? null;
    }),
    apiErrorHandler(logger, "/v1"),
  );
  app.use(["/api", "/v1"], (_req, res) => {
    res
      .set("Cache-Control", "no-store")
      .status(404)
      .json({ error: "not_found" });
  });
  const setHeaders = dashboardHeaders(dashboard, logger);
  app.use(
    express.static(dashboard, {
      setHeaders,
    }),
  );
  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store").status(404);
    if (!["GET", "HEAD"].includes(req.method) || !req.accepts("html")) {
      res.json({ error: "not_found" });
      return;
    }
    const file = resolve(dashboard, "404.html");
    setHeaders(res, file);
    res.sendFile(
      file,
      { cacheControl: false, acceptRanges: false },
      (error) => {
        if (!error) return;
        if ("code" in error && error.code === "ENOENT" && !res.headersSent) {
          res
            .type("html")
            .send(
              '<!doctype html><html lang="en"><title>Page not found</title><main><h1>Page not found</h1><a href="/">Return to EventRelay</a></main></html>',
            );
        } else next(error);
      },
    );
  });
  app.use(apiErrorHandler(logger, ""));
  return app;
}
