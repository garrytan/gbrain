/**
 * Read-only Postgres database and cluster identity probe for verifying that two
 * connections (e.g. restored target and auxiliary pre-restore source in
 * `gbrain beliefs replay-purges --from-url-env`) do not point to the same
 * live Postgres database.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

export interface PgDatabaseIdentity {
  db: string;
  db_oid: string;
  schema_name: string | null;
  srv_addr: string | null;
  srv_port: number | null;
  started_at: string;
  in_recovery: boolean;
  sys_id: string | null;
}

const PG_CONTROL_SYSTEM_RESTRICTED_CODES = new Set(['42501', '42883', '0A000']);

const pgErrorCode = (err: unknown): string | null => {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
};

export async function readPgDatabaseIdentity(eng: Pick<BrainEngine, 'executeRaw'>): Promise<PgDatabaseIdentity | null> {
  const rows = await eng.executeRaw<{
    db: string;
    db_oid: string;
    schema_name: string | null;
    srv_addr: string | null;
    srv_port: number | null;
    started_at: string;
    in_recovery: boolean;
    can_read_sys_id: boolean;
  }>(
    `SELECT
       pg_catalog.current_database()::text AS db,
       (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()) AS db_oid,
       COALESCE(
         (SELECT n.nspname::text
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE c.oid = COALESCE(
            pg_catalog.to_regclass('fact_purges'),
            pg_catalog.to_regclass('take_purges'),
            pg_catalog.to_regclass('page_purges'),
            pg_catalog.to_regclass('pages')
          )),
         pg_catalog.current_schema()::text
       ) AS schema_name,
       pg_catalog.host(pg_catalog.inet_server_addr()) AS srv_addr,
       pg_catalog.inet_server_port()::int AS srv_port,
       extract(epoch FROM pg_catalog.pg_postmaster_start_time())::text AS started_at,
       pg_catalog.pg_is_in_recovery() AS in_recovery,
       CASE WHEN pg_catalog.to_regprocedure('pg_catalog.pg_control_system()') IS NULL THEN false
            ELSE pg_catalog.has_function_privilege(pg_catalog.to_regprocedure('pg_catalog.pg_control_system()'), 'EXECUTE')
       END AS can_read_sys_id`,
  );
  const row = rows[0];
  if (!row?.db || !row.db_oid || !row.started_at) return null;
  let sysId: string | null = null;
  if (row.can_read_sys_id !== false) {
    try {
      const sysRows = await eng.executeRaw<{ sys_id: string | null }>('SELECT system_identifier::text AS sys_id FROM pg_catalog.pg_control_system()');
      sysId = sysRows[0]?.sys_id ?? null;
    } catch (err) { // silent-read-ok: managed Postgres roles (Supabase/RDS) may restrict pg_control_system() with 42501/42883/0A000; all other errors rethrow
      rethrowCapabilityRefusal(err);
      const code = pgErrorCode(err);
      if (!code || !PG_CONTROL_SYSTEM_RESTRICTED_CODES.has(code)) throw err;
      sysId = null;
    }
  }
  return {
    db: row.db,
    db_oid: row.db_oid,
    schema_name: row.schema_name ?? null,
    srv_addr: row.srv_addr ?? null,
    srv_port: row.srv_port ?? null,
    started_at: row.started_at,
    in_recovery: row.in_recovery === true,
    sys_id: sysId,
  };
}
