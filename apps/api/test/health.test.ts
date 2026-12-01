import request from "supertest";
import { expect, it } from "vitest";
import { app } from "../src/app.ts";

it("reports a live API process", async () => {
  const response = await request(app)
    .get("/health")
    .expect(200)
    .expect("Content-Type", /json/)
    .expect("Cache-Control", "no-store");
  expect(response.body).toEqual({ status: "ok" });
});
