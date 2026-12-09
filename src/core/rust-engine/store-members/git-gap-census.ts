/**
 * The Git-gap census reads (BrainEngine readGitGapSourceRow ... readGitGapSourceRows; SQL in engine-sql/git-gap-census.ts),
 * served from the store's records (rust/crates/gbrain-store/src/git_gap_census.rs, rust/docs/store/git-gap-census.md).
 */
import type { GitGapBatch, GitGapLiveCount, GitGapLiveCountOptions, GitGapPageRow, GitGapSourceRow, GitGapSourceRows } from '../../engine-sql/git-gap-census.ts';
import { privacyPartSql } from '../../search/private-visibility.ts';
import { pagePolicyFlags } from './private-provenance.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { mapSettingsError, mapStoreError } from '../store-errors.ts';
import { storeCall, type StoreMember } from './common.ts';

export const readGitGapSourceRow: StoreMember<[sourceId: string], GitGapSourceRow | null> = async (brain, sourceId) =>
  await storeCall({ member: 'readGitGapSourceRow', sourceId }, () => brain.readGitGapSourceRow(sourceId)) as GitGapSourceRow | null;

export function countGitGapLivePages(brain: StoreBrain, sourceId: string): Promise<number>;
export function countGitGapLivePages(brain: StoreBrain, sourceId: string, opts: GitGapLiveCountOptions): Promise<GitGapLiveCount>;
export async function countGitGapLivePages(brain: StoreBrain, sourceId: string, opts?: GitGapLiveCountOptions): Promise<number | GitGapLiveCount> {
  const value = await storeCall({ member: 'countGitGapLivePages', sourceId }, () => brain.countGitGapLivePages(sourceId, opts?.includeRederiveHidden));
  if (!opts?.includeRederiveHidden) return Number(value);
  const count = value as Record<string, unknown>;
  return { n: Number(count.n), hidden: Number(count.hidden) };
}

/**
 * `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`. The store's transaction is already one stable snapshot and admits no other writer while it runs, so this only has to make
 * the store refuse every later write in it (`read_only_transaction`, Postgres's SQLSTATE 25006), as the SQL arm does.
 * Outside a transaction it does nothing; on an ended one it refuses, and on an aborted one it answers 25P02.
 */
export const markTransactionReadOnly = async function markTransactionReadOnly(this: RustEngine, _brain: StoreBrain): Promise<void> {
  const scope = this._txScope;
  if (scope?.ended) throw mapStoreError({ code: 'store_closed' }, { member: 'markTransactionReadOnly' });
  if (!scope) return;
  try {
    await scope.brain.setTransactionReadOnly();
  } catch (error) {
    throw mapSettingsError(error, 'markTransactionReadOnly');
  }
};

export const listGitGapNewestPages: StoreMember<[sourceId: string, limit: number], Array<{ id: string; updated_at: string }>> = async (brain, sourceId, limit) =>
  await storeCall({ member: 'listGitGapNewestPages', sourceId }, () => brain.listGitGapNewestPages(sourceId, limit)) as Array<{ id: string; updated_at: string }>;

export const countGitGapUnreadFacts: StoreMember<[sourceId: string, pageIds: readonly string[]], number> = async (brain, sourceId, pageIds) =>
  Number(await storeCall({ member: 'countGitGapUnreadFacts', sourceId }, () => brain.countGitGapUnreadFacts(sourceId, [...pageIds])));

/** The privacy part's honor-aliases setting is read from the text privacyPartSql renders now, as the SQL engines send it. */
export const readGitGapPageBatch: StoreMember<[sourceId: string, batch: GitGapBatch], GitGapPageRow[]> = async (brain, sourceId, batch) => {
  const { honorAliases } = pagePolicyFlags(privacyPartSql('p'));
  return await storeCall({ member: 'readGitGapPageBatch', sourceId }, () => brain.readGitGapPageBatch(sourceId,
    'ids' in batch ? null : batch.after, 'ids' in batch ? [...batch.ids] : null, honorAliases)) as GitGapPageRow[];
};

export const countGitGapFactsOnPages: StoreMember<[sourceId: string, slugs: readonly string[]], number> = async (brain, sourceId, slugs) =>
  Number(await storeCall({ member: 'countGitGapFactsOnPages', sourceId }, () => brain.countGitGapFactsOnPages(sourceId, [...slugs])));

export const countGitGapTimelineOnPages: StoreMember<[pageIds: readonly number[]], number> = async (brain, pageIds) =>
  Number(await storeCall({ member: 'countGitGapTimelineOnPages' }, () => brain.countGitGapTimelineOnPages([...pageIds])));

export const readGitGapSourceRows: StoreMember<[sourceId: string, derivedLinkSources: readonly string[], holdOp: string], GitGapSourceRows> = async (brain, sourceId, derived, holdOp) =>
  await storeCall({ member: 'readGitGapSourceRows', sourceId }, () => brain.readGitGapSourceRows(sourceId, [...derived], holdOp)) as GitGapSourceRows;
