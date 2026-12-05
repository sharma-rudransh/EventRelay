import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import request from "supertest";
import { createApp } from "../../src/app.ts";

const weak = "ab".repeat(20);
const strong = randomBytes(32).toString("hex");
const origin = "http://127.0.0.1:3000";
const pool = new Pool();
await pool.end(); // Deterministic adapter failure without a database connection.
for (const [secret, versions] of [
  [weak, ""],
  [strong, ""],
  [strong, `2:${weak},1:${strong}`],
]) {
  process.env.BETTER_AUTH_SECRETS = versions;
  const app = createApp(pool, origin, secret);
  const response = await request(app)
    .post("/api/auth/sign-in/email")
    .set("Origin", origin)
    .send({ email: "fixture@example.test", password: "fixture-password" })
    .expect(500, { error: "internal_error" });
  assert.ok(response.headers["x-request-id"]);
}
