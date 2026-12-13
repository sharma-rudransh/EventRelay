import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import request from "supertest";
import { expect, it } from "vitest";
import { createApp } from "../../../apps/api/src/app.ts";
import { migrate } from "../src/migrate.ts";
import { saveEvent } from "../src/records.ts";

// A data-size regression check, not a load test. Only the two callers need
// passwords and sessions. The remaining rows represent inactive teammates.
it("isolates dashboard and payload reads across 200 teams with 10,000 user records", async () => {
  const schema = "dashboard_" + randomUUID().replaceAll("-", "");
  const admin = new Pool();
  const db = new Pool({ options: "-c search_path=" + schema });
  try {
    await admin.query("CREATE SCHEMA " + schema);
    await migrate(db);
    const origin = "http://127.0.0.1:3000";
    const app = createApp(db, origin, randomBytes(32).toString("hex"), {
      allowSignup: true,
    });
    async function register() {
      const agent = request.agent(app);
      const { body } = await agent
        .post("/api/auth/sign-up/email")
        .set("Origin", origin)
        .send({
          email: randomUUID() + "@example.test",
          name: "Reader",
          password: randomUUID(),
        })
        .expect(200);
      return { agent, user: body.user.id as string };
    }
    const first = await register();
    const last = await register();
    await db.query(
      `INSERT INTO "user"(id,name,email,"emailVerified")
       SELECT 'user-'||n,'Teammate','fixture-'||n||'@example.test',false
       FROM generate_series(2,9999) n`,
    );
    const seeded = await db.query(
      `WITH teams AS (
         INSERT INTO organizations(name)
         SELECT 'Team '||n FROM generate_series(1,200) n RETURNING id,name
       )
       INSERT INTO memberships(organization_id,user_id,role)
       SELECT t.id, CASE n WHEN 1 THEN $1 WHEN 10000 THEN $2 ELSE 'user-'||n END,
              CASE WHEN (n-1)%50=0 THEN 'owner' ELSE 'member' END
       FROM generate_series(1,10000) n
       JOIN teams t ON t.name='Team '||((n-1)/50+1)`,
      [first.user, last.user],
    );
    expect(seeded.rowCount).toBe(10000);
    const root = "/v1/organizations";
    async function team(reader: typeof first, name: string, role: string) {
      const { body } = await reader.agent.get(root).expect(200);
      expect(body).toEqual([{ id: expect.any(String), name, role }]);
      const id = body[0].id;
      const event = await saveEvent(db, id, "receipt", { team: name });
      return { ...reader, path: `${root}/${id}`, event, name };
    }
    const a = await team(first, "Team 1", "owner");
    const b = await team(last, "Team 200", "member");
    for (const [reader, other] of [
      [a, b],
      [b, a],
    ]) {
      const { agent, path, user, event, name } = reader;
      const snapshot = await agent.get(`${path}/dashboard`).expect(200);
      expect(snapshot.body.detail.id).toBe(event);
      expect(snapshot.body.detail).not.toHaveProperty("data");
      await agent.get(`${other.path}/dashboard`).expect(404);
      const read = (orgPath: string, id: string) =>
        agent
          .get(`${orgPath}/events/${id}/payload`)
          .set("X-EventRelay-Expected-User", user);
      await read(path, event).expect(200, { id: event, data: { team: name } });
      await read(path, other.event).expect(404);
      await read(other.path, other.event).expect(404);
    }
  } finally {
    await db.end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  }
}, 30000);
