import request from "supertest";
import { expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { createApp } from "../src/app.ts";

it("reports a live API process", async () => {
  const pool = new Pool();
  const app = createApp(
    pool,
    "http://127.0.0.1:3000",
    randomBytes(32).toString("hex"),
  );
  const response = await request(app)
    .get("/health")
    .expect(200)
    .expect("Content-Type", /json/)
    .expect("Cache-Control", "no-store");
  expect(response.body).toEqual({ status: "ok" });
  await pool.end();
});
