import {
  Router,
  json,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import type { Pool } from "pg";
import { mountReceiverVerification } from "./receiver-verification.ts";
import { mountEndpointSigning } from "./endpoint-signing.ts";
import { mountDeliveryHistory } from "./delivery-history.ts";
import {
  changeMember,
  listMembers,
} from "../../../packages/database/src/memberships.ts";
import {
  dashboard,
  eventPayload,
  setEndpointEnabled,
} from "../../../packages/database/src/dashboard.ts";
import { replayDelivery } from "../../../packages/database/src/deliveries.ts";
import {
  retireEndpoint,
  endpointDetail,
  listEndpoints,
} from "../../../packages/database/src/endpoints.ts";
import {
  deliveryHistory,
  addSubscription,
  publishEvent,
  subscribeEndpoint,
} from "../../../packages/database/src/ingestion.ts";
import { findEvent } from "../../../packages/database/src/records.ts";
import {
  createOrganization,
  inventoryLimits,
  inventoryPageSize,
  issueKey,
  type KeyScope,
  listKeyMetadata,
  listOrganizations,
  lookupKey,
  revokeKey,
} from "../../../packages/database/src/tenancy.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validRevision(value: unknown) {
  return (
    value === undefined ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= 2147483647)
  );
}

function label(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length > 0 && trimmed.length <= 128) return trimmed;
}

function validEventValue(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof value === "number")
    return (
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))
    );
  if (value && typeof value === "object")
    return Object.values(value).every((child) =>
      validEventValue(child, depth + 1),
    );
  return true;
}

export function tenantRoutes(
  db: Pool,
  sessionUser: (req: Request, res: Response) => Promise<string | null>,
) {
  const router = Router();
  const limits = inventoryLimits();
  function inventory<T extends { id: string }>(res: Response, rows: T[]) {
    if (rows.length > inventoryPageSize)
      res.set("X-EventRelay-Next", rows[inventoryPageSize - 1].id);
    res.json(rows.slice(0, inventoryPageSize));
  }
  const cursor: RequestHandler<Record<string, string>> = (req, res, next) => {
    const after = req.query.after;
    if (
      after !== undefined &&
      (typeof after !== "string" || !uuid.test(after))
    ) {
      res.status(400).json({ error: "invalid_cursor" });
      return;
    }
    res.locals.after = after;
    next();
  };
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  function requireKey(scope: KeyScope): RequestHandler {
    return async (req, res, next) => {
      const token = /^Bearer (er_[A-Za-z0-9_-]{43})$/i.exec(
        req.get("authorization") ?? "",
      )?.[1];
      const key = token ? await lookupKey(db, token) : null;
      if (!key) {
        res.status(401).json({ error: "invalid_api_key" });
        return;
      }
      if (key.scope !== scope) {
        res.status(403).json({ error: "insufficient_scope" });
        return;
      }
      res.locals.organizationId = key.organization_id;
      res.locals.keyId = key.id;
      next();
    };
  }

  const eventJson = json({ limit: "64kb", inflate: false });
  async function publish(
    req: Request,
    res: Response,
    org: string,
    owner?: string,
  ) {
    if (!req.is("application/json")) {
      res.status(415).json({ error: "expected_json" });
      return;
    }
    const key = req.get("Idempotency-Key");
    const type = label(req.body?.type);
    const data = req.body?.data;
    if (
      !key ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(key) ||
      !type ||
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      !validEventValue(data)
    ) {
      res.status(400).json({ error: "invalid_event_request" });
      return;
    }
    const result = await publishEvent(
      db,
      org,
      key,
      type,
      data,
      owner === undefined ? { keyId: res.locals.keyId } : { owner },
    );
    if (result.status === 429)
      res.set(
        "Retry-After",
        result.error === "publish_rate_limited" ? "60" : "1",
      );
    res
      .status(result.status)
      .json(
        result.id
          ? { id: result.id }
          : { error: result.error ?? "idempotency_conflict" },
      );
  }
  router.post("/events", requireKey("events:publish"), eventJson, (req, res) =>
    publish(req, res, res.locals.organizationId),
  );

  router.get(
    "/events/:id/deliveries",
    requireKey("events:read"),
    async (req, res) => {
      const { after } = req.query;
      let position;
      if (after !== undefined) {
        const [delivery, before, ...extra] =
          typeof after === "string" ? after.split(":") : [];
        if (
          !uuid.test(delivery ?? "") ||
          !/^[1-9]\d{0,9}$/.test(before ?? "") ||
          Number(before) > 2147483647 ||
          extra.length
        ) {
          res.status(400).json({ error: "invalid_cursor" });
          return;
        }
        position = { delivery, before: Number(before) };
      }
      const history =
        typeof req.params.id === "string" && uuid.test(req.params.id)
          ? await deliveryHistory(
              db,
              res.locals.organizationId,
              req.params.id,
              position,
            )
          : null;
      if (!history) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json(history);
    },
  );

  router.get("/events/:id", requireKey("events:read"), async (req, res) => {
    const event =
      typeof req.params.id === "string" && uuid.test(req.params.id)
        ? await findEvent(db, res.locals.organizationId, req.params.id)
        : null;
    if (!event) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(event);
  });

  async function requireSession(req: Request, res: Response) {
    const user = await sessionUser(req, res);
    if (!user) res.status(401).json({ error: "session_required" });
    return user;
  }
  // Search admission must precede even the session's database lookup.
  mountDeliveryHistory(router, db, requireSession);
  router.use("/organizations", async (req, res, next) => {
    const user = await requireSession(req, res);
    if (!user) return;
    // A cross-origin HTML form cannot set this header. The API is same-origin.
    if (
      !["GET", "HEAD"].includes(req.method) &&
      req.get("X-EventRelay-Request") !== "1"
    ) {
      res.status(403).json({ error: "request_header_required" });
      return;
    }
    const expected = req.get("X-EventRelay-Expected-User");
    if (expected !== undefined && expected !== user) {
      res.status(412).json({ error: "session_account_mismatch" });
      return;
    }
    res.locals.userId = user;
    next();
  });
  router.param("org", (_req, res, next, value) => {
    if (!uuid.test(value)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    next();
  });
  const requireExpectedUser: RequestHandler<Record<string, string>> = (
    req,
    res,
    next,
  ) => {
    // A different tab may have replaced the session since the draft was opened.
    // Identity comes from the session; the header is only a precondition.
    if (req.get("X-EventRelay-Expected-User") !== res.locals.userId) {
      res.status(412).json({ error: "session_account_mismatch" });
      return;
    }
    next();
  };
  router.post(
    "/organizations/:org/events",
    requireExpectedUser,
    eventJson,
    (req, res) => publish(req, res, req.params.org, res.locals.userId),
  );
  router.use("/organizations", json({ limit: "8kb" }));
  mountReceiverVerification(router, db);
  mountEndpointSigning(router, db);
  router.get("/organizations", cursor, async (_req, res) => {
    const organizations = await listOrganizations(
      db,
      res.locals.userId,
      res.locals.after,
    );
    res.set("X-EventRelay-User-ID", res.locals.userId);
    inventory(res, organizations);
  });
  const creationIntent: RequestHandler<Record<string, string>> = (
    req,
    res,
    next,
  ) => {
    const id = req.get("Idempotency-Key");
    if (id === undefined) return next();
    if (!uuid.test(id)) {
      res.status(400).json({ error: "invalid_creation_request" });
      return;
    }
    requireExpectedUser(req, res, next);
  };
  router.post("/organizations", creationIntent, async (req, res) => {
    const name = label(req.body?.name);
    if (!name) {
      res.status(400).json({ error: "invalid_name" });
      return;
    }
    const created = await createOrganization(
      db,
      name,
      res.locals.userId,
      limits,
      req.get("Idempotency-Key"),
    );
    if (!created) res.status(409).json({ error: "organization_limit" });
    else if (created === "conflict")
      res.status(409).json({ error: "idempotency_conflict" });
    else
      res.status("recovered" in created ? 200 : 201).json({ id: created.id });
  });
  router.get("/organizations/:org/members", async (req, res) => {
    const after = req.query.after ?? "";
    if (
      Object.keys(req.query).some((k) => k !== "after") ||
      typeof after !== "string" ||
      after.length > 128 ||
      after.includes("\0")
    ) {
      res.status(400).json({ error: "invalid_member_cursor" });
      return;
    }
    const page = await listMembers(
      db,
      req.params.org,
      res.locals.userId,
      after,
    );
    if (!page) res.status(404).json({ error: "not_found" });
    else res.json(page);
  });
  function rosterVersion(req: Request, res: Response) {
    const version = req.get("X-EventRelay-Roster-Version");
    if (!version || !uuid.test(version)) {
      res.status(version === undefined ? 428 : 400).json({
        error:
          version === undefined
            ? "roster_version_required"
            : "invalid_roster_version",
      });
      return null;
    }
    return version;
  }
  router.post(
    "/organizations/:org/members",
    requireExpectedUser,
    async (req, res) => {
      const member = label(req.body?.userId);
      if (!member) {
        res.status(400).json({ error: "invalid_user" });
        return;
      }
      const version = rosterVersion(req, res);
      if (!version) return;
      const status = await changeMember(
        db,
        req.params.org,
        res.locals.userId,
        member,
        "added",
        version,
      );
      if (status !== 201) {
        res.status(status).json({
          error: status === 412 ? "roster_changed" : "member_unavailable",
        });
        return;
      }
      res.status(201).json({ userId: member, role: "member" });
    },
  );
  router.delete(
    "/organizations/:org/members/:userId",
    requireExpectedUser,
    async (req, res) => {
      const target = req.params.userId;
      if (!target || target.length > 128 || target.includes("\0")) {
        res.status(400).json({ error: "invalid_user" });
        return;
      }
      const version = rosterVersion(req, res);
      if (!version) return;
      const status = await changeMember(
        db,
        req.params.org,
        res.locals.userId,
        target,
        "removed",
        version,
      );
      if (status === 204) res.status(204).end();
      else
        res.status(status).json({
          error:
            status === 409
              ? "last_owner"
              : status === 412
                ? "roster_changed"
                : "member_unavailable",
        });
    },
  );
  router.post(
    "/organizations/:org/endpoints",
    creationIntent,
    async (req, res) => {
      const type = label(req.body?.type);
      const setup = req.body?.setup;
      if (
        !type ||
        (setup !== undefined && setup !== "https") ||
        Object.keys(req.body).some((key) => key !== "type" && key !== "setup")
      ) {
        res.status(400).json({ error: "invalid_subscription" });
        return;
      }
      const endpoint = await subscribeEndpoint(
        db,
        req.params.org,
        res.locals.userId,
        type,
        setup === "https",
        req.get("Idempotency-Key"),
      );
      if (endpoint === "conflict") {
        res.status(409).json({ error: "idempotency_conflict" });
        return;
      }
      if (endpoint === "inventory_limit") {
        res.status(409).json({
          error: "endpoint_inventory_limit",
          message:
            "Endpoint inventory is full, including retired endpoints. Retiring another endpoint will not free a slot.",
        });
        return;
      }
      if (endpoint === "limit") {
        res.status(409).json({ error: "subscription_limit" });
        return;
      }
      if (!endpoint) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.status("recovered" in endpoint ? 200 : 201).json({ id: endpoint.id });
    },
  );
  router.post("/organizations/:org/deliveries/:id/replay", async (req, res) => {
    const { org, id } = req.params;
    const afterAttempt = req.body?.afterAttempt;
    const expected = req.body?.expectedCurrentRevision;
    if (
      !validRevision(expected) ||
      !Number.isInteger(afterAttempt) ||
      afterAttempt < 1 ||
      afterAttempt > 2147483647
    ) {
      res.status(400).json({ error: "invalid_replay_attempt" });
      return;
    }
    const status = uuid.test(id)
      ? await replayDelivery(
          db,
          org,
          id,
          res.locals.userId,
          afterAttempt,
          expected,
        )
      : 404;
    if (status === 202 || status === 200) {
      res.status(status).json({ id });
      return;
    }
    if (status === 429) {
      res
        .set("Retry-After", "1")
        .status(429)
        .json({ error: "delivery_queue_full" });
      return;
    }
    res.status(status).json({
      error: status === 404 ? "not_found" : "replay_state_conflict",
    });
  });
  router.get(
    "/organizations/:org/events/:id/payload",
    requireExpectedUser,
    async (req, res) => {
      const { org, id } = req.params;
      const payload = uuid.test(id)
        ? await eventPayload(db, org, res.locals.userId, id)
        : undefined;
      if (!payload) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json(payload);
    },
  );
  router.get("/organizations/:org/dashboard", async (req, res) => {
    const selected = req.query.event;
    if (
      selected !== undefined &&
      (typeof selected !== "string" || !uuid.test(selected))
    ) {
      res.status(400).json({ error: "invalid_event" });
      return;
    }
    const snapshot = await dashboard(
      db,
      req.params.org,
      res.locals.userId,
      selected ?? null,
    );
    if (!snapshot) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(snapshot);
  });
  router.patch("/organizations/:org/endpoints/:id", async (req, res) => {
    if (
      typeof req.body?.enabled !== "boolean" ||
      !validRevision(req.body.expectedCurrentRevision)
    ) {
      res.status(400).json({ error: "invalid_subscription" });
      return;
    }
    const updated =
      uuid.test(req.params.id) &&
      (await setEndpointEnabled(
        db,
        req.params.org,
        res.locals.userId,
        req.params.id,
        req.body.enabled,
        req.body.expectedCurrentRevision,
      ));
    if (updated === "changed") {
      res.status(412).json({ error: "destination_changed" });
      return;
    }
    if (updated === "activation_required") {
      res.status(409).json({ error: "activation_required" });
      return;
    }
    if (!updated) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.sendStatus(204);
  });
  router.get("/organizations/:org/endpoints", async (req, res) => {
    const { after, retired } = req.query;
    if (
      (after !== undefined &&
        (typeof after !== "string" || !uuid.test(after))) ||
      (retired !== undefined && retired !== "true" && retired !== "false")
    ) {
      res.status(400).json({ error: "invalid_filter" });
      return;
    }
    const page = await listEndpoints(
      db,
      req.params.org,
      res.locals.userId,
      retired === "true",
      after ?? null,
    );
    if (!page) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(page);
  });
  router.get("/organizations/:org/endpoints/:id", async (req, res) => {
    const { org, id } = req.params;
    const ep =
      uuid.test(id) && (await endpointDetail(db, org, res.locals.userId, id));
    if (!ep) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(ep);
  });
  router.post(
    "/organizations/:org/endpoints/:id/subscriptions",
    async (req, res) => {
      const { org, id } = req.params;
      const type = label(req.body?.type);
      if (
        !type ||
        !validRevision(req.body.expectedCurrentRevision) ||
        Object.keys(req.body).some(
          (k) => k !== "type" && k !== "expectedCurrentRevision",
        )
      ) {
        res.status(400).json({ error: "invalid_subscription" });
        return;
      }
      const status = uuid.test(id)
        ? await addSubscription(
            db,
            org,
            res.locals.userId,
            id,
            type,
            req.body.expectedCurrentRevision,
          )
        : 404;
      if (status === 412) {
        res.status(412).json({ error: "destination_changed" });
        return;
      }
      res
        .status(status)
        .json(
          status === 404
            ? { error: "not_found" }
            : status === 409
              ? { error: "subscription_limit" }
              : { id, type },
        );
    },
  );
  router.post("/organizations/:org/endpoints/:id/retire", async (req, res) => {
    const { org, id } = req.params;
    const result =
      uuid.test(id) && (await retireEndpoint(db, org, res.locals.userId, id));
    if (!result) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(result);
  });
  router.post("/organizations/:org/lab", async (req, res) => {
    const { endpoint, scenario, requestId } = req.body ?? {};
    if (
      typeof endpoint !== "string" ||
      !uuid.test(endpoint) ||
      typeof requestId !== "string" ||
      !uuid.test(requestId) ||
      !["retry_once", "reject"].includes(scenario)
    ) {
      res.status(400).json({ error: "invalid_lab_request" });
      return;
    }
    const result = await publishEvent(
      db,
      req.params.org,
      "lab/" + requestId,
      "lab." + scenario,
      { endpoint, scenario },
      { owner: res.locals.userId, lab: { endpoint, scenario } },
    );
    if (result.status === 429)
      res.set(
        "Retry-After",
        result.error === "publish_rate_limited" ? "60" : "1",
      );
    res
      .status(result.status)
      .json(
        result.id
          ? { id: result.id }
          : { error: result.error ?? "idempotency_conflict" },
      );
  });
  router.get("/organizations/:org/keys", cursor, async (req, res) => {
    const keys = await listKeyMetadata(
      db,
      req.params.org,
      res.locals.userId,
      res.locals.after,
    );
    if (keys === null) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    inventory(
      res,
      keys.map(({ id, name, scope, createdAt, revokedAt }) => ({
        id,
        name,
        scope,
        createdAt,
        revokedAt,
      })),
    );
  });
  const issue: RequestHandler<Record<string, string>> = async (req, res) => {
    const name = label(req.body?.name);
    const scope = req.body?.scope;
    const requestId = req.params.requestId;
    if (
      !name ||
      name.includes("\0") ||
      (scope !== "events:read" && scope !== "events:publish") ||
      (requestId !== undefined && !uuid.test(requestId))
    ) {
      res.status(400).json({ error: "invalid_key_request" });
      return;
    }
    const key = await issueKey(
      db,
      req.params.org,
      res.locals.userId,
      name,
      scope,
      requestId,
      limits,
    );
    if (!key) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    if (key.status === 429) res.set("Retry-After", "60");
    res.status(key.status).json(key.body);
  };
  router.post("/organizations/:org/keys", issue);
  router.put(
    "/organizations/:org/key-requests/:requestId",
    requireExpectedUser,
    issue,
  );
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
