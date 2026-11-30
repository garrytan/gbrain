/**
 * How a shadow read (the seed, a reconcile read) meets `owner_only_marks` and the other tables it locks before its
 * snapshot. The probe runs outside the transaction: inside it, it would be the first query and fix the snapshot before
 * the lock. The state it answers can change before the snapshot, so the transaction asks again once the snapshot is
 * fixed, and a change it finds rolls the transaction back before any row or store call; `retryOnce` runs the whole
 * attempt a second time with a new probe.
 */

/** One read, outside or inside a transaction. */
export type MarksQuery = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

/**
 * The marks table as every shadow read names it: unqualified, so it resolves through the connection's search path, the
 * same way the row queries of the seed and of a reconcile pass resolve `owner_only_marks`. The probe, the locks and the
 * completeness test all take the name from here, so they judge the table whose rows are read.
 */
export const MARKS_TABLE = 'owner_only_marks';

/**
 * `absent`: the primary has no marks table (an older schema). `present_lockable`: the login may take the ACCESS SHARE
 * lock, which needs SELECT. `present_unreadable`: the table is there and the login cannot read it, so it takes no lock
 * (LOCK would fail with 42501) and its reads of the marks count as incomplete.
 */
export type MarksState = 'absent' | 'present_lockable' | 'present_unreadable';

const PROBE_SQL = `SELECT (m.rel IS NOT NULL)::text AS present,
  (CASE WHEN m.rel IS NULL THEN false ELSE pg_catalog.has_table_privilege(m.rel, 'SELECT') END)::text AS lockable
  FROM (SELECT pg_catalog.to_regclass('${MARKS_TABLE}') AS rel) AS m`;

export async function probeOwnerOnlyMarks(run: MarksQuery): Promise<MarksState> {
  const [row] = await run(PROBE_SQL);
  if (row?.present !== 'true') return 'absent';
  return row.lockable === 'true' ? 'present_lockable' : 'present_unreadable';
}

/** The state a probe saw is not the state of the snapshot: roll back, probe again. `underlying` is the error to report if it happens twice. */
export class SnapshotRetry extends Error {
  constructor(readonly reason: string, readonly underlying?: unknown) {
    super(`shadow read: ${reason}`);
  }
}

/**
 * Runs `attempt` (probe, transaction, checks), and once more when it throws `SnapshotRetry`. A second `SnapshotRetry`
 * throws its underlying error (the SQLSTATE of a refused LOCK), else an error that names the reason.
 */
export async function retryOnce<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (!(error instanceof SnapshotRetry)) throw error;
  }
  try {
    return await attempt();
  } catch (error) {
    if (!(error instanceof SnapshotRetry)) throw error;
    throw error.underlying ?? new Error(`${error.message} (twice in a row)`);
  }
}

/** The ACCESS SHARE lock on `names` (already quoted where they need it), in the order given. A table gone or no longer selectable means the probe is stale: `SnapshotRetry`. */
export async function lockTables(query: MarksQuery, names: readonly string[]): Promise<void> {
  try {
    await query(`LOCK TABLE ${names.join(', ')} IN ACCESS SHARE MODE`);
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (code === '42501' || code === '42P01') throw new SnapshotRetry('a table the probe saw changed before it was locked', error);
    throw error;
  }
}

/**
 * Asks the probe again inside the snapshot. A marks table that appeared after an `absent` probe, or became readable
 * after an `present_unreadable` one, was read without the lock: `SnapshotRetry`. Returns the state in the snapshot.
 */
export async function checkMarksInSnapshot(query: MarksQuery, before: MarksState): Promise<MarksState> {
  const now = await probeOwnerOnlyMarks(query);
  if (before === 'absent' && now !== 'absent') throw new SnapshotRetry('owner_only_marks appeared after the probe');
  if (before === 'present_unreadable' && now === 'present_lockable') throw new SnapshotRetry('owner_only_marks became readable after the probe');
  return now;
}
