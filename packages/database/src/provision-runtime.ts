import type { Pool, PoolClient } from "pg";
import { transaction } from "./admission.ts";

type Service = "api" | "worker" | "retention";

// Migrations and login maintenance must agree on the installation that owns
// this cluster-wide name. Only a normal first install may create a missing role.
export async function lockRuntimeLogin(tx: PoolClient, service: Service) {
  await tx.query("SET LOCAL search_path = pg_catalog");
  await tx.query("SELECT pg_advisory_xact_lock(542301909)");
  const role = `eventrelay_${service}`;
  const {
    rows: [identity],
  } = await tx.query<{
    role: number | null;
    registered: boolean;
  }>(`SELECT to_regrole('${role}')::oid AS role,
    EXISTS (SELECT FROM public.${service}_login_identity WHERE
      login_oid=to_regrole('${role}')::oid AND cluster_id=(SELECT system_identifier FROM pg_control_system())
      AND database_oid=(SELECT oid FROM pg_database WHERE datname=current_database())) AS registered`);
  if (identity.role !== null && !identity.registered)
    throw new Error(
      `Existing ${service} login is not registered to this installation`,
    );
  return identity.role;
}

export async function loginRetired(tx: PoolClient, oid: number | null) {
  const result = await tx.query(
    `SELECT FROM pg_authid WHERE oid=$1 AND NOT rolcanlogin AND rolpassword IS NULL
     AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE usesysid=$1)`,
    [oid],
  );
  return result.rowCount === 1;
}

// Only internal callers supply SQL identifiers. "*" means a whole
// relation grant; otherwise the value lists the permitted column names.
export async function provisionRuntime(
  db: Pool,
  service: Service,
  grants: Record<string, Record<string, string>>,
  operation: "provision" | "reactivate" = "provision",
) {
  const variable = `${service.toUpperCase()}_DB_PASSWORD`;
  const password = process.env[variable];
  if (
    !password ||
    !/^[a-f0-9]{64}$/i.test(password) ||
    password === process.env.PGPASSWORD
  )
    throw new Error(
      `Set ${variable} to a separate random 64-character hex secret`,
    );
  const role = `eventrelay_${service}`;
  await transaction(db, async (tx) => {
    const oid = await lockRuntimeLogin(tx, service);
    if (operation === "reactivate") {
      if (!(await loginRetired(tx, oid)))
        throw new Error(
          `Expected a retired ${service} login with no open sessions`,
        );
      // LOGIN, the authority checks and the new password commit together.
      await tx.query(`ALTER ROLE ${role} LOGIN`);
    } else if (oid === null) {
      await tx.query(`CREATE ROLE ${role} LOGIN NOINHERIT`);
      await tx.query(`INSERT INTO public.${service}_login_identity(cluster_id,database_oid,login_oid)
        SELECT system_identifier, (SELECT oid FROM pg_database WHERE datname=current_database()),
          '${role}'::regrole FROM pg_control_system()
        ON CONFLICT (singleton) DO UPDATE SET cluster_id=excluded.cluster_id,
          database_oid=excluded.database_oid,login_oid=excluded.login_oid`);
      await tx.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      for (const [table, permissions] of Object.entries(grants)) {
        const list = Object.entries(permissions).map(([privilege, columns]) =>
          columns === "*" ? privilege : `${privilege} (${columns})`,
        );
        await tx.query(
          `GRANT ${list.join(", ")} ON public."${table}" TO ${role}`,
        );
      }
    }

    const unexpected = await tx.query(
      `WITH login AS (SELECT '${role}'::regrole::oid AS id),
      relations AS (SELECT c.oid,c.relkind,n.nspname,c.relname,
        CASE WHEN n.nspname='public' THEN $1::jsonb->c.relname END AS permissions
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema')
      SELECT 1 FROM login w WHERE
        EXISTS (SELECT FROM pg_roles WHERE oid=w.id AND
          (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR NOT rolcanlogin
           OR rolvaliduntil <= clock_timestamp()))
        OR EXISTS (SELECT FROM jsonb_each($1::jsonb) g(rel,perms)
          LEFT JOIN relations r ON r.nspname='public' AND r.relname=g.rel
          WHERE r.oid IS NULL OR r.relkind NOT IN ('r','p','v','m','f')
            OR EXISTS (SELECT FROM jsonb_each_text(g.perms) p(priv,cols)
              CROSS JOIN unnest(string_to_array(p.cols,',')) col(name)
              WHERE col.name <> '*' AND NOT EXISTS (SELECT FROM pg_attribute a
                WHERE a.attrelid=r.oid AND a.attname=col.name AND a.attnum>0 AND NOT a.attisdropped)))
        OR EXISTS (SELECT FROM pg_auth_members WHERE w.id IN (roleid,member))
        OR EXISTS (SELECT FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=w.id
          AND NOT (deptype='a' AND dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
            AND ((classid='pg_namespace'::regclass AND objid='public'::regnamespace)
              OR (classid='pg_class'::regclass AND objid IN
                (SELECT oid FROM relations WHERE permissions IS NOT NULL)))))
        OR NOT has_schema_privilege(w.id,'public','USAGE')
        OR has_database_privilege(w.id,current_database(),'CREATE')
        OR EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
          AND has_schema_privilege(w.id,oid,'CREATE, USAGE WITH GRANT OPTION'))
        OR EXISTS (SELECT FROM relations r WHERE CASE WHEN r.relkind='S'
          THEN has_sequence_privilege(w.id,r.oid,'USAGE, SELECT, UPDATE') ELSE false END)
        OR EXISTS (SELECT FROM relations r
          CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p(priv)
          WHERE r.relkind IN ('r','p','v','m','f') AND
            (has_table_privilege(w.id,r.oid,p.priv || ' WITH GRANT OPTION') OR
             has_table_privilege(w.id,r.oid,p.priv) <> (coalesce(r.permissions->>p.priv,'')='*')))
        OR EXISTS (SELECT FROM relations r JOIN pg_attribute a ON a.attrelid=r.oid
          CROSS JOIN unnest(ARRAY['SELECT','UPDATE','INSERT','REFERENCES']) p(priv)
          WHERE r.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped AND
            (has_column_privilege(w.id,r.oid,a.attnum,p.priv || ' WITH GRANT OPTION') OR
             has_column_privilege(w.id,r.oid,a.attnum,p.priv) <>
               (coalesce(r.permissions->>p.priv,'')='*' OR
                a.attname=ANY(string_to_array(coalesce(r.permissions->>p.priv,''),',')))))
        OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE p.prosecdef AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
          AND has_function_privilege(w.id,p.oid,'EXECUTE'))`,
      [JSON.stringify(grants)],
    );
    if (unexpected.rowCount)
      throw new Error(
        `${service} login has unexpected authority or missing grants`,
      );
    await tx.query(
      "SELECT set_config('eventrelay.runtime_password',$1,true) IS NOT NULL",
      [password],
    );
    await tx.query(`DO $$ BEGIN EXECUTE format('ALTER ROLE ${role} PASSWORD %L',
      current_setting('eventrelay.runtime_password')); END $$`);
  });
}
