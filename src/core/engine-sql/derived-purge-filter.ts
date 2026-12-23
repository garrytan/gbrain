/**
 * #13501: Retention vs. explicit-purge boundary for derived pages (hide-and-hold).
 *
 * - Automatic 72h retention purges cascade only to restatements (`atom` / `event`)
 *   and `synthesize_concepts%` concepts, never hiding or deleting standalone entity,
 *   pattern, note, or saved-answer pages.
 * - Explicit `delete_page --purge` hides every derived page (same as base), and
 *   non-restatement pages are held out of automatic 72h expiry (`readRederiveHeldPages`)
 *   so they are never deleted behind the user's back. The purge receipt names every
 *   held page plainly, states that nobody can read them, and gives preview-first
 *   commands to permanently delete or restore each one.
 */
import type { BrainEngine } from '../engine.ts';

/** Pure restatement page types that derive directly from one source page. */
export const RESTATEMENT_PAGE_SQL = (alias: string): string =>
  `(${alias}.type IN ('atom', 'event'))`;

/** Synthesized concept pages created by `synthesize_concepts`. */
export const SYNTHESIZED_CONCEPT_SQL = (alias: string): string =>
  `(${alias}.type = 'concept' AND COALESCE(${alias}.frontmatter->>'synthesized_by', '') LIKE 'synthesize_concepts%')`;

/** Pages an automatic retention purge is allowed to hide via derivation cascade. */
export const RETENTION_CASCADE_PAGE_SQL = (alias: string): string =>
  `(${RESTATEMENT_PAGE_SQL(alias)} OR ${SYNTHESIZED_CONCEPT_SQL(alias)})`;

/**
 * #9653 + #13501: tombstones the automatic 72h purges keep indefinitely:
 * - any concept hidden only because an input was purged (`marked_at = deleted_at`), AND
 * - any non-restatement page (`type NOT IN ('atom', 'event')`) hidden only because an
 *   input was purged (`retention purge%`, legacy `page purge%`, or `explicit page purge%`).
 * Atoms/chronicle events and pages a person or sync deleted expire on time; an explicit
 * `delete_page --purge` or consented operator purge removes a held page.
 */
export async function readRederiveHeldPages(engine: Pick<BrainEngine, 'executeRaw'>): Promise<number[]> {
  const rows = await engine.executeRaw<{ id: number | string }>(
    `SELECT p.id FROM pages p
      WHERE p.deleted_at IS NOT NULL
        AND p.type NOT IN ('atom', 'event')
        AND EXISTS (
          SELECT 1 FROM needs_rederive n
           WHERE n.derived_table = 'pages'
             AND n.derived_id = p.id::text
             AND n.marked_at = p.deleted_at
             AND (
               p.type = 'concept'
               OR n.reason LIKE 'retention purge%'
               OR n.reason LIKE 'page purge%'
               OR n.reason LIKE 'explicit page purge%'
             )
        )`,
  );
  return rows.map(row => Number(row.id));
}

export interface HeldDerivedPage {
  id: number;
  source_id: string;
  slug: string;
  type: string;
  soft_deleted: boolean;
  delete_preview_command: string;
  delete_command: string;
  restore_preview_command: string;
  restore_apply_command: string;
}

export interface HeldDerivedPagesNotice {
  summary: string;
  readable: false;
  auto_deleted_after_72h: false;
  count: number;
  pages: Array<Omit<HeldDerivedPage, 'id'>>;
}

function shellArg(value: string): string {
  return /^[A-Za-z0-9_./:@+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

function sourceFlag(sourceId: string, flag: '--source-id' | '--source'): string {
  return ` ${flag} ${shellArg(sourceId)}`;
}

/**
 * Read non-restatement derived pages hidden by an explicit purge so the receipt
 * can name each one plainly alongside preview-first delete and restore commands.
 */
export async function readHeldDerivedPages(
  tx: Pick<BrainEngine, 'executeRaw'>,
  pageIds: readonly number[],
): Promise<HeldDerivedPage[]> {
  const unique = [...new Set(pageIds.filter(id => Number.isInteger(id) && id > 0))];
  if (!unique.length) return [];
  const rows = await tx.executeRaw<{
    id: number | string;
    source_id: string;
    slug: string;
    type: string;
    soft_deleted: boolean;
  }>(
    `SELECT p.id, p.source_id, p.slug, p.type, (p.deleted_at IS NOT NULL) AS soft_deleted
       FROM pages p
       JOIN needs_rederive nr
         ON nr.derived_table = 'pages'
        AND nr.derived_id = p.id::text
      WHERE p.id = ANY($1::int[])
        AND p.type NOT IN ('atom', 'event')
        AND NOT (p.type = 'concept' AND COALESCE(p.frontmatter->>'synthesized_by', '') LIKE 'synthesize_concepts%')
        AND (p.deleted_at IS NULL OR p.deleted_at = nr.marked_at)
      ORDER BY p.source_id ASC, p.slug ASC`,
    [unique],
  );
  return rows.map(row => {
    const slugArg = shellArg(row.slug);
    const deleteScope = sourceFlag(row.source_id, '--source-id');
    const repairScope = sourceFlag(row.source_id, '--source');
    const previewRestore = `gbrain repair hidden-derived-pages${repairScope} --slug ${slugArg}`;
    return {
      id: Number(row.id),
      source_id: row.source_id,
      slug: row.slug,
      type: row.type,
      soft_deleted: row.soft_deleted === true,
      delete_preview_command: `gbrain delete ${slugArg} --purge${deleteScope} --dry-run`,
      delete_command: `gbrain delete ${slugArg} --purge${deleteScope} --force`,
      restore_preview_command: previewRestore,
      restore_apply_command: `${previewRestore} --apply --expect <preview_hash>`,
    };
  });
}

/** Build the plain explicit-purge receipt notice for held derived pages. */
export function formatHeldDerivedPagesNotice(pages: readonly HeldDerivedPage[]): HeldDerivedPagesNotice | null {
  if (!pages.length) return null;
  const list = pages.map(p => (p.source_id === 'default' ? p.slug : `${p.source_id}:${p.slug}`)).join(', ');
  return {
    summary: `${pages.length} derived page(s) were hidden because they were derived from the purged page and may still hold purged text (${list}). Nobody can read them (blocked from get_page, search, exports, include_deleted, and model steps), and automatic 72h retention purges will not delete them on their own. Preview before deleting a page for good or bringing one back.`,
    readable: false,
    auto_deleted_after_72h: false,
    count: pages.length,
    pages: pages.map(({ id: _id, ...rest }) => rest),
  };
}
