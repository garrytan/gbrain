import type { BrainEngine } from '../engine.ts';
import { createPageVersion } from '../page-state/versions.ts';
import { moveSlugBindings } from '../page-state/rename-alias.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { purgedSlug } from '../../commands/sync/rename-collision.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { withTrustKeep } from './context.ts';

/**
 * True when a cross-slug rename lands on a destination slug occupied by a
 * different soft-deleted tombstone page that must step aside before `updateSlug`.
 */
export function isTombstoneRenameTarget(
  moved: { slug: string; pageId: number } | undefined,
  slug: string,
  snapshot: PageSnapshot | null | undefined,
): boolean {
  return !!moved && moved.slug !== slug && snapshot?.page.deleted_at != null && snapshot.page.id !== moved.pageId;
}

/**
 * Page lock and belief-batch keys for a cross-slug rename: always the source
 * slug, plus the vacated tombstone's purge-style slug when a tombstone occupies
 * the destination, so `lockPageKeys` locks every affected slug in canonical order
 * and `withBeliefBatch` keeps both pages' lifetimes intact.
 */
export function renamePageKeys(
  sourceId: string,
  slug: string,
  renamed: { slug: string; pageId: number },
  snapshot: PageSnapshot | null | undefined,
): Array<{ sourceId: string; slug: string }> {
  const keys = [{ sourceId, slug: renamed.slug }];
  if (isTombstoneRenameTarget(renamed, slug, snapshot)) {
    keys.push({ sourceId, slug: purgedSlug(slug, snapshot!.page.id) });
  }
  return keys;
}

/**
 * Moves a soft-deleted destination tombstone out of `slug` onto its purge-style
 * slug (`<slug>~purged-<id>`) inside the rename publication transaction,
 * recording its preimage version (for the belief-ledger preimage invariant),
 * clearing `source_path` so future syncs cannot bind or collide on the old
 * origin, repointing existing aliases of the tombstone onto the aside slug so
 * they cannot hijack onto the unrelated renamed live page, and preserving the
 * tombstone's own rows and slug bindings until retention purge removes it.
 */
export async function vacateTombstoneForRename(
  tx: BrainEngine,
  input: { sourceId: string; slug: string; tombstoneId: number; onMissing: () => Error },
): Promise<string> {
  const aside = purgedSlug(input.slug, input.tombstoneId);
  return withTrustKeep(tx, ['pages', 'facts'], async () => {
    const preimage = await tx.readPageSnapshot(input.slug, { sourceId: input.sourceId, includeDeleted: true });
    if (!preimage || preimage.page.id !== input.tombstoneId || preimage.page.deleted_at == null) throw input.onMissing();
    await createPageVersion(tx, input.slug, input.sourceId, preimage);
    // origin-guard-ok: rekeys a soft-deleted tombstone only (deleted_at IS NOT NULL) and clears its origin
    const moved = await tx.executeRaw<{ id: number }>(
      'UPDATE pages SET slug = $1, source_path = NULL WHERE id = $2 AND source_id = $3 AND deleted_at IS NOT NULL RETURNING id',
      [aside, input.tombstoneId, input.sourceId],
    );
    if (moved.length !== 1) throw input.onMissing();
    try {
      await tx.transaction(savepoint => savepoint.executeRaw(
        'UPDATE slug_aliases SET canonical_slug = $3 WHERE source_id = $1 AND canonical_slug = $2',
        [input.sourceId, input.slug, aside],
      ));
    } catch (error) {
      rethrowCapabilityRefusal(error);
      if (!isMissingSchemaObject(error, 'table', 'slug_aliases')) throw error;
    }
    await moveSlugBindings(tx, input.sourceId, input.slug, aside);
    return aside;
  });
}
