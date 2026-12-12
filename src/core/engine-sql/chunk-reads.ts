
import { SAFE_FENCE_CHUNKER_VERSION, chunkGenerationFilter, chunkVisibleFilter, requiresSafeChunks, safeChunksFilter, servedTextProjectionFilter } from '../search/safe-chunks.ts';
import { RETIRED_ATOMS_EXCLUDE_PREFIX } from '../search/source-boost.ts';
import type { PageReadScope } from '../types.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { readFilter, rows } from './search-reads.ts';
import type { CodeReadScope } from '../code-intel/read-scope.ts';
import type { SqlExecutor } from './executor.ts';

/** The search filters `hasUnsealedPages` reads beside the page read scope. */
export type UnsealedPageScope = PageReadScope & { types?: string[]; excludeSlugPrefixes?: string[] };

/**
 * Whether a live page in scope is below the safe-chunk fence (search's remote safe-index notice): the same page
 * filters the search applied (`pageReadFilter`, the type list, the hard-excluded slug prefixes). The predicate is the
 * plain range `chunker_version < N`, not the COALESCE form of the read legs, so it matches the partial
 * `pages_safe_chunk_pending_idx`. `sourceIds: []` names no source and matches nothing.
 */
export async function hasUnsealedPages(exec: LegacyUnscopedRead, scope: UnsealedPageScope): Promise<boolean> {
  if (scope.sourceIds?.length === 0 || !Number.isFinite(SAFE_FENCE_CHUNKER_VERSION)) return false;
  const { types, excludeSlugPrefixes = [], ...policy } = scope;
  const typed = types ? sqlFragment` AND p.type = ANY(${types}::text[])` : sqlFragment``;
  const kept = excludeSlugPrefixes.reduce<SqlFragment>((acc, prefix) => (
    prefix === RETIRED_ATOMS_EXCLUDE_PREFIX
      ? sqlFragment`${acc} AND NOT (starts_with(p.slug, 'atoms/') AND strpos(p.slug, '/_') > 0)`
      : sqlFragment`${acc} AND LEFT(p.slug, LENGTH(${prefix}::text)) <> ${prefix}`
  ), sqlFragment``);
  return (await rows<{ one: number }>(exec,
    sqlFragment`SELECT 1 AS one FROM pages p
       WHERE ${readFilter('p', policy, true)}${typed}${kept}
         AND p.chunker_version < ${trustedSql(`${SAFE_FENCE_CHUNKER_VERSION}`)} LIMIT 1`,
  )).length > 0;
}

/** One frozen hit: a page by source and slug, a chunk id (0 for its first chunk), and its input position. */
export interface FrozenHitKey { source_id: string; slug: string; chunk_id: number; ord: number }
export interface FrozenHitRow {
  ord: number; page_id: number; slug: string; source_id: string; title: string | null; type: string;
  effective_date: Date | string | null; effective_date_source: string | null;
  chunk_id: number | null; chunk_index: number | null; chunk_text: string | null; chunk_source: string | null;
}

/** The visible, served row for each frozen evidence hit; callers restore input order from `ord`. */
export async function resolveFrozenHits(exec: LegacyUnscopedRead, hits: FrozenHitKey[], scope: PageReadScope, manifest: boolean): Promise<FrozenHitRow[]> {
  if (hits.length === 0) return [];
  const safe = requiresSafeChunks(scope) ? sqlFragment`AND ${trustedSql(safeChunksFilter('p'))}` : sqlFragment``;
  return rows<FrozenHitRow>(exec,
    sqlFragment`SELECT h.ord, p.id AS page_id, p.slug, p.source_id, p.title, p.type,
            p.effective_date, p.effective_date_source,
            cc.id AS chunk_id, cc.chunk_index, cc.chunk_text, cc.chunk_source
       FROM unnest(${hits.map(h => h.source_id)}::text[], ${hits.map(h => h.slug)}::text[], ${hits.map(h => h.chunk_id)}::int[], ${hits.map(h => h.ord)}::int[]) AS h(source_id, slug, chunk_id, ord)
       JOIN pages p ON p.source_id = h.source_id AND p.slug = h.slug
       LEFT JOIN content_chunks cc ON cc.page_id = p.id AND ${trustedSql(chunkGenerationFilter('p', 'cc', manifest))}
            AND CASE WHEN h.chunk_id > 0 THEN cc.id = h.chunk_id ELSE cc.chunk_index = 0 END
      WHERE ${readFilter('p', scope, true)} AND ${trustedSql(servedTextProjectionFilter('p'))} ${safe}`,
  );
}

/** `codeReadFilter(params, scope)` (code-intel/read-scope.ts) as a fragment: the source clause is bound. */
function codeFilter(scope: CodeReadScope): SqlFragment {
  const policy = scope.allSources && scope.sourceIds === undefined ? { ...scope, sourceId: undefined } : scope;
  const none = trustedSql(scope.sourceIds?.length === 0 ? 'FALSE' : 'TRUE');
  const safe = requiresSafeChunks(scope) ? sqlFragment` AND ${trustedSql(safeChunksFilter('p'))}` : sqlFragment``;
  return sqlFragment`${readFilter('p', policy, true)} AND ${none} AND ${trustedSql(servedTextProjectionFilter('p'))}${safe}`;
}

/**
 * The distinct qualified symbol names on served live pages of `sourceId`, in name order (the SQL engine's text order), at most `limit`: names whose
 * bare or qualified name equals `symbol` (`exact`), or whose qualified name contains it (ILIKE, unescaped) (`contains`)
 * (the recursive code walk's disambiguation).
 */
export async function listQualifiedSymbolNames(
  exec: LegacyUnscopedRead, sourceId: string, symbol: string, opts: { match: 'exact' | 'contains'; limit: number },
): Promise<string[]> {
  const where = opts.match === 'exact'
    ? sqlFragment`AND (symbol_name = ${symbol} OR symbol_name_qualified = ${symbol})`
    : sqlFragment`AND symbol_name_qualified ILIKE ${`%${symbol}%`}`;
  const found = await rows<{ symbol_name_qualified: string }>(exec,
    // Master's text had no ORDER BY; the order is the SQL engine's own text order (PGLite sorts bytes, Postgres its collation), the Rust store sorts bytes.
    // chunk-visibility-ok: the served projection filter of codeReadFilter is master's visibility test here
    sqlFragment`SELECT DISTINCT symbol_name_qualified
         FROM content_chunks
         JOIN pages p ON p.id = content_chunks.page_id
        WHERE p.source_id = ${sourceId} AND ${codeFilter({})}
          AND symbol_name_qualified IS NOT NULL
          ${where}
        ORDER BY symbol_name_qualified
        LIMIT ${opts.limit}`,
  );
  return found.map(r => r.symbol_name_qualified);
}

/**
 * The distinct languages of the chunks of served live pages of `sourceId` that define `qualified`, in byte order
 * (the recursive code walk's language gate). Not only code pages: a namesake in any served page counts.
 */
export async function listSymbolLanguages(exec: LegacyUnscopedRead, sourceId: string, qualified: string): Promise<string[]> {
  const found = await rows<{ language: string }>(exec,
    // Byte order (COLLATE "C"), as PGLite and the Rust store sort; master's text had no ORDER BY (its caller only asks
    // whether some language is supported, so the order never changed an answer).
    // chunk-visibility-ok: the served projection filter of codeReadFilter is master's visibility test here
    sqlFragment`SELECT DISTINCT content_chunks.language COLLATE "C" AS language
         FROM content_chunks
         JOIN pages p ON p.id = content_chunks.page_id
        WHERE p.source_id = ${sourceId} AND ${codeFilter({})}
          AND content_chunks.symbol_name_qualified = ${qualified}
          AND content_chunks.language IS NOT NULL
        ORDER BY language`,
  );
  return found.map(r => r.language);
}

/**
 * Which of the chunks `chunkIds` are written in one of `languages`, in id order (the walk keeps only edges whose origin
 * chunk is in a supported language). Any stored chunk row, as master's read: the edges named them.
 */
export async function listSupportedChunkIds(exec: LegacyUnscopedRead, chunkIds: readonly number[], languages: readonly string[]): Promise<number[]> {
  if (chunkIds.length === 0 || languages.length === 0) return [];
  const found = await rows<{ id: number | string }>(exec,
    // chunk-visibility-ok: reads the language of chunk ids an edge read already returned, as master did
    sqlFragment`SELECT id FROM content_chunks WHERE id = ANY(${[...chunkIds]}::int[]) AND language = ANY(${[...languages]}::text[]) ORDER BY id`,
  );
  return found.map(r => Number(r.id));
}

/** How many chunk ids a symbol lookup returns at most (the two-pass walk's anchor and edge-target caps). */
export const SYMBOL_CHUNK_LOOKUP_LIMIT = 50;

/**
 * The two-pass walk's symbol chunk lookups (search/two-pass.ts): `near_symbol` reads the chunks defining the one
 * near-symbol name, `edge_targets` the chunks defining any unresolved edge target; each on pages of `sourceId` when one
 * is named, at most 50. Master's statements had no ORDER BY, so past the limit the plan chose the rows. These order by
 * the page's source and slug in byte order, then the chunk's index, then its id: the same rows in the same order on
 * every engine (the Rust store sorts the same key).
 */
export async function listSymbolChunkIds(
  exec: LegacyUnscopedRead, lookup: 'near_symbol' | 'edge_targets', symbols: readonly string[], sourceId?: string,
): Promise<number[]> {
  if (symbols.length === 0) return [];
  const names = lookup === 'near_symbol' ? [symbols[0]!] : [...symbols];
  const found = await rows<{ id: number | string }>(exec, sourceId
    // chunk-visibility-ok: code symbol anchors and targets: code pages are never segmented (chooseBodyStorage)
    ? sqlFragment`SELECT cc.id FROM content_chunks cc
         JOIN pages p ON p.id = cc.page_id
        WHERE cc.symbol_name_qualified = ANY(${names}::text[]) AND p.source_id = ${sourceId}
        ORDER BY p.source_id COLLATE "C", p.slug COLLATE "C", cc.chunk_index, cc.id
        LIMIT ${SYMBOL_CHUNK_LOOKUP_LIMIT}`
    // chunk-visibility-ok: code symbol anchors and targets: code pages are never segmented (chooseBodyStorage)
    : sqlFragment`SELECT cc.id FROM content_chunks cc
         JOIN pages p ON p.id = cc.page_id
        WHERE cc.symbol_name_qualified = ANY(${names}::text[])
        ORDER BY p.source_id COLLATE "C", p.slug COLLATE "C", cc.chunk_index, cc.id
        LIMIT ${SYMBOL_CHUNK_LOOKUP_LIMIT}`,
  );
  return found.map(r => Number(r.id));
}

/** One chunk the structural walk added, with its page (search/two-pass.ts hydrateChunks). */
export interface WalkChunkRow {
  slug: string; page_id: number; title: string; type: string; source_id: string;
  chunk_id: number; chunk_index: number; chunk_text: string; chunk_source: string;
}

/**
 * The visible chunks among `chunkIds` and their pages (the structural walk's hydration), in `chunkIds` order: the
 * walk's order, so search results with tied scores keep it on every engine. Master's statement, with no ORDER BY
 * (the rows are put in input order here); an absent or invisible chunk returns no row.
 */
export async function listWalkChunkRows(exec: LegacyUnscopedRead, chunkIds: readonly number[]): Promise<WalkChunkRow[]> {
  if (chunkIds.length === 0) return [];
  const found = await rows<WalkChunkRow>(exec,
    // chunk-visibility-ok: chunkVisibleFilter is this read's visibility test, as master's hydrateChunks had it
    sqlFragment`SELECT p.slug, p.id as page_id, p.title, p.type, p.source_id,
            cc.id as chunk_id, cc.chunk_index, cc.chunk_text, cc.chunk_source
       FROM content_chunks cc
       JOIN pages p ON p.id = cc.page_id
       WHERE cc.id = ANY(${[...chunkIds]}::int[]) AND ${trustedSql(chunkVisibleFilter('p', 'cc'))}`,
  );
  const at = new Map(chunkIds.map((id, i) => [Number(id), i] as const));
  return found.map(r => ({ ...r, page_id: Number(r.page_id), chunk_id: Number(r.chunk_id), chunk_index: Number(r.chunk_index) }))
    .sort((a, b) => (at.get(a.chunk_id) ?? 0) - (at.get(b.chunk_id) ?? 0));
}

/** One withdrawal key: a subject slug (`*` for every page) and the LIKE patterns a chunk's lowered text must all match. */
export interface WithdrawalChunkKey { subject: string; patterns: string[] }

export interface WithdrawalChunkRow { id: number; page_id: number; slug: string; chunk_text: string }

/**
 * Chunks of `sourceId` after chunk id `after`, in id order, at most `limit`, on pages named in `subjects` (every page
 * when null) whose lowered text matches every pattern of some key for the page (withdrawal discovery).
 */
export async function listWithdrawalChunks(
  exec: LegacyUnscopedRead, sourceId: string, keys: WithdrawalChunkKey[], opts: { after: number; limit: number; subjects: string[] | null },
): Promise<WithdrawalChunkRow[]> {
  const keyText = JSON.stringify(keys.map(k => ({ subject: k.subject, patterns: k.patterns })));
  return rows<WithdrawalChunkRow>(exec,
    // chunk-visibility-ok: withdrawal strikes the claim from every stored chunk row, any generation
    sqlFragment`SELECT c.id,c.page_id,p.slug,c.chunk_text FROM content_chunks c JOIN pages p ON p.id=c.page_id
        WHERE p.source_id=${sourceId} AND c.id>${opts.after} AND (${opts.subjects}::text[] IS NULL OR p.slug=ANY(${opts.subjects}::text[]))
          AND EXISTS (SELECT 1 FROM jsonb_to_recordset(${keyText}::text::jsonb) k(subject text,patterns text[])
            WHERE (k.subject='*' OR k.subject=p.slug) AND lower(c.chunk_text) LIKE ALL(k.patterns))
        ORDER BY c.id LIMIT ${opts.limit}`);
}

/** Deletes every chunk of the pages with these ids; seals nothing (withdrawal). */
export async function deleteChunksForPages(exec: SqlExecutor, pageIds: readonly number[]): Promise<void> {
  await exec.executeRaw('DELETE FROM content_chunks WHERE page_id=ANY($1::integer[])', [[...pageIds]]);
}
