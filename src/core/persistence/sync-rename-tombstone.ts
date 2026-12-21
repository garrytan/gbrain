import type { BrainEngine } from '../engine.ts';
import { createPageVersion } from '../page-state/versions.ts';
import { moveSlugBindings, purgedSlug, recordRenameAlias } from '../page-state/rename-alias.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { isCodeFilePath, isImageFilePath } from '../sync.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { withTrustKeep } from './context.ts';

const MISSING_ACCESS_FN_RE = /^function (?:[a-z_]+\.)?(?:gbrain_access_state_unreadable|gbrain_access_folder_rules)\([^)]*\) does not exist$/i;

function isMissingAccessSchema(error: unknown): boolean {
  if (isMissingSchemaObject(error, 'table', ['access_rules', 'access_pending_coverage'])
    || isMissingSchemaObject(error, 'column', 'folder_rule_ids')) return true;
  if (typeof error !== 'object' || error === null) return false;
  const err = error as { code?: unknown; message?: unknown };
  return (err.code === undefined || err.code === null || String(err.code) === '42883')
    && typeof err.message === 'string' && MISSING_ACCESS_FN_RE.test(err.message.trim());
}

/**
 * True when `sourcePath` is a Markdown page that supports cross-slug tombstone
 * vacating (`updateSlug` + `vacateTombstoneForRename`). Code files and
 * multimodal images have separate importers that do not run `updateSlug`.
 */
export function isMarkdownTombstoneRenamePath(sourcePath: string): boolean {
  return !isCodeFilePath(sourcePath) && !isImageFilePath(sourcePath);
}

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

/** Actionable message when vacating a destination tombstone would drop an exact page access rule. */
export function tombstoneAccessRuleMessage(sourceId: string, path: string, slug: string): string {
  return `${path} was renamed onto deleted page ${slug}, which is protected by an exact page access rule or pending access coverage that cannot move onto a purge-style slug; sync held ${path} and kept the renamed source page alive rather than weakening that restriction. Purge ${slug} once its content is no longer needed (gbrain delete '${slug}' --source-id ${sourceId} --purge) or remove its exact page access rule, then run gbrain sync --source ${sourceId} --no-pull.`;
}

/**
 * True when re-keying the tombstone at `slug` to `aside` would strip an exact
 * page access rule (v303) or exact pending access coverage, or when the access
 * tables are unreadable (fail closed). Folder rules (`prefix` ending in `/`)
 * keep matching `<slug>~purged-<id>` and return false.
 */
export async function hasExactPageAccessRestriction(
  exec: Pick<BrainEngine, 'transaction' | 'executeRaw'>,
  sourceId: string,
  slug: string,
  aside: string,
): Promise<boolean> {
  try {
    const [row] = await exec.transaction(savepoint => savepoint.executeRaw<{ blocked: boolean }>(
      `SELECT (
        gbrain_access_state_unreadable()
        OR EXISTS (SELECT 1 FROM access_rules WHERE source_id = $1 AND prefix = $2 AND right(prefix, 1) <> '/')
        OR EXISTS (SELECT 1 FROM access_pending_coverage WHERE source_id = $1 AND prefix = $2 AND prefix <> '' AND right(prefix, 1) <> '/')
        OR EXISTS (
          SELECT 1 FROM pages p
          WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NOT NULL
            AND p.folder_rule_ids IS NOT NULL
            AND NOT (p.folder_rule_ids <@ COALESCE(gbrain_access_folder_rules($1, $3), ARRAY[]::text[]))
        )
      ) AS blocked`,
      [sourceId, slug, aside],
    ));
    return row?.blocked !== false;
  } catch (error) {
    rethrowCapabilityRefusal(error);
    if (isMissingAccessSchema(error)) return false;
    throw error;
  }
}

/**
 * Moves the non-FK purge-tracked slug stores (`purge-slug-stores.ts`) that
 * `moveSlugBindings` does not touch from the vacated slug onto `aside`, so
 * the incoming live page never inherits the tombstone's pending take proposals,
 * open loops, or core edit notices and later purge of `aside` scrubs them cleanly.
 */
async function moveTombstoneSlugStores(
  tx: BrainEngine,
  sourceId: string,
  oldSlug: string,
  aside: string,
  tombstoneId: number,
): Promise<void> {
  const stores: ReadonlyArray<readonly [table: string, sql: string, params: unknown[]]> = [
    ['take_proposals', 'UPDATE take_proposals SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2', [sourceId, oldSlug, aside]],
    ['open_loops', 'UPDATE open_loops SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2', [sourceId, oldSlug, aside]],
    ['core_edit_notices', 'UPDATE core_edit_notices SET slug = $3 WHERE source_id = $1 AND slug = $2 AND (page_id IS NULL OR page_id = $4)', [sourceId, oldSlug, aside, tombstoneId]],
  ];
  for (const [table, sql, params] of stores) {
    try {
      await tx.transaction(savepoint => savepoint.executeRaw(sql, params));
    } catch (error) {
      rethrowCapabilityRefusal(error);
      if (!isMissingSchemaObject(error, 'table', table)) throw error;
    }
  }
}

/**
 * Moves a soft-deleted destination tombstone out of `slug` onto its purge-style
 * slug (`<slug>~purged-<id>`) inside the rename publication transaction,
 * refusing fail-closed if an exact page access rule or exact pending coverage
 * protects `slug`, recording its preimage version, clearing `source_path`,
 * recording rename lineage in both `slug_rename_history` and `slug_aliases`
 * (so derived atoms/concepts/facts keep their origin restriction), and moving
 * all slug-keyed bindings and purge-tracked slug stores onto `aside`.
 */
export async function vacateTombstoneForRename(
  tx: BrainEngine,
  input: { sourceId: string; slug: string; tombstoneId: number; onMissing: () => Error; onAccessRestricted: () => Error },
): Promise<string> {
  const aside = purgedSlug(input.slug, input.tombstoneId);
  return withTrustKeep(tx, ['pages', 'facts'], async () => {
    const preimage = await tx.readPageSnapshot(input.slug, { sourceId: input.sourceId, includeDeleted: true });
    if (!preimage || preimage.page.id !== input.tombstoneId || preimage.page.deleted_at == null) throw input.onMissing();
    if (await hasExactPageAccessRestriction(tx, input.sourceId, input.slug, aside)) throw input.onAccessRestricted();
    await createPageVersion(tx, input.slug, input.sourceId, preimage);
    // origin-guard-ok: rekeys a soft-deleted tombstone only (deleted_at IS NOT NULL) and clears its origin
    const moved = await tx.executeRaw<{ id: number }>(
      'UPDATE pages SET slug = $1, source_path = NULL WHERE id = $2 AND source_id = $3 AND deleted_at IS NOT NULL RETURNING id',
      [aside, input.tombstoneId, input.sourceId],
    );
    if (moved.length !== 1) throw input.onMissing();
    await recordRenameAlias(tx, input.sourceId, input.slug, aside);
    await moveSlugBindings(tx, input.sourceId, input.slug, aside);
    await moveTombstoneSlugStores(tx, input.sourceId, input.slug, aside, input.tombstoneId);
    return aside;
  });
}
