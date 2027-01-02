/**
 * The retrieval reflex's page reads (context/retrieval-reflex.ts) and the proactive brief's entity-page read
 * (context/proactive-brief.ts `entityPages`), which both ran raw SQL through `engine.executeRaw`
 * (docs/designs/RUST_REFLEX_READS.md). Each statement is the text its call site sent at efeb078093, with the
 * same parameters in the same order; the privacy predicate renders inside the engine call, in the caller's async
 * context, as it did. The call sites keep their own fallbacks.
 */
import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { privatePagesFilterForCaller, remoteReadFloorSql } from '../search/private-visibility.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';

/** Which pages a reflex read hides: none (a trusted local caller), the caller's page policy, or the remote read floor. */
export type ReflexPrivacy = 'none' | 'caller' | 'floor';

/**
 * The sources a reflex read covers (an empty list reads nothing) and its privacy. With `seen` a row also says which text
 * of the page it is; `seen` holds the revisions that the session was shown, or read or saved itself, 6 characters each.
 */
export interface ReflexScope { sourceIds: readonly string[]; privacy: ReflexPrivacy; seen?: readonly string[] }

/**
 * Which live pages `readReflexPages` returns:
 * - `names`: `lower(title)` in `titlesLc`, a slug in `exactSlugs`, or a slug LIKE one of `slugSuffixes` (`%/` and a
 *   last segment without wildcards); with a
 *   non-empty `surnamePatterns`, also a person page whose `lower(title)` is LIKE one of them. By page id.
 * - `slugs`: a slug in `slugs`; with `bodies: false` no page's text is read and `compiled_truth` is null. No set order.
 * - `cjkExact`: `lower(title)` or the slug in `norms`. No set order.
 * - `titles`: `lower(title)` in `titlesLc`. No set order.
 */
export type ReflexPageMatch =
  | { kind: 'names'; titlesLc: readonly string[]; exactSlugs: readonly string[]; slugSuffixes: readonly string[]; surnamePatterns?: readonly string[] }
  | { kind: 'slugs'; slugs: readonly string[]; bodies?: false }
  | { kind: 'cjkExact'; norms: readonly string[] }
  | { kind: 'titles'; titlesLc: readonly string[] };

/** A reflex candidate page with its bounded body prefix (`boundedBodyPrefixSql`) as `compiled_truth`. */
export interface ReflexPageRow {
  slug: string;
  source_id: string;
  title: string;
  type: string | null;
  frontmatter: Record<string, unknown> | null;
  compiled_truth: string | null;
  /** With `scope.seen`: the first 6 characters of the page's content hash and of its revision. */
  text_key?: string;
  revision_key?: string;
  /** With `scope.seen`: since one of those revisions nothing but tags changed (they are part of the content hash). */
  only_tagged?: boolean;
}

/** The three fields `ReflexScope.seen` asks for. They read stored hashes and the write journal, never a page body. */
function versionFields(seen: readonly string[] | undefined): SqlFragment {
  if (!seen) return sqlFragment``;
  const tagged = seen.length === 0 ? sqlFragment`false` : sqlFragment`EXISTS (SELECT 1 FROM page_versions s
             WHERE s.page_id = p.id AND left(s.knowledge_revision::text, 6) = ANY(${[...seen]}::text[])
               AND NOT EXISTS (
                 SELECT 1 FROM (SELECT v.archived_write_request_id AS id FROM page_versions v WHERE v.page_id = p.id AND v.id >= s.id
                                UNION ALL SELECT p.revision_write_request_id) w LEFT JOIN persistence_requests r ON r.id = w.id
                  WHERE COALESCE(r.operation, '') NOT IN ('add_tag', 'remove_tag')))`;
  return sqlFragment`, left(COALESCE(p.content_hash, p.knowledge_revision::text), 6) AS text_key,
             left(p.knowledge_revision::text, 6) AS revision_key, ${tagged} AS only_tagged`;
}

function liveReflexPage(privacy: ReflexPrivacy): SqlFragment {
  const live = sqlFragment`p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}`;
  switch (privacy) {
    case 'none': return live;
    case 'caller': return sqlFragment`${live} AND ${trustedSql(privatePagesFilterForCaller('p'))}`;
    case 'floor': return sqlFragment`${live} AND ${trustedSql(remoteReadFloorSql('p'))}`;
  }
}

/** The live pages in the scope at `slugs`, as (slug, source_id) pairs, in no set order (the alias arm's live recheck). */
export async function readReflexLiveKeys(raw: EngineRawRead, scope: ReflexScope, slugs: readonly string[]): Promise<Array<{ slug: string; source_id: string }>> {
  const live = liveReflexPage(scope.privacy);
  const sources = [...scope.sourceIds];
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug, p.source_id FROM pages p
            WHERE ${live} AND p.source_id = ANY(${sources}::text[]) AND p.slug = ANY(${[...slugs]}::text[])`);
  return raw<{ slug: string; source_id: string }>(text, params);
}

/** The live pages in the scope that `match` names, with the bounded body prefix. */
export async function readReflexPages(raw: EngineRawRead, scope: ReflexScope, match: ReflexPageMatch): Promise<ReflexPageRow[]> {
  const { text, params } = renderFragment(reflexPagesStatement(scope, match));
  return raw<ReflexPageRow>(text, params);
}

function reflexPagesStatement(scope: ReflexScope, match: ReflexPageMatch): SqlFragment {
  const live = liveReflexPage(scope.privacy);
  const prefix = trustedSql(boundedBodyPrefixSql('p'));
  const version = versionFields(scope.seen);
  const sources = [...scope.sourceIds];
  switch (match.kind) {
    case 'names': {
      const surname = match.surnamePatterns ?? [];
      // Each arm has an index of its own, so the read policy, whose tests unpack a page's whole frontmatter, runs on the
      // matches and not on every person page. The second test of an arm is the definition; the first is what the index serves.
      const suffix = sqlFragment`(regexp_replace(p.slug, '^.*/', '') = ANY(${match.slugSuffixes.map((s) => s.slice(s.lastIndexOf('/') + 1))}::text[]) AND p.slug LIKE ANY(${[...match.slugSuffixes]}::text[]))`;
      return surname.length > 0
        ? sqlFragment`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${prefix} AS compiled_truth${version}
             FROM pages p
            WHERE ${live}
              AND p.source_id = ANY(${sources}::text[])
              AND ( lower(p.title) = ANY(${[...match.titlesLc]}::text[])
                 OR p.slug = ANY(${[...match.exactSlugs]}::text[])
                 OR ${suffix}
                 OR (p.title ILIKE ANY(${[...surname]}::text[]) AND lower(p.title) LIKE ANY(${[...surname]}::text[]) AND p.type = 'person') ) ORDER BY p.id`
        : sqlFragment`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${prefix} AS compiled_truth${version}
             FROM pages p
            WHERE ${live}
              AND p.source_id = ANY(${sources}::text[])
              AND ( lower(p.title) = ANY(${[...match.titlesLc]}::text[])
             OR p.slug = ANY(${[...match.exactSlugs]}::text[])
             OR ${suffix} ) ORDER BY p.id`;
    }
    case 'slugs':
      return sqlFragment`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${match.bodies === false ? sqlFragment`NULL::text` : prefix} AS compiled_truth${version}
           FROM pages p
          WHERE ${live} AND p.source_id = ANY(${sources}::text[]) AND p.slug = ANY(${[...match.slugs]}::text[])`;
    case 'cjkExact':
      return sqlFragment`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${prefix} AS compiled_truth${version}
             FROM pages p
            WHERE ${live}
              AND p.source_id = ANY(${sources}::text[])
              AND ( lower(p.title) = ANY(${[...match.norms]}::text[]) OR p.slug = ANY(${[...match.norms]}::text[]) )`;
    case 'titles':
      return sqlFragment`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${prefix} AS compiled_truth${version}
         FROM pages p
        WHERE ${live}
          AND p.source_id = ANY(${sources}::text[])
          AND lower(p.title) = ANY(${[...match.titlesLc]}::text[])`;
  }
}
