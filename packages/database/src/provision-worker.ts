import type { Pool } from "pg";
import { transaction } from "./admission.ts";

// Static identifiers only. Use the same allowlist to grant on first install
// and to check effective column privileges (including PUBLIC) on rotation.
const grants = {
  events: { SELECT: "id,type,data,lab_scenario" },
  endpoints: { SELECT: "id,organization_id,retired_at", UPDATE: "worker_lock" },
  destination_revisions: {
    SELECT: "organization_id,endpoint_id,revision,verified_challenge,url",
  },
  endpoint_signing_keys: {
    SELECT: "organization_id,endpoint_id,revision,master_id,sealed",
    UPDATE: "worker_lock",
  },
  deliveries: {
    SELECT:
      "id,organization_id,event_id,endpoint_id,destination_revision,state,available_at,attempt_count,cycle_start,retry_until,stop_after_attempt",
    UPDATE: "state,available_at,attempt_count",
  },
  delivery_attempts: {
    SELECT: "delivery_id,number,outcome,signing_revision",
    INSERT: "delivery_id,number,started_at,finished_at,outcome",
    UPDATE: "finished_at,outcome,http_status,signing_revision",
  },
};

export async function provisionWorker(db: Pool) {
  const password = process.env.WORKER_DB_PASSWORD;
  if (
    !password ||
    !/^[a-f0-9]{64}$/i.test(password) ||
    password === process.env.PGPASSWORD
  )
    throw new Error(
      "Set WORKER_DB_PASSWORD to a separate random 64-character hex secret",
    );
  await transaction(db, async (tx) => {
    await tx.query("SET LOCAL search_path = pg_catalog");
    await tx.query("SELECT pg_advisory_xact_lock(542301909)");
    const identity =
      await tx.query(`SELECT to_regrole('eventrelay_worker')::oid AS role,
      EXISTS (SELECT FROM public.worker_login_identity WHERE
        login_oid=to_regrole('eventrelay_worker')::oid AND cluster_id=(SELECT system_identifier FROM pg_control_system())
        AND database_oid=(SELECT oid FROM pg_database WHERE datname=current_database())) AS registered`);
    if (identity.rows[0].role === null) {
      await tx.query("CREATE ROLE eventrelay_worker LOGIN NOINHERIT");
      await tx.query(`INSERT INTO public.worker_login_identity(cluster_id,database_oid,login_oid)
        SELECT system_identifier, (SELECT oid FROM pg_database WHERE datname=current_database()),
          'eventrelay_worker'::regrole FROM pg_control_system()
        ON CONFLICT (singleton) DO UPDATE SET cluster_id=excluded.cluster_id,
          database_oid=excluded.database_oid,login_oid=excluded.login_oid`);
      await tx.query("GRANT USAGE ON SCHEMA public TO eventrelay_worker");
      for (const [table, permissions] of Object.entries(grants)) {
        const list = Object.entries(permissions).map(
          ([privilege, columns]) => `${privilege} (${columns})`,
        );
        await tx.query(
          `GRANT ${list.join(", ")} ON public.${table} TO eventrelay_worker`,
        );
      }
    } else if (!identity.rows[0].registered) {
      throw new Error(
        "Existing worker login is not registered to this installation",
      );
    }

    const unexpected = await tx.query(
      `WITH worker AS (SELECT 'eventrelay_worker'::regrole::oid AS id),
      relations AS (SELECT c.oid,c.relkind,n.nspname,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema')
      SELECT 1 FROM worker w WHERE
        EXISTS (SELECT FROM pg_roles WHERE oid=w.id AND
          (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR NOT rolcanlogin))
        OR EXISTS (SELECT FROM pg_auth_members WHERE w.id IN (roleid,member))
        OR EXISTS (SELECT FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=w.id
          AND NOT (deptype='a' AND dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
            AND ((classid='pg_namespace'::regclass AND objid='public'::regnamespace)
              OR (classid='pg_class'::regclass AND objid IN
                (SELECT oid FROM relations WHERE nspname='public' AND $1::jsonb ? relname)))))
        OR NOT has_schema_privilege(w.id,'public','USAGE')
        OR has_database_privilege(w.id,current_database(),'CREATE')
        OR EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
          AND has_schema_privilege(w.id,oid,'CREATE, USAGE WITH GRANT OPTION'))
        OR EXISTS (SELECT FROM relations r WHERE CASE WHEN r.relkind='S'
          THEN has_sequence_privilege(w.id,r.oid,'USAGE, SELECT, UPDATE') ELSE false END)
        OR EXISTS (SELECT FROM relations r WHERE r.relkind IN ('r','p','v','m','f') AND
          has_table_privilege(w.id,r.oid,'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN'))
        OR EXISTS (SELECT FROM relations r JOIN pg_attribute a ON a.attrelid=r.oid
          CROSS JOIN unnest(ARRAY['SELECT','UPDATE','INSERT','REFERENCES']) p(priv)
          WHERE r.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped AND
            (has_column_privilege(w.id,r.oid,a.attnum,p.priv || ' WITH GRANT OPTION') OR
             has_column_privilege(w.id,r.oid,a.attnum,p.priv) <>
               (r.nspname='public' AND a.attname=ANY(string_to_array(coalesce($1::jsonb->r.relname->>p.priv,''),',')))))
        OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE p.prosecdef AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
          AND has_function_privilege(w.id,p.oid,'EXECUTE'))`,
      [JSON.stringify(grants)],
    );
    if (unexpected.rowCount)
      throw new Error(
        "Worker login has unexpected authority or missing grants",
      );
    await tx.query(
      "SELECT set_config('eventrelay.worker_password',$1,true) IS NOT NULL",
      [password],
    );
    await tx.query(`DO $$ BEGIN EXECUTE format('ALTER ROLE eventrelay_worker PASSWORD %L',
      current_setting('eventrelay.worker_password')); END $$`);
  });
}
