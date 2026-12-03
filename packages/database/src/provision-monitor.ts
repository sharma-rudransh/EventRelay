import type { Pool } from "pg";

// Only the Compose migrator runs this on the installation database. Creating a
// cluster login in a schema migration would affect native tests and other schemas.
export async function provisionMonitor(db: Pool) {
  const password = process.env.QUEUE_MONITOR_PASSWORD;
  if (
    !password ||
    password === process.env.PGPASSWORD ||
    !/^[a-f0-9]{64}$/i.test(password)
  )
    throw Error(
      "Set QUEUE_MONITOR_PASSWORD to a separate random 64-character hex secret",
    );

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(542301909)");
    // Keep the secret out of the SQL text sent by the client.
    await client.query(
      "SELECT set_config('eventrelay.monitor_password',$1,true)",
      [password],
    );
    await client.query(`DO $setup$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='eventrelay_queue_monitor') THEN
          -- Never take over a pre-existing login or rotate an elevated login.
          IF NOT EXISTS (SELECT 1 FROM information_schema.role_table_grants
            WHERE grantee='eventrelay_queue_monitor' AND table_schema='public'
            AND table_name='queue_due_metric' AND privilege_type='SELECT')
            OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname='eventrelay_queue_monitor'
              AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR NOT rolcanlogin))
            OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member='eventrelay_queue_monitor'::regrole)
          THEN RAISE EXCEPTION 'Reserved queue monitor role is already in use'; END IF;
        ELSE
          CREATE ROLE eventrelay_queue_monitor LOGIN NOINHERIT;
          GRANT USAGE ON SCHEMA public TO eventrelay_queue_monitor;
          GRANT SELECT ON public.queue_due_metric TO eventrelay_queue_monitor;
        END IF;
        EXECUTE format('ALTER ROLE eventrelay_queue_monitor PASSWORD %L',current_setting('eventrelay.monitor_password'));
      END $setup$`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
