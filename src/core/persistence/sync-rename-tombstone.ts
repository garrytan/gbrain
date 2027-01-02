import type { BrainEngine } from '../engine.ts';
import { createPageVersion } from '../page-state/versions.ts';
import { keepFactReadersWithoutPages } from '../facts/gone-page-readers.ts';
import { dropRekeyDuplicates } from '../facts/ontology-rekey.ts';
import { purgedSlug, recordRenameAlias } from '../page-state/rename-alias.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { isCodeFilePath, isImageFilePath } from '../sync.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { withTrustKeep } from './context.ts';
import { lockedPhantomTombstoneHasResidue, recordPhantomRedirectTombstone, repointLegacyPhantomDerivationInputs } from '../engine-sql/phantom-residue.ts';
import { setAsideContextFacts } from './context-facts.ts';
import { SYNC_DELETE_TOMBSTONE_OP } from './sync-delete-tombstones.ts';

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
  return `${path} was renamed onto deleted page ${slug}, which is protected by an exact page access rule or pending access coverage that cannot move onto a purge-style slug; sync held ${path} and kept the renamed source page alive rather than weakening that restriction. Remove ${slug}'s exact page access rule or pending access coverage, or rename ${path} to a different path and commit, then run gbrain sync --source ${sourceId} --no-pull.`;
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
 * Moves only tombstone-owned slug-keyed rows onto `aside` (tombstone fence
 * facts by `source_markdown_slug`, `page_aliases`, `secret_store_occurrence`
 * and `files` owned by `tombstoneId`, plus `take_proposals`, `open_loops`,
 * and `core_edit_notices`). Deliberately leaves cross-page `facts.entity_slug`
 * and `fact_withdrawals.subject` intact on `oldSlug` so live entity facts and
 * withdrawal suppression on that slug are never corrupted or resurrected.
 */
async function moveTombstoneOwnedStores(
  tx: BrainEngine,
  sourceId: string,
  oldSlug: string,
  aside: string,
  tombstoneId: number,
  oldSourcePath: string | null,
): Promise<void> {
  type Savepoint = Pick<BrainEngine, 'executeRaw'>;
  const steps: ReadonlyArray<{ table: string | readonly string[]; columns?: readonly string[]; sql?: string; params?: unknown[]; run?: (sp: Savepoint) => Promise<unknown> }> = [
    {
      table: ['op_checkpoints', 'persistence_requests'],
      sql: `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
        SELECT $5, p.id::text, jsonb_build_array(jsonb_build_object(
          'source_id', p.source_id, 'incarnation', sdr.source_incarnation::text, 'page_id', p.id,
          'slug', $3::text, 'source_path', $6::text, 'request_id', sdr.request_id::text, 'deleted_at', p.deleted_at
        ) || CASE WHEN sdr.keep_with_twin THEN jsonb_build_object('keep_with_twin', true) ELSE '{}'::jsonb END), now()
        FROM pages p
        JOIN LATERAL (
          SELECT r.source_incarnation, r.request_id, r.intent->>'keepWithTwin' = 'true' AS keep_with_twin
          FROM persistence_requests r
          WHERE r.source_id = p.source_id AND r.slug = $2 AND r.page_id = p.id
            AND r.intent IS NOT NULL AND NOT r.compacted AND r.state = 'committed'
            AND r.intent->>'kind' = 'managed_sync_delete' AND r.completed_at >= p.deleted_at
          ORDER BY r.completed_at DESC, r.sequence DESC
          LIMIT 1
        ) sdr ON true
        WHERE p.id = $4 AND p.source_id = $1 AND p.deleted_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM op_checkpoints sdt
            WHERE sdt.op = $5 AND sdt.fingerprint = p.id::text
              AND p.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz
          )
        ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
      params: [sourceId, oldSlug, aside, tombstoneId, SYNC_DELETE_TOMBSTONE_OP, oldSourcePath],
    },
    { table: 'facts', sql: 'DELETE FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $3 AND f.row_num IS NOT NULL AND EXISTS (SELECT 1 FROM facts o WHERE o.source_id = $1 AND o.source_markdown_slug = $2 AND o.row_num = f.row_num)', params: [sourceId, oldSlug, aside] },
    { table: 'facts', columns: ['dimension', 'value_hash'], run: sp => dropRekeyDuplicates(sp, sourceId, { where: 'f.source_markdown_slug = $2', entity: 'f.entity_slug', sms: '$3::text', params: [oldSlug, aside] }) },
    { table: 'facts', sql: 'UPDATE facts SET source_markdown_slug = $3 WHERE source_id = $1 AND source_markdown_slug = $2', params: [sourceId, oldSlug, aside] },
    { table: 'page_aliases', sql: 'DELETE FROM page_aliases a WHERE a.source_id = $1 AND a.slug = $3 AND EXISTS (SELECT 1 FROM page_aliases o WHERE o.source_id = $1 AND o.slug = $2 AND o.alias_norm = a.alias_norm AND o.origin = a.origin)', params: [sourceId, oldSlug, aside] },
    { table: 'page_aliases', sql: 'UPDATE page_aliases SET slug = $3 WHERE source_id = $1 AND slug = $2', params: [sourceId, oldSlug, aside] },
    { table: 'secret_store_occurrence', sql: 'UPDATE secret_store_occurrence SET slug = $3 WHERE source_id = $1 AND slug = $2 AND commit_sha IS NULL AND page_id = $4', params: [sourceId, oldSlug, aside, tombstoneId] },
    { table: 'files', sql: 'UPDATE files SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2 AND page_id = $4', params: [sourceId, oldSlug, aside, tombstoneId] },
    { table: 'take_proposals', sql: 'UPDATE take_proposals SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2', params: [sourceId, oldSlug, aside] },
    { table: 'open_loops', sql: 'UPDATE open_loops SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2', params: [sourceId, oldSlug, aside] },
    { table: 'core_edit_notices', sql: 'UPDATE core_edit_notices SET slug = $3 WHERE source_id = $1 AND slug = $2 AND (page_id IS NULL OR page_id = $4)', params: [sourceId, oldSlug, aside, tombstoneId] },
    {
      table: ['pages', 'links'],
      columns: ['links_extracted_at'],
      sql: `WITH refs AS (
        SELECT p.id FROM pages p
        WHERE p.deleted_at IS NULL AND p.id <> $1 AND p.links_extracted_at IS NOT NULL
          AND (
            EXISTS (SELECT 1 FROM links l WHERE l.to_page_id = $1 AND l.from_page_id = p.id)
            OR EXISTS (SELECT 1 FROM links l WHERE (l.to_page_id = $1 OR l.from_page_id = $1) AND l.origin_page_id = p.id)
          )
        ORDER BY p.id
        FOR NO KEY UPDATE
      )
      UPDATE pages SET links_extracted_at = NULL FROM refs WHERE pages.id = refs.id`,
      params: [tombstoneId],
    },
    {
      table: ['page_mention_state', 'links'],
      columns: ['mention_revision'],
      sql: `WITH refs AS (
        SELECT s.page_id FROM page_mention_state s
        JOIN pages p ON p.id = s.page_id
        WHERE p.deleted_at IS NULL AND p.id <> $1 AND s.mention_revision IS NOT NULL
          AND EXISTS (SELECT 1 FROM links l WHERE l.to_page_id = $1 AND l.from_page_id = s.page_id AND l.link_source = 'mentions')
        ORDER BY s.page_id
        FOR NO KEY UPDATE OF s
      )
      UPDATE page_mention_state SET mention_revision = NULL FROM refs WHERE page_mention_state.page_id = refs.page_id`,
      params: [tombstoneId],
    },
  ];
  for (const step of steps) {
    try {
      await tx.transaction(savepoint => step.run ? step.run(savepoint) : savepoint.executeRaw(step.sql!, step.params!));
    } catch (error) {
      rethrowCapabilityRefusal(error);
      const missingCol = step.columns && isMissingSchemaObject(error, 'column', [...step.columns]);
      if (!isMissingSchemaObject(error, 'table', Array.isArray(step.table) ? [...step.table] : step.table) && !missingCol) throw error;
    }
  }
}

/**
 * Moves a soft-deleted destination tombstone out of `slug` onto its purge-style
 * slug (`<slug>~purged-<id>`) inside the rename publication transaction,
 * refusing fail-closed if an exact page access rule or exact pending coverage
 * protects `slug` (re-checked after `UPDATE pages` holds `FOR SHARE` on
 * `access_policy_state`), recording its preimage version, clearing
 * `source_path`, recording rename lineage in `slug_rename_history` and
 * `slug_aliases`, and moving only tombstone-owned slug stores onto `aside`.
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
    let keepPhantomMarker = false;
    if (!input.slug.includes('/')) {
      await repointLegacyPhantomDerivationInputs(tx, input.tombstoneId);
      keepPhantomMarker = await lockedPhantomTombstoneHasResidue(tx, input.tombstoneId, input.sourceId);
    }
    const moved = await tx.executeRaw<{ id: number; prev_rules: string[] | null; next_rules: string[] | null }>(
      // origin-guard-ok: rekeys a soft-deleted tombstone only (deleted_at IS NOT NULL) and clears its origin
      `WITH prev AS (SELECT id, COALESCE(folder_rule_ids, ARRAY[]::text[]) AS prev_rules FROM pages WHERE id = $2 AND source_id = $3 AND deleted_at IS NOT NULL FOR UPDATE)
       UPDATE pages SET slug = $1, source_path = NULL FROM prev WHERE pages.id = prev.id AND pages.source_id = $3 AND pages.deleted_at IS NOT NULL
       RETURNING pages.id, prev.prev_rules, COALESCE(pages.folder_rule_ids, ARRAY[]::text[]) AS next_rules`,
      [aside, input.tombstoneId, input.sourceId],
    );
    if (moved.length !== 1) throw input.onMissing();
    const nextRules = new Set(moved[0]!.next_rules ?? []);
    if ((moved[0]!.prev_rules ?? []).some(rule => !nextRules.has(rule))) throw input.onAccessRestricted();
    if (await hasExactPageAccessRestriction(tx, input.sourceId, input.slug, aside)) throw input.onAccessRestricted();
    // A fact may name the slug only in its own columns, where the next page to hold it would answer. Asked after the move, so an access rule saved meanwhile is seen first.
    await keepFactReadersWithoutPages(tx, { ids: [input.tombstoneId], retiredKey: `${input.sourceId}:${aside}`, formerSlug: input.slug });
    if (keepPhantomMarker) await recordPhantomRedirectTombstone(tx, input.tombstoneId, input.sourceId, aside);
    await setAsideContextFacts(tx, input.sourceId, input.slug, aside);
    await recordRenameAlias(tx, input.sourceId, input.slug, aside);
    await moveTombstoneOwnedStores(tx, input.sourceId, input.slug, aside, input.tombstoneId, preimage.page.source_path ?? null);
    return aside;
  });
}
