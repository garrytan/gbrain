/**
 * The primary-side reads of the managed carry of an engine swap that are plain, constant SQL (PGLite and Postgres run
 * them through `executeRaw`): the shared skill publication owner count and the Git-canonical counts the carry checks
 * before the write fence, the primary's clock, and the row-security switch of a carry read session. The carry's own
 * logic stays in `src/core/engine-swap/managed-carry*.ts`; this file only holds the SQL text.
 */
import type { BrainEngine } from '../engine.ts';

type Db = Pick<BrainEngine, 'executeRaw'>;

/**
 * How many live sources could not have the shared skill publication flag opened for them, by the Rust store's own rule:
 * a source with a local path (not archived, not the storage shelf) with no binding of its current incarnation, plus a
 * bound live source whose worktree is not `active` or whose current owner host and epoch have no protocol-2 registration.
 * The raw count (a number or a numeric string, as the driver returns it) of the single result row.
 */
export async function readUnadoptedPublicationOwnerCount(db: Db): Promise<number | string | undefined> {
  const [row] = await db.executeRaw<{ n: number | string }>(`SELECT
    (SELECT count(*) FROM sources s WHERE NOT s.archived AND s.local_path IS NOT NULL AND COALESCE(s.config->>'role', '') <> 'storage_manifest'
       AND NOT EXISTS (SELECT 1 FROM persistence_source_bindings b WHERE b.source_id = s.id AND b.source_incarnation = s.incarnation))
  + (SELECT count(*) FROM sources s JOIN persistence_source_bindings b ON b.source_id = s.id AND b.source_incarnation = s.incarnation
     WHERE NOT s.archived AND NOT EXISTS (SELECT 1 FROM persistence_worktrees w
       JOIN persistence_writer_protocols p ON p.worktree_id = w.id AND p.host_id = w.owner_host_id AND p.owner_epoch = w.owner_epoch AND p.protocol_version = 2
       WHERE w.id = b.worktree_id AND w.state = 'active'))
  AS n`);
  return row?.n;
}

/** `git_canonical_brain.strict_sources` (null when the brain has no such row) and the number of sources whose `config.canonical` is `git`. */
export async function readGitCanonicalCounts(db: Db): Promise<{ carried: number | string | null; held: number | string } | undefined> {
  const [row] = await db.executeRaw<{ carried: number | string | null; held: number | string }>(
    `SELECT (SELECT strict_sources FROM git_canonical_brain WHERE singleton = 1) AS carried,
            (SELECT count(*) FROM sources WHERE config->>'canonical' = 'git') AS held`);
  return row;
}

/** The database clock, ISO-8601 in UTC with microseconds. */
export async function readDatabaseClockUtc(db: Db): Promise<string> {
  const [row] = await db.executeRaw<{ now: string }>(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`);
  return row!.now;
}

/** Turns row-level security off for the current transaction (`set_config(..., true)`), so a read sees every row of a table that policies hide rows from. */
export async function disableRowSecurityForTransaction(db: Db): Promise<void> {
  await db.executeRaw(`SELECT set_config('row_security', 'off', true)`);
}
