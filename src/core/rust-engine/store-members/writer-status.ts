/**
 * The Rust store adapters for the reads of `gbrain sources writer status` (engine-sql/writer-status.ts, and the
 * stalled catch-up, parked group and writer version reads it shares with doctor): the native store answers each from
 * its request, counter, effect, worktree, binding, topology, refresh and source records
 * (rust/crates/gbrain-store/src/persistence/writer_status.rs; rust/docs/store/persistence.md, "Writer status").
 *
 * Text keys sort in byte order. The store returns times as ISO text; these adapters make them `Date`s wherever the
 * SQL engines return one, and keep the text columns (`prepared_at`, a retire request's `created_at`) as text.
 *
 * Export only BrainEngine members from this file, each named after the member it serves: index.ts spreads the whole
 * module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { BrainEngine } from '../../engine.ts';
import type {
  ActiveWorktreeRefreshRow, BlockingEffectRow, WriterDiagnosticBlockerRow, WriterDiagnosticEffectRow, WriterDiagnosticFailureRow,
  WriterDiagnosticQueueRow, WriterDiagnosticRows, WriterDiagnosticWorktreeRow, WriterStatusRows,
} from '../../engine-sql/writer-status.ts';
import type { ParkedGroupRow, StalledCatchupRow } from '../../engine-sql/doctor-persistence.ts';
import { writerVersionRow } from '../../engine-sql/writer-versions.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
type Row = Record<string, unknown>;

/** The store's worktree row names the stamp `heartbeat_at`; the SQL statement reads it `AS owner_stamped_at`, in the same place. */
function worktreeRow(row: Row): WriterDiagnosticWorktreeRow {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) out[key === 'heartbeat_at' ? 'owner_stamped_at' : key] = value;
  return withDates(out, ['owner_stamped_at', 'oldest_request_at']) as unknown as WriterDiagnosticWorktreeRow;
}

export const readWriterDiagnosticRows: Member<'readWriterDiagnosticRows'> = async (brain, abandonedCutoff, excludedOrigins) => {
  const rows = await storeCall({ member: 'readWriterDiagnosticRows' }, () => brain.writerDiagnosticRows(abandonedCutoff, [...excludedOrigins])) as {
    worktrees: Row[]; counters: WriterDiagnosticRows['counters']; blockers: Row[]; queue: Row[]; effects: Row[]; failures: Row[]; fast_import_active_count: number;
  };
  return {
    worktrees: rows.worktrees.map(worktreeRow),
    counters: rows.counters,
    blockers: rows.blockers.map(row => withDates(row, ['created_at']) as unknown as WriterDiagnosticBlockerRow),
    queue: rows.queue.map(row => withDates(row, ['oldest_request_at']) as unknown as WriterDiagnosticQueueRow),
    effects: rows.effects.map(row => withDates(row, ['oldest_at']) as unknown as WriterDiagnosticEffectRow),
    failures: rows.failures.map(row => withDates(row, ['completed_at']) as unknown as WriterDiagnosticFailureRow),
    fast_import_active_count: Number(rows.fast_import_active_count ?? 0),
  };
};

export const readWriterStatusRows: Member<'readWriterStatusRows'> = async (brain, hostId, sourceId) =>
  await storeCall({ member: 'readWriterStatusRows', sourceId: sourceId ?? undefined }, () => brain.writerStatusRows(hostId, sourceId)) as WriterStatusRows;

export const listOnboardingSources: Member<'listOnboardingSources'> = (brain, sourceId) =>
  storeCall({ member: 'listOnboardingSources', sourceId: sourceId ?? undefined }, () => brain.onboardingSources(sourceId));

export const listBlockingEffectRows: Member<'listBlockingEffectRows'> = async (brain, sourceId, limit, recoveringOnly) =>
  ((await storeCall({ member: 'listBlockingEffectRows', sourceId: sourceId ?? undefined }, () => brain.blockingEffectRows(sourceId, limit, recoveringOnly))) as Row[])
    .map(row => withDates(row, ['next_attempt_at']) as unknown as BlockingEffectRow);

/** The refreshes; the bigint columns stay text (the type allows a string or a number, and callers compare them as text). */
export const listActiveWorktreeRefreshRows: Member<'listActiveWorktreeRefreshRows'> = async (brain, sourceId) =>
  ((await storeCall({ member: 'listActiveWorktreeRefreshRows', sourceId: sourceId ?? undefined }, () => brain.refreshRows({ kind: 'active_rows', sourceId }))) as Row[])
    .map(row => withDates(row, ['created_at', 'updated_at', 'completed_at', 'released_at']) as unknown as ActiveWorktreeRefreshRow);

export const listStalledCatchupRows: Member<'listStalledCatchupRows'> = async (brain, sourceIds, stallMs) =>
  ((await storeCall({ member: 'listStalledCatchupRows' }, () => brain.stalledCatchupRows(sourceIds === null ? null : [...sourceIds], stallMs))) as Row[])
    .map(row => withDates(row, ['since']) as unknown as StalledCatchupRow);

/**
 * Parked groups in the statement's column order (`requests` before `current_worktree_id`). The SQL engines read the
 * NULL element `array_agg(DISTINCT worktree_id::text)` gives an effect with no worktree as the text 'NULL', so a null
 * worktree id reads 'NULL' here too (only a former-binding group reports `worktree_ids`, and its worktree is never null).
 */
export const listParkedGroupRows: Member<'listParkedGroupRows'> = async (brain, sourceIds) =>
  ((await storeCall({ member: 'listParkedGroupRows' }, () => brain.parkedGroupRows(sourceIds === null ? null : [...sourceIds]))) as ParkedGroupRow[])
    .map(({ source_id, code, former, effects, targets, rule, worktree_ids, requests, current_worktree_id }) => ({
      source_id, code, former, effects, targets, rule, worktree_ids: (worktree_ids as Array<string | null>).map(id => id ?? 'NULL'), requests, current_worktree_id,
    }));

export const listWriterVersions: Member<'listWriterVersions'> = async (brain, limit) =>
  ((await storeCall({ member: 'listWriterVersions' }, () => brain.listWriterVersions(limit))) as Parameters<typeof writerVersionRow>[0][]).map(writerVersionRow);
