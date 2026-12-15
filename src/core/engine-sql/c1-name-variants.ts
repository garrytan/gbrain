/**
 * C1 carry (EMBER-c1-158 row 2c-3): the name-variant reads (verbs/entity-variants.ts). Byte copies of rust-engine/main
 * 31dafce26a engine-sql/entity-reads.ts:371-466, kept in a carry-owned file; the card-candidate read (:427-447) sits in
 * c1-entity-card-rows.ts, beside the card columns it splices.
 */
import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';

export interface NameVariantCandidateQuery {
  /** Page types a candidate may have. */
  types: readonly string[];
  /** LIKE patterns a candidate's slug may match instead. */
  slugPatterns: readonly string[];
  /** ILIKE patterns; a candidate's title or slug matches at least one, and `probe_hits` counts the ones it matches. */
  probes: readonly string[];
  limit: number;
}

export interface NameVariantCandidateRow {
  slug: string;
  title: string | null;
  type: string | null;
  frontmatter: Record<string, unknown> | null;
  probe_hits: number;
}

/**
 * The name-variant candidates of one source (verbs/entity-variants.ts `resolveNameVariant`): live pages of one of
 * `types` or with a slug matching `slugPatterns`, whose title or slug matches a probe, most probe hits first, then the
 * shortest title, then by slug, at most `limit`.
 */
export async function listNameVariantCandidates(exec: LegacyUnscopedRead, sourceId: string, q: NameVariantCandidateQuery): Promise<NameVariantCandidateRow[]> {
  const limit = Math.max(0, Math.floor(q.limit));
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title, type, frontmatter,
              (SELECT count(*)::int FROM unnest(${[...q.probes]}::text[]) w WHERE pages.title ILIKE w OR pages.slug ILIKE w) AS probe_hits
         FROM pages
        WHERE deleted_at IS NULL AND source_id = ${sourceId}
          AND (type = ANY(${[...q.types]}::text[]) OR slug LIKE ANY(${[...q.slugPatterns]}::text[]))
          AND (title ILIKE ANY(${[...q.probes]}::text[]) OR slug ILIKE ANY(${[...q.probes]}::text[]))
        ORDER BY probe_hits DESC, length(title), slug COLLATE "C"
        LIMIT ${limit}`);
  return exec.executeRaw<NameVariantCandidateRow>(text, params);
}

/**
 * listNameVariantCandidates under the caller's page policy: with `excludePrivate`, a page the caller may not read
 * (`privatePagesFilterForCaller`) is never a candidate. Most probe hits first, then the shortest title, then slug in
 * byte order, at most `limit` (rank_entities' possible duplicates for a remote caller).
 */
export async function listVisibleNameVariantCandidates(exec: LegacyUnscopedRead, sourceId: string, q: NameVariantCandidateQuery,
  opts: { excludePrivate?: boolean } = {}): Promise<NameVariantCandidateRow[]> {
  const limit = Math.max(0, Math.floor(q.limit));
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title, type, frontmatter,
              (SELECT count(*)::int FROM unnest(${[...q.probes]}::text[]) w WHERE pages.title ILIKE w OR pages.slug ILIKE w) AS probe_hits
         FROM pages
        WHERE deleted_at IS NULL AND source_id = ${sourceId}
          AND (type = ANY(${[...q.types]}::text[]) OR slug LIKE ANY(${[...q.slugPatterns]}::text[]))
          AND (title ILIKE ANY(${[...q.probes]}::text[]) OR slug ILIKE ANY(${[...q.probes]}::text[]))${priv}
        ORDER BY probe_hits DESC, length(title), slug COLLATE "C"
        LIMIT ${limit}`);
  return exec.executeRaw<NameVariantCandidateRow>(text, params);
}

export interface VariantPageRow { slug: string; title: string | null; type: string | null; frontmatter: Record<string, unknown> | null }

/**
 * The live pages of the source at `slugs`, in `slugs` order (a repeated slug reads once per mention), as the
 * name-variant rows (slug, title, type, frontmatter); with `excludePrivate`, only pages the caller may read
 * (`privatePagesFilterForCaller`).
 */
export async function readVisibleVariantPages(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[],
  opts: { excludePrivate?: boolean } = {}): Promise<VariantPageRow[]> {
  if (slugs.length === 0) return [];
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT pages.slug, pages.title, pages.type, pages.frontmatter
         FROM unnest(${[...slugs]}::text[]) WITH ORDINALITY AS wanted(slug, n)
         JOIN pages ON pages.source_id = ${sourceId} AND pages.slug = wanted.slug AND pages.deleted_at IS NULL${priv}
        ORDER BY wanted.n`);
  return exec.executeRaw<VariantPageRow>(text, params);
}
