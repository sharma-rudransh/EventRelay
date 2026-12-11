import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { migrate } from "../../packages/database/src/migrate.ts";
import { provisionApi } from "../../packages/database/src/provision-api.ts";
import { withCluster } from "../restore/postgres.ts";
import { installBefore } from "./previous-schema.ts";

it("preserves sessions, tenant authorization and publish keys when upgrading from 022", async () => {
  await withCluster(async (db) => {
    await installBefore(db, "023");
    const secret = () => randomBytes(32).toString("hex");
    const origin = "http://127.0.0.1:3000";
    const authKey = secret();
    const previous = createApp(db, origin, authKey, { allowSignup: true });
    const signup = async (name: string) => {
      const { headers } = await request(previous)
        .post("/api/auth/sign-up/email")
        .set("Origin", origin)
        .send({ name, email: `${name}@example.test`, password: secret() })
        .expect(200);
      const cookies = headers["set-cookie"];
      if (!Array.isArray(cookies)) throw new Error("Missing signup cookies");
      return cookies.map((c) => c.split(";")[0]).join("; ");
    };
    const owner = await signup("owner");
    const outsider = await signup("outsider");
    const mutation = { Cookie: owner, "X-EventRelay-Request": "1" };
    const org = (
      await request(previous)
        .post("/v1/organizations")
        .set(mutation)
        .send({ name: "Before upgrade" })
        .expect(201)
    ).body.id;
    const base = `/v1/organizations/${org}`;
    const { body: key } = await request(previous)
      .post(base + "/keys")
      .set(mutation)
      .send({ name: "publisher", scope: "events:publish" })
      .expect(201);
    const publish = (app: ReturnType<typeof createApp>, id: string) =>
      request(app)
        .post("/v1/events")
        .set("Authorization", `Bearer ${key.token}`)
        .set("Idempotency-Key", id)
        .send({ type: "upgrade.check", data: {} });
    const initial = await publish(previous, "first").expect(202);
    expect(await migrate(db)).toContain("023_api_login.sql");

    const password = secret();
    const api = new Pool({ ...db.options, user: "eventrelay_api", password });
    try {
      vi.stubEnv("API_DB_PASSWORD", password);
      await db.query("CREATE ROLE eventrelay_api NOLOGIN");
      await expect(provisionApi(db)).rejects.toThrow("not registered");
      await db.query(
        "ALTER ROLE eventrelay_api RENAME TO unrelated_api_fixture",
      );
      await provisionApi(db);
      const rotated = secret();
      vi.stubEnv("API_DB_PASSWORD", rotated);
      await db.query("GRANT INSERT ON delivery_attempts TO PUBLIC");
      await expect(provisionApi(db)).rejects.toThrow("unexpected authority");
      await db.query("REVOKE INSERT ON delivery_attempts FROM PUBLIC");
      const app = createApp(api, origin, authKey);
      await request(app)
        .get(base + "/dashboard")
        .set("Cookie", owner)
        .expect(200);
      await request(app)
        .get(base + "/dashboard")
        .set("Cookie", outsider)
        .expect(404);
      await request(app)
        .post(base + "/endpoints")
        .set({ ...mutation, Cookie: outsider })
        .send({ type: "blocked" })
        .expect(404);
      expect((await publish(app, "first").expect(200)).body.id).toBe(
        initial.body.id,
      );
      await publish(app, "second").expect(202);
      await provisionApi(db);
      const next = new Pool({
        ...db.options,
        user: "eventrelay_api",
        password: rotated,
      });
      const stale = new Pool({
        ...db.options,
        user: "eventrelay_api",
        password,
      });
      try {
        expect(
          (await next.query("SELECT current_user")).rows[0].current_user,
        ).toBe("eventrelay_api");
        await expect(stale.query("SELECT 1")).rejects.toMatchObject({
          code: "28P01",
        });
      } finally {
        await next.end();
        await stale.end();
      }
    } finally {
      vi.unstubAllEnvs();
      await api.end();
    }
  });
}, 120000);
