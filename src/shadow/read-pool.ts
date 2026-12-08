/**
 * Where the shadow follower and reconcile read the primary (shadow follow). Each read is its own short, read-only,
 * REPEATABLE READ transaction, so nothing here holds a snapshot open across a slow call into the Rust store.
 *
 * On Postgres the reads use a dedicated one-connection engine of their own, opened on first use: a reconcile pass
 * reading a large relation never takes a connection from the serving pool, and a statement timeout bounds each read.
 * PGLite has a single connection, so its reads share the primary and queue behind its other work.
 */
import type { BrainEngine } from '../core/engine.ts';
import { hasCapability } from '../core/engine-capabilities.ts';
import { DIGEST_SESSION_SETTINGS, digestQuery } from '../core/persistence/graduation-digest.ts';
import { checkMarksInSnapshot, lockTables, MARKS_TABLE, probeOwnerOnlyMarks, retryOnce, SnapshotRetry, type MarksQuery, type MarksState } from './marks-probe.ts';

export type ReadQuery = ReturnType<typeof digestQuery>;

/** What a read asks of its source beyond the callback. */
export interface ReadOptions {
  /**
   * Tables the read selects from, as the read's own FROM names them (quoted where they need it, resolved through the search
   * path). Each one this login may select is locked ACCESS SHARE before the snapshot, so a policy change on it waits for the
   * read instead of landing between the snapshot and the planning of the read's rows.
   */
  readonly lock?: readonly string[];
}

export interface ReadSource {
  /** How long a caller walking many reads in a row waits between them, so a pass does not hog the connection. */
  readonly pauseMs: number;
  /**
   * `marks` is the state of `owner_only_marks` the read's snapshot saw. A read that touches the marks must treat
   * `present_unreadable` as final (no lock was taken, so a grant or a policy committed after the snapshot is not
   * something the read can judge) and read no mark.
   */
  read<T>(fn: (tx: BrainEngine, query: ReadQuery, marks: MarksState) => Promise<T>, opts?: ReadOptions): Promise<T>;
  close(): Promise<void>;
}

const READ_TIMEOUT_MS = 30_000;

/** The names among `$1` that resolve to a table this login may select, sorted: the ones a read can lock (LOCK needs SELECT). */
const LOCKABLE_SQL = `SELECT t.name::text AS name FROM pg_catalog.unnest($1::text[]) AS t(name)
  WHERE pg_catalog.to_regclass(t.name) IS NOT NULL AND pg_catalog.has_table_privilege(pg_catalog.to_regclass(t.name), 'SELECT') ORDER BY 1`;

async function lockableTables(run: MarksQuery, names: readonly string[]): Promise<string[]> {
  if (!names.length) return [];
  return (await run(LOCKABLE_SQL, [[...new Set(names)]])).map((r) => String(r.name));
}

/**
 * One read on `engine` outside any transaction of ours, for a probe that must not be the first statement of the read
 * transaction (it would fix the snapshot before the locks).
 */
export function outsideQuery(engine: BrainEngine): MarksQuery {
  return (sql, params) => engine.executeRaw<Record<string, unknown>>(sql, params ?? []);
}

export function openReadSource(primary: BrainEngine, opts: { pauseMs?: number } = {}): ReadSource {
  const postgres = hasCapability(primary, 'postgres_admin'); // a server database: a second connection is cheap, PGLite has one
  let dedicated: Promise<BrainEngine> | null = null;
  let closed = false;
  const engine = (): Promise<BrainEngine> => {
    if (closed) return Promise.reject(new Error('shadow read source is closed'));
    if (!postgres) return Promise.resolve(primary);
    dedicated ??= (async () => {
      const { PostgresEngine } = await import('../core/postgres-engine.ts');
      const own = new PostgresEngine();
      await own.connect({ engine: 'postgres', database_url: (primary as { connectedDatabaseUrl?: string }).connectedDatabaseUrl, poolSize: 1 })
        .catch(async (error) => { await own.disconnect().catch(() => undefined); throw error; }); // a half-opened pool must not outlive the attempt
      return own;
    })();
    dedicated.catch(() => { dedicated = null; });
    return dedicated;
  };
  return {
    pauseMs: opts.pauseMs ?? (postgres ? 50 : 5),
    async read(fn, opts) {
      const own = await engine();
      // Row-level security is planned from the current catalog, not the snapshot: without a lock on the marks, a policy
      // committed after the snapshot filters the marks the read sees while `gbrain_owner_only_marks_denied` still reads
      // the old policy, and marks the primary keeps read as gone. A policy change takes ACCESS EXCLUSIVE, so with the
      // lock (ACCESS SHARE, allowed in a read-only transaction, and a utility statement that takes no snapshot) it waits
      // for the read or committed before the snapshot. The marks are probed in their own statement before the
      // transaction (`probeOwnerOnlyMarks`) and again once the snapshot is fixed; a login that cannot read the marks
      // takes no lock (it would fail with 42501) and the reads of them count as unreadable.
      // The tables a read names in `opts.lock` are locked the same way, in the same statement as the marks: a table the login
      // cannot select is left out (the read then fails with 42501 on its own), and one whose privilege changed between the
      // probe and the snapshot starts the attempt over.
      return retryOnce(async () => {
        const marks = await probeOwnerOnlyMarks(outsideQuery(own));
        const locks = await lockableTables(outsideQuery(own), opts?.lock ?? []);
        return own.transaction(async (tx) => {
          const query = digestQuery(tx);
          // Utility statements first: the SELECT of the session settings fixes the snapshot, after the marks lock.
          await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          if (postgres) await query(`SET LOCAL statement_timeout = ${READ_TIMEOUT_MS}`);
          const names = [...(marks === 'present_lockable' ? [MARKS_TABLE] : []), ...locks];
          if (names.length) await lockTables(query, names);
          await query(DIGEST_SESSION_SETTINGS);
          const inSnapshot = await checkMarksInSnapshot(query, marks);
          if (opts?.lock && (await lockableTables(query, opts.lock)).join('\n') !== locks.join('\n')) {
            throw new SnapshotRetry('a table the read selects from changed its privileges after the probe');
          }
          return fn(tx, query, inSnapshot);
        }, { readOnly: true });
      });
    },
    async close() {
      closed = true;
      const own = dedicated;
      dedicated = null;
      await (await own?.catch(() => null))?.disconnect().catch(() => undefined);
    },
  };
}
