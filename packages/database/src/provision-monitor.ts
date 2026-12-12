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
      "SELECT set_config('eventrelay.monitor_password',$1,true) IS NOT NULL",
      [password],
    );
    await client.query(`DO $setup$
      DECLARE
        login_id oid := to_regrole('eventrelay_queue_monitor');
        metric oid := 'public.queue_due_metric'::regclass;
        this_db oid := (SELECT oid FROM pg_database WHERE datname=current_database());
        this_cluster bigint := (SELECT system_identifier FROM pg_control_system());
      BEGIN
        IF login_id IS NULL THEN
          CREATE ROLE eventrelay_queue_monitor LOGIN NOINHERIT;
          login_id := 'eventrelay_queue_monitor'::regrole;
          INSERT INTO public.queue_monitor_identity(cluster_id,database_oid,login_oid)
          VALUES (this_cluster,this_db,login_id) ON CONFLICT (singleton) DO UPDATE SET
            cluster_id=excluded.cluster_id, database_oid=excluded.database_oid, login_oid=excluded.login_oid;
          GRANT USAGE ON SCHEMA public TO eventrelay_queue_monitor;
          GRANT SELECT ON public.queue_due_metric TO eventrelay_queue_monitor;
        ELSIF NOT EXISTS (SELECT FROM public.queue_monitor_identity
          WHERE cluster_id=this_cluster AND database_oid=this_db AND login_oid=login_id) THEN
          RAISE EXCEPTION 'Existing monitor login is not registered to this installation';
        END IF;

        IF EXISTS (SELECT FROM pg_roles WHERE oid=login_id AND rolvaliduntil <= clock_timestamp()) THEN
          RAISE EXCEPTION 'Monitor login has expired; ask the database administrator to renew validity';
        END IF;

        -- Direct grants and ownership, including dependencies in other databases.
        IF EXISTS (SELECT FROM pg_roles WHERE oid=login_id AND
          (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR NOT rolcanlogin))
          OR EXISTS (SELECT FROM pg_auth_members WHERE login_id IN (member,roleid))
          OR EXISTS (SELECT FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=login_id
            AND NOT (deptype='a' AND dbid=this_db
              AND objsubid=0 AND ((classid='pg_class'::regclass AND objid=metric)
              OR (classid='pg_namespace'::regclass AND objid='public'::regnamespace))))
        THEN RAISE EXCEPTION 'Monitor login has unexpected authority'; END IF;

        -- Effective permissions also include grants to PUBLIC, down to a single column.
        IF NOT has_table_privilege(login_id,metric,'SELECT')
          OR NOT has_schema_privilege(login_id,'public','USAGE')
          OR has_schema_privilege(login_id,'public','CREATE, USAGE WITH GRANT OPTION')
          OR has_database_privilege(login_id,current_database(),'CREATE')
          OR EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
            AND has_schema_privilege(login_id,oid,'CREATE'))
          OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND
            ((c.relkind IN ('r','p','v','m','f') AND (
              has_table_privilege(login_id,c.oid,'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN, SELECT WITH GRANT OPTION')
              OR has_any_column_privilege(login_id,c.oid,'INSERT, UPDATE, REFERENCES, SELECT WITH GRANT OPTION')
              OR (c.oid<>metric AND (has_table_privilege(login_id,c.oid,'SELECT')
                OR has_any_column_privilege(login_id,c.oid,'SELECT')))))
            OR (c.relkind='S' AND has_sequence_privilege(login_id,c.oid,'USAGE, SELECT, UPDATE'))))
          OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE p.prosecdef AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
            AND has_function_privilege(login_id,p.oid,'EXECUTE'))
        THEN RAISE EXCEPTION 'Monitor login is not restricted to the queue metric'; END IF;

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
