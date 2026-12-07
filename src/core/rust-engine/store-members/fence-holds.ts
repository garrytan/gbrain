/**
 * The fence generation statements (engine-sql/fence-holds.ts) on a Rust brain.
 *
 * A fence result is held by a facts or takes fence publish (generations/publish.ts `recordHeld`), which the store keeps
 * in its `derived_generations` family (rust/crates/gbrain-store/src/generations.rs). The held list reads those rows and
 * clearing a hold deletes the key's held row when it waits for a readable fence (`fence_absent`, `no_proof`).
 *
 * The generation key lock is the store's write: a `transaction` holds the store's writer gate from open to commit or
 * rollback, so two writers of one key already run one after the other, and the lock adds nothing.
 *
 * The two page reads answer from the store's pages by exact slug (no alias) and exact source id, as the SQL reads
 * `pages`: the store's page read would lowercase the slug and treat an empty source id as every source, so both reads
 * ask for the exact key (`exactSlug`) and skip an empty source id. A page records no file when `btrim(source_path)` is
 * empty, and btrim strips spaces only, so a path of tabs or other whitespace counts as a file.
 */
import type { FenceHoldFileRow, FenceHoldKey, FenceHoldRow } from '../../engine-sql/fence-holds.ts';
import { storeCall, transactionStatement, type StoreMember } from './common.ts';

/** The held rows of `kinds` in `sourceIds` (one owner with `ownerKey`), oldest first; `created_at` is `timestamptz::text`. */
export const listFenceHoldRows: StoreMember<[sourceIds: readonly string[], kinds: readonly string[], ownerKey?: string], FenceHoldRow[]> =
  async (brain, sourceIds, kinds, ownerKey) => storeCall({ member: 'listFenceHoldRows' },
    () => brain.listFenceHoldRows([...sourceIds], [...kinds], ownerKey ?? null));

/** The page at `(sourceId, slug)` in any deleted state, or null. */
type StoredPage = { page: { deleted_at?: string | null; source_path?: string | null } } | null;

/** Whether `slug` is deleted (or gone) in `sourceId`. */
export const readFenceOriginGone: StoreMember<[sourceId: string, slug: string], boolean> = async (brain, sourceId, slug) => {
  if (sourceId === '') return true;
  const snapshot: StoredPage = await storeCall({ member: 'readFenceOriginGone', slug, sourceId },
    () => brain.readPageSnapshot(slug, { sourceId, includeDeleted: true, exactSlug: true }));
  return snapshot === null || snapshot.page.deleted_at != null;
};

/** The store's write is the generation key lock (see the module comment). */
export const lockGenerationKey: StoreMember<[lockKey: string], void> = transactionStatement('lockGenerationKey', undefined);

/** Deletes the key's held row when it waits for a readable fence (see the module comment). */
export const clearFenceHoldRows: StoreMember<[key: FenceHoldKey], void> = async (brain, key) => {
  await storeCall({ member: 'clearFenceHoldRows', sourceId: key.sourceId }, () => brain.clearFenceHoldRows(key));
};

/** The live pages of `slugs` in `sourceIds`, with whether each records no file. */
export const readFenceHoldFiles: StoreMember<[sourceIds: readonly string[], slugs: readonly string[]], FenceHoldFileRow[]> =
  async (brain, sourceIds, slugs) => {
    const rows: FenceHoldFileRow[] = [];
    for (const sourceId of new Set(sourceIds)) {
      if (sourceId === '') continue;
      for (const slug of new Set(slugs)) {
        const snapshot: StoredPage = await storeCall({ member: 'readFenceHoldFiles', slug, sourceId },
          () => brain.readPageSnapshot(slug, { sourceId, exactSlug: true }));
        if (snapshot !== null) rows.push({ source_id: sourceId, slug, database_only: /^ *$/.test(snapshot.page.source_path ?? '') });
      }
    }
    return rows;
  };
