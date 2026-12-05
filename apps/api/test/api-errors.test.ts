import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import pino from "pino";
import request from "supertest";
import { afterEach, expect, it, vi } from "vitest";
import * as tenancy from "../../../packages/database/src/tenancy.ts";
import { AdmissionBusy } from "../../../packages/database/src/admission.ts";
import { createApp } from "../src/app.ts";

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const pool = new Pool();
  const lines: string[] = [];
  const logger = pino({ base: null }, { write: (line) => lines.push(line) });
  const app = createApp(
    pool,
    "http://127.0.0.1:3000",
    randomBytes(32).toString("hex"),
    { logger },
  );
  return { app, pool, lines };
}

it("logs an unexpected publish failure once, using only safe fields", async () => {
  const { app, pool, lines } = fixture();
  const key = "er_" + randomBytes(32).toString("base64url");
  const suppliedId = randomUUID();
  vi.spyOn(tenancy, "lookupKey").mockResolvedValue({
    scope: "events:publish",
    organization_id: randomUUID(),
  });
  vi.spyOn(pool, "query").mockRejectedValue(
    Object.assign(new Error("sensitive SQL message"), {
      detail: "sensitive binding",
      code: "private-driver-code",
    }),
  );
  try {
    const response = await request(app)
      .post("/v1/events?secret=private-query")
      .set("Authorization", "Bearer " + key)
      .set("Cookie", "session=private-cookie")
      .set("X-Request-ID", suppliedId)
      .set("Idempotency-Key", "private-idempotency-key")
      .send({ type: "example", data: { text: "private-payload" } })
      .expect("Cache-Control", "no-store")
      .expect(500, { error: "internal_error" });
    const id = response.headers["x-request-id"];
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(id).not.toBe(suppliedId);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        level: 50,
        time: expect.any(Number),
        event: "api_request_error",
        method: "POST",
        route: "/v1/events",
        code: "internal_error",
        requestId: id,
      },
    ]);
  } finally {
    await pool.end();
  }
});

it("keeps expected request and admission errors out of the error log", async () => {
  const { app, pool, lines } = fixture();
  const key = "Bearer er_" + randomBytes(32).toString("base64url");
  const lookup = vi.spyOn(tenancy, "lookupKey");
  try {
    await request(app)
      .get("/v1/events/anything")
      .expect(401, { error: "invalid_api_key" });
    lookup.mockRejectedValueOnce(new AdmissionBusy());
    await request(app)
      .get("/v1/events/anything")
      .set("Authorization", key)
      .expect(429, { error: "admission_busy" })
      .expect("Retry-After", "1");
    lookup.mockResolvedValueOnce({
      scope: "events:publish",
      organization_id: randomUUID(),
    });
    await request(app)
      .post("/v1/events")
      .set("Authorization", key)
      .type("json")
      .send("{")
      .expect(400, { error: "invalid_request" });
    expect(lines).toEqual([]);
  } finally {
    await pool.end();
  }
});
