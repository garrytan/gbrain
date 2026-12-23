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

/** Same refusal, for a role that may not read the proof: the two addresses may well match, but nothing shows it. */
function directDatabaseUnprovenError(mainTarget: string, directTarget: string): OperationError {
  const cause = `The direct database address (${directTarget}) could not be shown to reach the same database as database_url (${mainTarget}), because the database role may not run the checks that show it`;
  const remedy = 'Set GBRAIN_DISABLE_DIRECT_POOL=1 to use only database_url, or correct GBRAIN_DIRECT_DATABASE_URL in your shell environment, ~/.gbrain/env, and ~/.gbrain/.env and let the role read pg_locks and run current_database() on both addresses; restart gbrain serve and autopilot; then run gbrain engine status --probe.';
  const err = directDatabaseMismatchError(mainTarget, directTarget);
  err.message = `${cause}. Nothing was written over the direct connection. ${remedy}`;
  err.suggestion = remedy;
  if (err.fix) Object.assign(err.fix, { why: `${cause}.`, user_message: `${cause}. ${remedy}` });
  return err;
}

export function isDirectDatabaseMismatch(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'direct_database_mismatch';
}

/** Marks errors raised by the main read pool during dual-pool cross-check so direct-host fallback does not blame the direct route. */
export class MainPoolCrossCheckError extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'MainPoolCrossCheckError';
    this.cause = cause;
  }
}

function isPrivilegeDenied(err: unknown): boolean {
  const e = err as { code?: unknown; severity?: unknown; severity_local?: unknown } | null;
  return (e?.code === '42501' || e?.code === '42883') && (e.severity ?? e.severity_local) === 'ERROR';
}

const DEFAULT_READ_CHECK_TIMEOUT_MS = 5000;

async function runReadPoolBounded<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`main read pool cross-check timed out after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } catch (err) {
    if (isPrivilegeDenied(err)) throw err;
    throw new MainPoolCrossCheckError(err);
  } finally {
    if (timer !== null) clearTimeout(timer);
    promise.catch(() => {}); // silent-read-ok: prevent unhandled rejection if timed-out probe settles later
  }
}

// engine-sql-ok: postgres-only dual-pool route proof (pg_advisory_xact_lock + pg_locks)
export async function verifyPoolsReachSameDatabase(
  readPool: Sql,
  directPool: Sql,
  labels: { mainTarget: string; directTarget: string; readTimeoutMs?: number; requireServerProof?: boolean },
): Promise<void> {
  const readTimeoutMs = labels.readTimeoutMs ?? DEFAULT_READ_CHECK_TIMEOUT_MS;
  const k1 = randomInt(1, 2 ** 31 - 1);
  const k2 = randomInt(1, 2 ** 31 - 1);
  try {
    const result = await directPool.begin('read only', async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${k1}::int4, ${k2}::int4)`; // engine-sql-ok: postgres-only dual-pool route proof
      // The two random keys alone name the lock, and current_catalog is no function: a role denied pg_backend_pid() or current_database() still gets this check.
      const [held] = await tx`SELECT current_catalog::text AS db`; // engine-sql-ok: postgres-only dual-pool route proof
      const [row] = await runReadPoolBounded(
        readPool`SELECT EXISTS (
          SELECT 1 FROM pg_locks l
          WHERE l.locktype = 'advisory'
            AND l.granted
            AND l.classid = ${k1}::oid
            AND l.objid = ${k2}::oid
            AND l.objsubid = 2
            AND l.database = (SELECT oid FROM pg_database WHERE datname = current_catalog)
        ) AS seen, current_catalog::text AS db`, // engine-sql-ok: postgres-only dual-pool route proof
        readTimeoutMs,
      );
      return {
        seen: row?.seen === true,
        mainDb: (row?.db as string | null) ?? null,
        directDb: (held?.db as string | null) ?? null,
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
    if (isDirectDatabaseMismatch(err)) throw err;
    if (err instanceof MainPoolCrossCheckError) throw err;
    if (!isPrivilegeDenied(err)) throw err;
    const readId = async (pool: Sql, isMain: boolean) => {
      const run = async <T>(p: Promise<T[]>): Promise<T[]> => {
        try {
          return isMain ? await runReadPoolBounded(p, readTimeoutMs) : await p;
        } catch (e) {
          if (isPrivilegeDenied(e)) return [];
          throw e;
        }
      };
      const [r] = await run(pool`SELECT current_database()::text AS db`); // engine-sql-ok: postgres-only dual-pool fallback
      const [sys] = await run(pool`SELECT (SELECT system_identifier FROM pg_catalog.pg_control_system())::text AS sysid`); // engine-sql-ok: postgres-only dual-pool fallback
      const [start] = await run(pool`SELECT extract(epoch FROM pg_catalog.pg_postmaster_start_time())::text AS started`); // engine-sql-ok: postgres-only dual-pool fallback
      return {
        db: ((r as { db?: string | null } | undefined)?.db) ?? null,
        sysid: ((sys as { sysid?: string | null } | undefined)?.sysid) ?? null,
        started: ((start as { started?: string | null } | undefined)?.started) ?? null,
      };
    };
    const [m, d] = await Promise.all([readId(readPool, true), readId(directPool, false)]);
    if (m.db && d.db && m.db !== d.db) {
      throw directDatabaseMismatchError(labels.mainTarget, labels.directTarget, `main database is "${m.db}", direct database is "${d.db}"`);
    }
    // A physical copy of a server keeps its name and system_identifier, but not the moment it started.
    if ((m.sysid && d.sysid && m.sysid !== d.sysid) || (m.started && d.started && m.started !== d.started)) {
      throw directDatabaseMismatchError(labels.mainTarget, labels.directTarget, 'routes reach different Postgres clusters');
    }
    if (labels.requireServerProof && [m, d].some((r) => !r.db || !r.sysid || !r.started)) {
      throw directDatabaseUnprovenError(labels.mainTarget, labels.directTarget);
    }
    if (!m.sysid || !d.sysid) {
      console.error(
        `gbrain: direct-route cross-check could not read cluster system_identifier due to role privileges; verified database names only.`,
      );
    }
  }
}
