import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";

const pool = createPool();
const readOnly = new Pool({ options: "-c default_transaction_read_only=on" });
const origin = "http://127.0.0.1:3000";
const secret = randomBytes(32).toString("hex");
const logger = { error: vi.fn(), warn: vi.fn() };
const app = createApp(pool, origin, secret, { allowSignup: true });
const failing = createApp(readOnly, origin, secret, {
  allowSignup: true,
  logger,
});
const fixture = {
  email: randomUUID() + "@example.test",
  name: "Fixture",
  password: randomBytes(32).toString("hex"),
};
let userId: string;
let cookie: string;
beforeAll(async () => {
  await migrate(pool);
  const signup = await request(app)
    .post("/api/auth/sign-up/email")
    .send(fixture)
    .expect(200);
  userId = signup.body.user.id;
  cookie = signup
    .get("Set-Cookie")!
    .map((v) => v.split(";")[0])
    .join("; ");
});
afterAll(async () => {
  try {
    await pool.query('DELETE FROM "user" WHERE id=$1', [userId]);
  } finally {
    await Promise.all([pool.end(), readOnly.end()]);
  }
});

it("distinguishes a failed signup write from an ordinary duplicate signup", async () => {
  logger.error.mockClear();
  const signup = (email: string) =>
    request(failing)
      .post("/api/auth/sign-up/email")
      .send({ ...fixture, email })
      .expect(422);
  expect((await signup(fixture.email)).body.code).toBe(
    "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
  );
  expect(logger.error).not.toHaveBeenCalled();
  expect((await signup(randomUUID() + "@example.test")).body.code).toBe(
    "FAILED_TO_CREATE_USER",
  );
  expect(logger.error.mock.calls).toEqual([
    [{ event: "account_creation_failed" }],
  ]);
});

it("preserves cookie expiry on an expired-session cleanup 500", async () => {
  logger.error.mockClear();
  await pool.query(
    `UPDATE session SET "expiresAt"=now()-interval '1 minute' WHERE "userId"=$1`,
    [userId],
  );
  const session = (api: typeof app) =>
    request(api).get("/api/auth/get-session").set("Cookie", cookie);
  const failed = await session(failing)
    .expect(500, { error: "internal_error" })
    .expect("Cache-Control", "no-store");
  expect(failed.headers["x-request-id"]).toBeTruthy();
  expect(logger.error.mock.calls).toEqual([
    [
      {
        event: "api_request_error",
        requestId: failed.headers["x-request-id"],
        route: "/api/auth/*splat",
        method: "GET",
        code: "internal_error",
      },
    ],
  ]);
  const recovered = await session(app).expect(200);
  expect(recovered.body).toBeNull();
  const clears = recovered.get("Set-Cookie")!;
  expect(
    clears.some(
      (value) =>
        value.includes("session_token=;") && value.includes("Max-Age=0"),
    ),
  ).toBe(true);
  expect(failed.get("Set-Cookie")).toEqual(clears);
});
