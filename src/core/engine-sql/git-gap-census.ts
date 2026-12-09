/**
 * The reads of the Git-gap census (commands/sources-git-gap.ts censusGitGap, countRowsWithoutFile, countSourceRows),
 * as typed members: PGLite and Postgres send the same statements as before, byte for byte (pinned in
 * test/engine-sql-caller-raw-sql-pins.test.ts), and a Rust brain answers from its store records
 * (rust/docs/store/git-gap-census.md).
 */
import type { BrainEngine } from '../engine.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { privacyPartSql } from '../search/private-visibility.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** The source row the census starts from: its checkout root and incarnation. */
export interface GitGapSourceRow { local_path: string | null; incarnation: string }

/** One page row the census classifies (sources-git-gap.ts `Key`). */
export interface GitGapPageRow {
  id: string; slug: string; source_id: string; source_path: string | null; source_path_bytes: number | string | null; source_uri: string | null;
  withheld_source_path: string | null; type: string; frontmatter: unknown; database_only_reason: string | null; segmented: boolean;
  revision: string; lineage_private: boolean;
}

/** Which pages one batch reads: the next page ids after `after`, or exactly `ids` (the --newest scan). */
export type GitGapBatch = { after: string } | { ids: readonly string[] };

/** The optional paired count preserves the scalar default while reporting pages hidden by needs_rederive. */
export interface GitGapLiveCountOptions { includeRederiveHidden: true }
export interface GitGapLiveCount { n: number; hidden: number }

/** The census's batch size (sources-git-gap.ts BATCH). */
export const GIT_GAP_BATCH = 256;

const query = <T>(tx: Raw, fragment: ReturnType<typeof sqlFragment>) => {
  const { text, params } = renderFragment(fragment);
  return tx.executeRaw<T>(text, params);
};

const count = async (tx: Raw, fragment: ReturnType<typeof sqlFragment>) => Number((await query<{ n: number }>(tx, fragment))[0]?.n ?? 0);

/** The source's checkout root and incarnation, or null for an unknown source. */
export async function readGitGapSourceRow(tx: Raw, sourceId: string): Promise<GitGapSourceRow | null> {
  return (await query<GitGapSourceRow>(tx, sqlFragment`SELECT local_path, incarnation::text AS incarnation FROM sources WHERE id=${sourceId}`))[0] ?? null;
}

/** The source's live (not soft-deleted) pages. */
export function countGitGapLivePages(tx: Raw, sourceId: string): Promise<number>;
export function countGitGapLivePages(tx: Raw, sourceId: string, opts: GitGapLiveCountOptions): Promise<GitGapLiveCount>;
export function countGitGapLivePages(tx: Raw, sourceId: string, opts?: GitGapLiveCountOptions): Promise<number | GitGapLiveCount> {
  return opts?.includeRederiveHidden
    ? query<GitGapLiveCount>(tx, sqlFragment`SELECT count(*) FILTER (WHERE ${trustedSql(rederiveHiddenSql('pages', 'pages'))})::int AS n,
      count(*) FILTER (WHERE NOT (${trustedSql(rederiveHiddenSql('pages', 'pages'))}))::int AS hidden
      FROM pages WHERE source_id=${sourceId} AND deleted_at IS NULL`).then(rows => ({ n: Number(rows[0]?.n ?? 0), hidden: Number(rows[0]?.hidden ?? 0) }))
    : count(tx, sqlFragment`SELECT count(*)::int AS n FROM pages WHERE source_id=${sourceId} AND deleted_at IS NULL`);
}

/** Makes the caller's open transaction read-only, as the census reads run (`SET TRANSACTION READ ONLY`). */
export async function markTransactionReadOnly(tx: Raw): Promise<void> {
  await tx.executeRaw('SET TRANSACTION READ ONLY');
}

/** The `limit` most recently updated live pages of the source (ids, and update times to the second in UTC), newest first. */
export function listGitGapNewestPages(tx: Raw, sourceId: string, limit: number): Promise<Array<{ id: string; updated_at: string }>> {
  return query<{ id: string; updated_at: string }>(tx, sqlFragment`SELECT id::text, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
    FROM pages WHERE source_id=${sourceId} AND deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))} ORDER BY updated_at DESC, id DESC LIMIT ${limit}`);
}

/** The source's fenced facts on a live page that is not one of `pageIds`. */
export function countGitGapUnreadFacts(tx: Raw, sourceId: string, pageIds: readonly string[]): Promise<number> {
  return count(tx, sqlFragment`SELECT count(*)::int AS n FROM facts f
    JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}
    WHERE f.source_id=${sourceId} AND f.row_num IS NOT NULL AND NOT (p.id = ANY(${[...pageIds]}::bigint[]))`);
}

/**
 * One batch of the source's live pages by page id, at most GIT_GAP_BATCH, with the census key fields and whether the
 * privacy part (privacyPartSql, with the brain's honor-aliases setting) hides the page.
 */
export function readGitGapPageBatch(tx: Raw, sourceId: string, batch: GitGapBatch): Promise<GitGapPageRow[]> {
  const page = 'ids' in batch ? sqlFragment`pages.id = ANY(${[...batch.ids]}::bigint[])` : sqlFragment`pages.id > ${batch.after}::bigint`;
  const { text, params } = renderFragment(sqlFragment`SELECT id::text, slug, source_id, source_path, octet_length(source_path) AS source_path_bytes, source_uri, withheld_source_path, type, frontmatter,
          database_only_reason, body_storage='segmented' AS segmented, knowledge_revision::text AS revision, NOT ${trustedSql(privacyPartSql('pages'))} AS lineage_private
        FROM pages WHERE source_id=${sourceId} AND deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))} AND ${page} ORDER BY pages.id LIMIT 256`);
  return tx.executeRaw<GitGapPageRow>(text, params);
}

/** The source's fenced facts on the pages at `slugs`. */
export function countGitGapFactsOnPages(tx: Raw, sourceId: string, slugs: readonly string[]): Promise<number> {
  return count(tx, sqlFragment`SELECT count(*)::int AS n FROM facts WHERE source_id=${sourceId} AND row_num IS NOT NULL AND source_markdown_slug = ANY(${[...slugs]}::text[])`);
}

/** The timeline rows of the pages `pageIds`. */
export function countGitGapTimelineOnPages(tx: Raw, pageIds: readonly number[]): Promise<number> {
  return count(tx, sqlFragment`SELECT count(*)::int AS n FROM timeline_entries WHERE page_id = ANY(${[...pageIds]}::int[])`);
}

/** The source-wide rows with no Git home, the open hold codes and the parked effect targets (countSourceRows). */
export interface GitGapSourceRows {
  unfenced: number;
  fencePageMissing: number;
  links: Array<{ link_source: string; n: number }>;
  holds: Array<{ code: string | null; n: number }>;
  parked: Array<{ kind: string; code: string | null; targets: number }>;
}

/**
 * The census's source-wide counts, in its order: unfenced live facts, fenced facts on a missing page, the links of live
 * pages whose provenance is not one of `derivedLinkSources` by provenance, the current-incarnation hold records by code,
 * and each effect's parked targets by kind and error code; every list by byte order of its keys.
 */
export async function readGitGapSourceRows(tx: Raw, sourceId: string, derivedLinkSources: readonly string[], holdOp: string): Promise<GitGapSourceRows> {
  const unfenced = await count(tx, sqlFragment`SELECT count(*)::int AS n FROM facts WHERE source_id=${sourceId} AND row_num IS NULL AND expired_at IS NULL`);
  const fencePageMissing = await count(tx, sqlFragment`SELECT count(*)::int AS n FROM facts f WHERE f.source_id=${sourceId} AND f.row_num IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL)`);
  const links = await query<{ link_source: string; n: number }>(tx, sqlFragment`SELECT COALESCE(l.link_source, '(none)') COLLATE "C" AS link_source, count(*)::int AS n
    FROM links l JOIN pages p ON p.id=l.from_page_id WHERE p.source_id=${sourceId} AND p.deleted_at IS NULL AND (l.link_source IS NULL OR NOT (l.link_source = ANY(${[...derivedLinkSources]}::text[])))
    GROUP BY 1 ORDER BY 1`);
  const holds = await query<{ code: string | null; n: number }>(tx, sqlFragment`SELECT h.completed_keys->0->>'code' COLLATE "C" AS code, count(*)::int AS n FROM op_checkpoints h
    JOIN sources s ON s.id=h.completed_keys->0->>'source_id' AND s.incarnation::text=h.completed_keys->0->>'incarnation'
    WHERE h.op=${holdOp} AND s.id=${sourceId} GROUP BY 1 ORDER BY 1`);
  const parked = await query<{ kind: string; code: string | null; targets: number }>(tx, sqlFragment`SELECT e.kind COLLATE "C" AS kind, p->>'error_code' COLLATE "C" AS code, count(*)::int AS targets
    FROM persistence_effects e CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.data->'parked')='array' THEN e.data->'parked' ELSE '[]'::jsonb END) p
    WHERE e.source_id=${sourceId} GROUP BY 1, 2 ORDER BY 1, 2`);
  return { unfenced, fencePageMissing, links, holds, parked };
}
