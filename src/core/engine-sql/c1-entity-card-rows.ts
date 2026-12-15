/**
 * C1 carry (EMBER-c1-152 row 2): the entity card's candidate read (verbs/entity-card.ts selectEntityCandidates). A byte
 * copy of rust-engine/main 31dafce26a engine-sql/entity-reads.ts EntityCardRow, EntityCardMatch,
 * ENTITY_CARD_COLUMNS_SQL and readEntityCardRows, kept in a carry-owned file.
 */
import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';

/** One entity-card candidate row: the columns the card's tie-break and synopsis read. */
export interface EntityCardRow {
  slug: string;
  source_id: string;
  title: string;
  type: string | null;
  frontmatter: Record<string, unknown> | null;
  /** The bounded body prefix (`boundedBodyPrefixSql`), not the whole body. */
  compiled_truth: string | null;
  updated_at: Date | string | null;
  last_retrieved_at: Date | string | null;
}

/**
 * Which live pages of the source an entity-card read returns: the name arm (`lower(title)` equal to `titleLc`, a slug
 * in `slugs`, or a slug matching the LIKE pattern `slugLike`), or the hydrate arm (a slug in `slugs`).
 */
export type EntityCardMatch = { titleLc: string; slugs: readonly string[]; slugLike: string } | { slugs: readonly string[] };

export const ENTITY_CARD_COLUMNS_SQL = `slug, source_id, title, type, frontmatter, ${boundedBodyPrefixSql('pages')} AS compiled_truth, updated_at,
              GREATEST(last_retrieved_at, (SELECT r.last_retrieved_at FROM page_retrievals r WHERE r.page_id = pages.id)) AS last_retrieved_at`;

/** The entity card's candidate rows for `match`; `excludePrivate` applies the caller's page policy over `pages`. */
export async function readEntityCardRows(exec: LegacyUnscopedRead, sourceId: string, match: EntityCardMatch,
  opts: { excludePrivate?: boolean } = {}): Promise<EntityCardRow[]> {
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const cols = trustedSql(ENTITY_CARD_COLUMNS_SQL);
  const { text, params } = 'titleLc' in match
    ? renderFragment(sqlFragment`SELECT ${cols}
         FROM pages
        WHERE deleted_at IS NULL
          AND source_id = ${sourceId}
          AND ( lower(title) = ${match.titleLc}
             OR slug = ANY(${[...match.slugs]}::text[])
             OR slug LIKE ${match.slugLike} )${priv}`)
    : renderFragment(sqlFragment`SELECT ${cols}
           FROM pages
          WHERE deleted_at IS NULL AND source_id = ${sourceId} AND slug = ANY(${[...match.slugs]}::text[])${priv}`);
  return exec.executeRaw<EntityCardRow>(text, params);
}
