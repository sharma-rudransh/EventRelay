import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { BetterAuthOptions } from "better-auth";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { migrate } from "../src/migrate.ts";
import { createPool } from "../src/pool.ts";

// Exercise shared-peer limits with two requests. Keep the real limiter,
// route overrides and PostgreSQL session store.
vi.mock("better-auth", async (importOriginal) => {
  const auth = await importOriginal<typeof import("better-auth")>();
  return {
    ...auth,
    betterAuth: (options: BetterAuthOptions) =>
      auth.betterAuth({
        ...options,
        rateLimit: { ...options.rateLimit, max: 1 },
      }),
  };
});

const pool = createPool();
const origin = "http://127.0.0.1:3000";
const secret = randomBytes(32).toString("hex");
const existing = {
  name: "Local fixture",
  email: randomUUID() + "@example.test",
  password: randomBytes(24).toString("hex"),
};
const newEmail = randomUUID() + "@example.test";
const laterEmail = randomUUID() + "@example.test";
const revocationEmail = randomUUID() + "@example.test";
const neighborEmail = randomUUID() + "@example.test";
const closed = createApp(pool, origin, secret);
let sessionCookie: string;
beforeAll(async () => {
  await migrate(pool);
  const bootstrap = createApp(pool, origin, secret, { allowSignup: true });
  const signup = await request(bootstrap)
    .post("/api/auth/sign-up/email")
    .send(existing)
    .expect(200);
  sessionCookie = signup
    .get("Set-Cookie")!
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
});

afterAll(async () => {
  try {
    await pool.query('DELETE FROM "user" WHERE email = ANY($1::text[])', [
      [existing.email, newEmail, laterEmail, revocationEmail, neighborEmail],
    ]);
  } finally {
    await pool.end();
  }
});

it("logs a failed session deletion once and lets the same peer retry sign-out", async () => {
  const client = request(closed);
  const protectedRoute = "/v1/organizations";
  await client.get(protectedRoute).set("Cookie", sessionCookie).expect(200);
  await client
    .post("/api/auth/sign-out")
    .set("Origin", origin)
    .send({})
    .expect(200);
  const logout = (api: typeof client) =>
    api
      .post("/api/auth/sign-out")
      .set("Origin", origin)
      .set("Cookie", sessionCookie)
      .send({})
      .expect(200);
  const readOnly = new Pool({ options: "-c default_transaction_read_only=on" });
  const logger = { error: vi.fn(), warn: vi.fn() };
  try {
    const failing = request(createApp(readOnly, origin, secret, { logger }));
    const response = await logout(failing);
    expect(response.body.success).toBe(true);
    expect(
      response
        .get("Set-Cookie")
        ?.some((v) => v.includes("session_token=;") && v.includes("Max-Age=0")),
    ).toBe(true);
    await client.get(protectedRoute).set("Cookie", sessionCookie).expect(200);
    expect(logger.error.mock.calls).toEqual([
      [{ event: "session_deletion_failed" }],
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  } finally {
    await readOnly.end();
  }
  await logout(client);
  await client.get(protectedRoute).set("Cookie", sessionCookie).expect(401);
});

it("keeps registration closed without creating a user or session", async () => {
  const response = await request(closed)
    .post("/api/auth/sign-up/email")
    .send({ ...existing, email: newEmail })
    .expect(400);
  expect(response.body.code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
  expect(response.headers["set-cookie"]).toBeUndefined();
  expect(
    (await pool.query('SELECT id FROM "user" WHERE email=$1', [newEmail]))
      .rowCount,
  ).toBe(0);
});

it("lets users sharing a peer revoke only their own sessions without a shared quota", async () => {
  const app = createApp(pool, origin, secret, { allowSignup: true });
  const credentials = { ...existing, email: revocationEmail };
  const laptop = request.agent(app);
  const neighbor = request.agent(app);
  const register = "/api/auth/sign-up/email";
  await laptop.post(register).send(credentials).expect(200);
  await neighbor
    .post(register)
    .send({ ...existing, email: neighborEmail })
    .expect(200);

  // Create two other sessions without consuming the IPv4 sign-in test's budget.
  const server = app.listen(0, "::1");
  try {
    await once(server, "listening");
    const url = `http://[::1]:${(server.address() as AddressInfo).port}`;
    const phone = request.agent(url);
    const tablet = request.agent(url);
    const login = "/api/auth/sign-in/email";
    const {
      body: { token },
    } = await phone.post(login).send(credentials).expect(200);
    expect(typeof token).toBe("string");
    await tablet.post(login).send(credentials).expect(200);

    const protectedRoute = "/v1/organizations";
    const single = "/api/auth/revoke-session";
    const others = "/api/auth/revoke-other-sessions";
    const all = "/api/auth/revoke-sessions";
    // Each route gets a prior request from the same peer. The fixture's
    // fallback budget is one, so a missing exemption would return 429 next.
    await neighbor
      .post(single)
      .set("Origin", origin)
      .send({ token })
      .expect(200);
    await phone.get(protectedRoute).expect(200);
    await laptop.post(single).set("Origin", origin).send({ token }).expect(200);
    await phone.get(protectedRoute).expect(401);
    await tablet.get(protectedRoute).expect(200);

    await request(app).post(others).send({}).expect(401);
    await laptop.post(others).set("Origin", origin).send({}).expect(200);
    await tablet.get(protectedRoute).expect(401);
    await laptop.get(protectedRoute).expect(200);

    await request(app).post(all).send({}).expect(401);
    await laptop.post(all).set("Origin", origin).send({}).expect(200);
    await laptop.get(protectedRoute).expect(401);
    await neighbor.get(protectedRoute).expect(200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("throttles one peer while another can still sign in to the existing account", async () => {
  // Same API and account, two distinct TCP peers. Both present the same
  // forwarding headers as they might behind a misconfigured client.
  const v6 = closed.listen(0, "::1");
  try {
    await once(v6, "listening");
    const second = request.agent(
      `http://[::1]:${(v6.address() as AddressInfo).port}`,
    );
    const headers = {
      "x-forwarded-for": "192.0.2.1",
      "x-eventrelay-socket-ip": "192.0.2.1",
    };
    const path = "/api/auth/sign-in/email";
    const first = request(closed);
    const attempts = await Promise.all(
      Array.from({ length: 6 }, () =>
        first
          .post(path)
          .set(headers)
          .send({ email: existing.email, password: "not-the-password" }),
      ),
    );
    expect(attempts.map((r) => r.status).sort()).toEqual([
      401, 401, 401, 401, 401, 429,
    ]);
    const limited = await first
      .post(path)
      .set(headers)
      .send(existing)
      .expect(429);
    expect(Number(limited.headers["x-retry-after"])).toBeGreaterThan(0);
    await second.post(path).set(headers).send(existing).expect(200);
    const session = await second.get("/api/auth/get-session").expect(200);
    expect(session.body.user.email).toBe(existing.email);
  } finally {
    await new Promise<void>((resolve) => v6.close(() => resolve()));
  }
});

it("limits open signup and admits a new account after the cooldown", async () => {
  const open = createApp(pool, origin, secret, { allowSignup: true });
  const server = open.listen(0, "::1");
  try {
    await once(server, "listening");
    const client = request(
      `http://[::1]:${(server.address() as AddressInfo).port}`,
    );
    const path = "/api/auth/sign-up/email";
    const account = { ...existing, email: laterEmail };
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      for (let i = 0; i < 5; i++) {
        await client.post(path).send({}).expect(400);
      }
      await client
        .post(path)
        .send(account)
        .expect("X-Retry-After", "300")
        .expect(429);
      clock.mockReturnValue(start + 299_000);
      await client
        .post(path)
        .send(account)
        .expect("X-Retry-After", "1")
        .expect(429);
      expect(
        (await pool.query('SELECT id FROM "user" WHERE email=$1', [laterEmail]))
          .rowCount,
      ).toBe(0);
      clock.mockReturnValue(start + 300_000);
      await client.post(path).send(account).expect(200);
    } finally {
      clock.mockRestore();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
