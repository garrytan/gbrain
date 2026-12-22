/**
 * #13130: Verify that a Postgres direct pool reaches the exact same database as the main
 * read pool using a transaction-scoped advisory lock nonce (works through transaction-mode
 * poolers and on empty databases with zero tables).
 */
import { randomInt } from 'node:crypto';
import type postgres from '#postgres';
import { opError, type OperationError } from '../ops/contract.ts';

type Sql = ReturnType<typeof postgres>;

export function directDatabaseMismatchError(
  mainTarget: string,
  directTarget: string,
  detail?: string,
): OperationError {
  const extra = detail ? ` (${detail})` : '';
  return opError(
    'direct_database_mismatch',
    `GBRAIN_DIRECT_DATABASE_URL (${directTarget}) connects to a different database than database_url (${mainTarget})${extra}. ` +
      `Stopping before DDL or persistence writes split across two databases. ` +
      `Update or remove GBRAIN_DIRECT_DATABASE_URL in your shell environment, ~/.gbrain/env, and ~/.gbrain/.env, ` +
      `restart gbrain serve and autopilot; then verify with gbrain engine status --probe.`,
    'Update or unset GBRAIN_DIRECT_DATABASE_URL in your shell, ~/.gbrain/env, and ~/.gbrain/.env so both routes reach the same database; restart gbrain serve and autopilot; then run gbrain engine status --probe.',
    {
      detail: `${directTarget} != ${mainTarget}`,
      docs: 'docs/guides/move-to-postgres.md#moving-between-postgres-servers',
      fix: {
        ask_user: true,
        actor: 'user',
        consent: [],
        requires_exclusive: false,
        why: 'GBRAIN_DIRECT_DATABASE_URL still points at another database; leaving it set splits persistence consumer claims and schema DDL away from database_url.',
        user_message:
          `GBRAIN_DIRECT_DATABASE_URL (${directTarget}) points to a different database than database_url (${mainTarget}). ` +
          `Update or remove GBRAIN_DIRECT_DATABASE_URL in your shell environment, ~/.gbrain/env, and ~/.gbrain/.env, ` +
          `then restart gbrain serve and autopilot; verify with gbrain engine status --probe.`,
        verify: { argv: ['gbrain', 'doctor', '--only', 'connection', '--json'] },
      },
    },
  );
}

function isPrivilegeDenied(err: unknown): boolean {
  const e = err as { code?: unknown; severity?: unknown; severity_local?: unknown } | null;
  return (e?.code === '42501' || e?.code === '42883') && (e.severity ?? e.severity_local) === 'ERROR';
}

// engine-sql-ok: postgres-only dual-pool route proof (pg_advisory_xact_lock + pg_locks)
export async function verifyPoolsReachSameDatabase(
  readPool: Sql,
  directPool: Sql,
  labels: { mainTarget: string; directTarget: string },
): Promise<void> {
  const k1 = randomInt(1, 2 ** 31 - 1);
  const k2 = randomInt(1, 2 ** 31 - 1);
  try {
    const result = await directPool.begin('read only', async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${k1}::int4, ${k2}::int4)`; // engine-sql-ok: postgres-only dual-pool route proof
      const [held] = await tx`SELECT pg_backend_pid() AS pid, current_database()::text AS db`; // engine-sql-ok: postgres-only dual-pool route proof
      if (!held?.pid) return { seen: false, mainDb: null as string | null, directDb: (held?.db as string | null) ?? null };
      const [row] = await readPool`SELECT EXISTS (
        SELECT 1 FROM pg_locks l
        WHERE l.locktype = 'advisory'
          AND l.granted
          AND l.pid = ${Number(held.pid)}::int
          AND l.classid = ${k1}::oid
          AND l.objid = ${k2}::oid
          AND l.objsubid = 2
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      ) AS seen, current_database()::text AS db`; // engine-sql-ok: postgres-only dual-pool route proof
      return {
        seen: row?.seen === true,
        mainDb: (row?.db as string | null) ?? null,
        directDb: (held.db as string | null) ?? null,
      };
    });
    if (!result.seen) {
      const dbDetail =
        result.mainDb && result.directDb
          ? result.mainDb !== result.directDb
            ? `main database is "${result.mainDb}", direct database is "${result.directDb}"`
            : `both are named "${result.mainDb}" on different Postgres servers`
          : 'the advisory lock held on the direct route was not visible on the main route';
      throw directDatabaseMismatchError(labels.mainTarget, labels.directTarget, dbDetail);
    }
  } catch (err) {
    if (err instanceof Error && (err as { code?: unknown }).code === 'direct_database_mismatch') throw err;
    if (!isPrivilegeDenied(err)) throw err;
    const readId = async (pool: Sql) => {
      const [r] = await pool`SELECT current_database()::text AS db`.catch(() => []); // engine-sql-ok: postgres-only dual-pool fallback; silent-read-ok: denied privilege check leaves fallback best-effort
      const [sys] = await pool`SELECT (SELECT system_identifier FROM pg_catalog.pg_control_system())::text AS sysid`.catch(() => []); // engine-sql-ok: postgres-only dual-pool fallback; silent-read-ok: denied privilege check leaves fallback best-effort
      return { db: (r?.db as string | null) ?? null, sysid: (sys?.sysid as string | null) ?? null };
    };
    const [m, d] = await Promise.all([readId(readPool), readId(directPool)]);
    if (m.db && d.db && m.db !== d.db) {
      throw directDatabaseMismatchError(labels.mainTarget, labels.directTarget, `main database is "${m.db}", direct database is "${d.db}"`);
    }
    if (m.sysid && d.sysid && m.sysid !== d.sysid) {
      throw directDatabaseMismatchError(labels.mainTarget, labels.directTarget, 'routes reach different Postgres clusters');
    }
  }
}
