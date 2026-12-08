import { createHash } from "node:crypto";
import type { Request, Response, Router } from "express";
import type { Pool } from "pg";
import {
  searchDeliveries,
  type DeliveryFilters,
  type DeliveryPosition,
} from "../../../packages/database/src/delivery-search.ts";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const states = new Set([
  "pending",
  "processing",
  "retry_wait",
  "delivered",
  "dead_letter",
  "canceled",
]);
const params = new Set([
  "deliveryId",
  "endpointId",
  "eventType",
  "status",
  "from",
  "until",
  "limit",
  "after",
]);

// Compare canonical UTC values without rounding the PostgreSQL microseconds.
function instant(value: string) {
  const match = /^([0-9]{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/.exec(
    value,
  );
  if (!match || value.startsWith("0000")) return null;
  const date = new Date(match[1] + "Z");
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 19) !== match[1]
  )
    return null;
  return `${match[1]}.${(match[2] ?? "").padEnd(6, "0")}Z`;
}
function parse(org: string, query: Record<string, unknown>) {
  for (const [k, v] of Object.entries(query))
    if (
      !params.has(k) ||
      typeof v !== "string" ||
      !v.length ||
      v.includes("\0")
    )
      return null;
  const q = query as Record<string, string | undefined>;
  const filters: DeliveryFilters = {};
  for (const name of ["deliveryId", "endpointId"] as const) {
    if (q[name]) {
      if (!uuid.test(q[name])) return null;
      filters[name] = q[name].toLowerCase();
    }
  }
  if (q.eventType) {
    if (q.eventType.length > 128) return null;
    filters.eventType = q.eventType;
  }
  if (q.status) {
    if (!states.has(q.status)) return null;
    filters.status = q.status;
  }
  for (const name of ["from", "until"] as const) {
    if (q[name]) {
      const time = instant(q[name]);
      if (!time) return null;
      filters[name] = time;
    }
  }
  if (filters.from && filters.until && filters.from >= filters.until)
    return null;
  if (q.limit && !/^(?:[1-9]\d?|100)$/.test(q.limit)) return null;
  const limit = Number(q.limit ?? 25);
  // This fingerprint prevents accidental reuse, not access: membership is
  // checked in SQL on every page, regardless of where a cursor came from.
  const scope = createHash("sha256")
    .update(JSON.stringify([org.toLowerCase(), filters]))
    .digest("base64url");
  let after: DeliveryPosition | null = null;
  if (q.after) {
    if (q.after.length > 256 || !/^[\w-]+$/.test(q.after)) return null;
    const [version, tag, ts, event, id, ...extra] = Buffer.from(
      q.after,
      "base64url",
    )
      .toString("utf8")
      .split("|");
    if (
      version !== "1" ||
      tag !== scope ||
      !ts ||
      instant(ts) !== ts ||
      !uuid.test(event ?? "") ||
      !uuid.test(id ?? "") ||
      extra.length
    )
      return null;
    after = [ts, event, id];
  }
  return { filters, after, scope, limit };
}
export function mountDeliveryHistory(
  router: Router,
  db: Pool,
  requireSession: (req: Request, res: Response) => Promise<string | null>,
) {
  // Two searches per API instance, sharing a five-connection pool. Do not
  // queue excess requests or release on socket close while SQL is still busy.
  let active = 0;
  router.get("/organizations/:org/deliveries", async (req, res) => {
    if (active >= 2) {
      res
        .set("Retry-After", "1")
        .status(429)
        .json({ error: "delivery_search_busy" });
      return;
    }
    active++;
    try {
      const user = await requireSession(req, res);
      if (!user || res.destroyed) return;
      const options = parse(req.params.org, req.query);
      if (!options) {
        res.status(400).json({ error: "invalid_delivery_search" });
        return;
      }
      const page = await searchDeliveries(
        db,
        req.params.org,
        user,
        options.filters,
        options.after,
        options.limit,
      );
      if (!page) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json({
        items: page.items,
        nextCursor: page.next
          ? Buffer.from(["1", options.scope, ...page.next].join("|")).toString(
              "base64url",
            )
          : null,
      });
    } finally {
      active--;
    }
  });
}
