import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Client } from "pg";

// Called only by check-release in its new, dedicated PostgreSQL cluster.
export async function checkMonitorProvisioning(env, compose) {
  const role = "eventrelay_queue_monitor";
  const connection = {
    host: env.PGHOST,
    port: Number(env.PGPORT),
    database: env.PGDATABASE,
  };
  const admin = new Client({
    ...connection,
    user: env.PGUSER,
    password: env.PGPASSWORD,
  });
  const rotate = (password) =>
    compose(["run", "--rm", "--no-deps", "provision-monitor"], true, {
      QUEUE_MONITOR_PASSWORD: password,
    });
  const verifier = async () =>
    (
      await admin.query("SELECT rolpassword FROM pg_authid WHERE rolname=$1", [
        role,
      ])
    ).rows[0].rolpassword;
  const candidate = randomBytes(32).toString("hex");
  const rejected = async (message) => {
    const original = await verifier();
    assert.throws(
      () => rotate(candidate),
      (error) => String(error.stderr).includes(message),
    );
    assert.ok(
      (await verifier()) === original,
      "Rejected setup changed the stored password",
    );
  };
  await admin.connect();
  try {
    await admin.query("CREATE ROLE eventrelay_queue_monitor LOGIN");
    await admin.query(
      "GRANT SELECT ON public.queue_due_metric TO eventrelay_queue_monitor",
    );
    await rejected("not registered to this installation");
    await admin.query(
      "REVOKE SELECT ON public.queue_due_metric FROM eventrelay_queue_monitor",
    );
    await admin.query("DROP ROLE eventrelay_queue_monitor");
    rotate(env.QUEUE_MONITOR_PASSWORD);
    // A logical restore can carry a matching numeric role OID from another cluster.
    await admin.query("UPDATE queue_monitor_identity SET cluster_id=0");
    await rejected("not registered to this installation");
    await admin.query(
      "UPDATE queue_monitor_identity SET cluster_id=(SELECT system_identifier FROM pg_control_system())",
    );
    for (const [grant, revoke, reason] of [
      [
        "ALTER ROLE eventrelay_queue_monitor VALID UNTIL '2000-01-01 UTC'",
        "ALTER ROLE eventrelay_queue_monitor VALID UNTIL 'infinity'",
        "Monitor login has expired",
      ],
      [
        "GRANT SELECT ON events TO eventrelay_queue_monitor",
        "REVOKE SELECT ON events FROM eventrelay_queue_monitor",
        "unexpected authority",
      ],
      [
        "GRANT SELECT(data) ON events TO PUBLIC",
        "REVOKE SELECT(data) ON events FROM PUBLIC",
        "not restricted to the queue metric",
      ],
      [
        "GRANT UPDATE ON queue_due_metric TO eventrelay_queue_monitor",
        "REVOKE UPDATE ON queue_due_metric FROM eventrelay_queue_monitor",
        "not restricted to the queue metric",
      ],
    ]) {
      await admin.query(grant);
      await rejected(reason);
      await admin.query(revoke);
    }
    const login = async (password) => {
      const client = new Client({ ...connection, user: role, password });
      try {
        await client.connect();
        await client.query("SELECT age_ms FROM queue_due_metric");
      } finally {
        await client.end();
      }
    };
    await login(env.QUEUE_MONITOR_PASSWORD);
    await assert.rejects(login(candidate), { code: "28P01" });
    rotate(candidate);
    await login(candidate);
    await assert.rejects(login(env.QUEUE_MONITOR_PASSWORD), { code: "28P01" });
    rotate(env.QUEUE_MONITOR_PASSWORD);
    console.log(
      "Reserved-name collision, direct and PUBLIC grants rejected without changing passwords; clean rotation passed.",
    );
  } finally {
    await admin.end();
  }
}
