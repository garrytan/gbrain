/**
 * gskills G8: the read behind `known_names` (src/core/ops/known-names.ts), a
 * statement builder the op runs through `executeRaw`.
 *
 * One row per person-like page in scope: its title, the `aliases` value of its
 * current frontmatter as written, its X handle fields and its page_aliases
 * rows (`COALESCE(alias_text, alias_norm)`: rows written before v206 carry only
 * the normalized form). A page is in scope when it is live in an unarchived
 * source, its type passes the type filter, no purge holds it for
 * re-derivation, and (for an untrusted caller) the caller's read policy
 * admits it. Retired pages (merged into another, superseded, an alias page)
 * stay in, marked `retired`: their names are former names of a person.
 */
import { renderFragment } from './fragment.ts';
import { entityTypePredicateSql, type EntityTypeFilter } from '../schema-pack/entity-types.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import { HANDLE_FRONTMATTER_KEYS } from '../mentions/handle-keys.ts';
import type { PageReadScope } from '../types.ts';
import type { ScopedRead } from './brands.ts';

export interface KnownNamesStatementOpts {
  /** Every returned page stays inside these sources. */
  sourceIds: string[];
  types: EntityTypeFilter;
  /** An untrusted caller's read policy (pageReadFilter); undefined for the trusted local CLI. */
  policy?: PageReadScope;
}

export interface KnownNamesRow {
  slug: string;
  source_id: string;
  title: string | null;
  fm_aliases: unknown;
  handles: unknown;
  retired: boolean;
  aliases: unknown;
}

/** BrainEngine#listKnownNames: the one statement below, run on the caller's scoped read. */
export async function listKnownNames(exec: ScopedRead, opts: KnownNamesStatementOpts): Promise<KnownNamesRow[]> {
  const { text, params } = knownNamesStatement(opts);
  return (await exec.query<KnownNamesRow>(text, params)).rows;
}

export function knownNamesStatement(opts: KnownNamesStatementOpts): { text: string; params: unknown[] } {
  if (opts.sourceIds.length === 0) throw new Error('knownNamesStatement: sourceIds must name at least one source');
  const typeFilter = renderFragment(entityTypePredicateSql('p', opts.types));
  const params: unknown[] = [...typeFilter.params];
  const policy = pageReadFilter('p', { ...(opts.policy ?? {}), sourceIds: opts.sourceIds, sourceId: undefined }, params, true);
  const handleArray = `jsonb_build_array(${HANDLE_FRONTMATTER_KEYS.map(k => `p.frontmatter->>'${k}'`).join(', ')})`;
  const text = `SELECT p.slug, p.source_id, p.title,
       p.frontmatter->'aliases' AS fm_aliases,
       ${handleArray} AS handles,
       ${retiredPageSql('p')} AS retired,
       COALESCE((SELECT jsonb_agg(COALESCE(pa.alias_text, pa.alias_norm)) FROM page_aliases pa
                  WHERE pa.source_id = p.source_id AND pa.slug = p.slug), '[]'::jsonb) AS aliases
  FROM pages p
 WHERE ${policy}
   AND ${typeFilter.text}
   AND ${rederiveHiddenSql('pages', 'p')}`;
  return { text, params };
}
