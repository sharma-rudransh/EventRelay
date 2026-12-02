import { Router, json, type Request, type Response } from "express";
import type { Pool } from "pg";
import { findEvent } from "../../../packages/database/src/records.ts";
import {
  addMember,
  createOrganization,
  issueKey,
  listOrganizations,
  lookupKey,
  revokeKey,
} from "../../../packages/database/src/tenancy.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function label(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length > 0 && trimmed.length <= 128) return trimmed;
}

export function tenantRoutes(
  db: Pool,
  sessionUser: (req: Request, res: Response) => Promise<string | null>,
) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/events/:id", async (req, res) => {
    const token = /^Bearer (er_[A-Za-z0-9_-]{43})$/i.exec(
      req.get("authorization") ?? "",
    )?.[1];
    const key = token ? await lookupKey(db, token) : null;
    if (!key) {
      res.status(401).json({ error: "invalid_api_key" });
      return;
    }
    if (key.scope !== "events:read") {
      res.status(403).json({ error: "insufficient_scope" });
      return;
    }
    const event = uuid.test(req.params.id)
      ? await findEvent(db, key.organization_id, req.params.id)
      : null;
    if (!event) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(event);
  });

  router.use("/organizations", async (req, res, next) => {
    const user = await sessionUser(req, res);
    if (!user) {
      res.status(401).json({ error: "session_required" });
      return;
    }
    // A cross-origin HTML form cannot set this header. The API is same-origin.
    if (
      !["GET", "HEAD"].includes(req.method) &&
      req.get("X-EventRelay-Request") !== "1"
    ) {
      res.status(403).json({ error: "request_header_required" });
      return;
    }
    res.locals.userId = user;
    next();
  });
  router.use("/organizations", json({ limit: "8kb" }));
  router.param("org", (_req, res, next, value) => {
    if (!uuid.test(value)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    next();
  });
  router.get("/organizations", async (_req, res) => {
    res.json(await listOrganizations(db, res.locals.userId));
  });
  router.post("/organizations", async (req, res) => {
    const name = label(req.body?.name);
    if (!name) {
      res.status(400).json({ error: "invalid_name" });
      return;
    }
    res.status(201).json(await createOrganization(db, name, res.locals.userId));
  });
  router.post("/organizations/:org/members", async (req, res) => {
    const member = label(req.body?.userId);
    if (!member) {
      res.status(400).json({ error: "invalid_user" });
      return;
    }
    const added = await addMember(
      db,
      req.params.org,
      res.locals.userId,
      member,
    );
    if (!added) {
      res.status(404).json({ error: "member_unavailable" });
      return;
    }
    res.status(201).json({ userId: member, role: "member" });
  });
  router.post("/organizations/:org/keys", async (req, res) => {
    const name = label(req.body?.name);
    const scope = req.body?.scope;
    if (!name || (scope !== "events:read" && scope !== "events:publish")) {
      res.status(400).json({ error: "invalid_key_request" });
      return;
    }
    const key = await issueKey(
      db,
      req.params.org,
      res.locals.userId,
      name,
      scope,
    );
    if (!key) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.status(201).json(key);
  });
  router.delete("/organizations/:org/keys/:id", async (req, res) => {
    const revoked =
      uuid.test(req.params.id) &&
      (await revokeKey(db, req.params.org, res.locals.userId, req.params.id));
    if (!revoked) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.sendStatus(204);
  });
  return router;
}
