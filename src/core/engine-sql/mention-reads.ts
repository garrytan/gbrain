/**
 * The reads `extract` (src/commands/extract.ts snapshotStampTimes and the by-mention rebuild) and `gbrain extract
 * mentions --explain` (src/commands/extract-mentions-explain.ts) ran through `executeRaw`: the statement text is the
 * caller's, so PGLite and Postgres answer as before, and the Rust store answers the same members
 * (rust/crates/gbrain-store/src/cli_reads/mention_reads.rs, rust/docs/store/mention-state.md).
 */
import type { MentionRaw } from './mention-pass.ts';

export interface PageStampTimeRow { slug: string; source_id: string; updated_at_iso: string }

/** The `updated_at` (UTC, microseconds) of each live page named by the parallel `slugs` and `sourceIds`; a name with no live page is absent. */
export async function readPageStampTimes(raw: MentionRaw, slugs: string[], sourceIds: string[]): Promise<PageStampTimeRow[]> {
  return raw.executeRaw<PageStampTimeRow>(
    `SELECT p.slug, p.source_id,
            to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso
       FROM pages p
       JOIN unnest($1::text[], $2::text[]) AS v(slug, source_id)
         ON p.slug = v.slug AND p.source_id = v.source_id
      WHERE p.deleted_at IS NULL`,
    [slugs, sourceIds],
  );
}

export interface ExplainScanPageRow { id: number; slug: string; title: string | null; compiled_truth: string; timeline: string; mention_ignore: unknown; due: boolean }
export interface PageNameTextRow { title: string | null; compiled_truth: string | null; timeline: string | null; frontmatter: Record<string, unknown> | null }

/** The live page's content revision, row-locked FOR SHARE (the by-mention rebuild's conditional publish). */
export function readPageRevisionForShare(raw: MentionRaw, sourceId: string, slug: string): Promise<Array<{ revision: string }>> {
  return raw.executeRaw<{ revision: string }>(
    'SELECT knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL FOR SHARE', [sourceId, slug]);
}

/** The live page at the slug, if any (explain). */
export function readExplainPage(raw: MentionRaw, sourceId: string, slug: string): Promise<Array<{ slug: string; type: string | null; title: string | null }>> {
  return raw.executeRaw<{ slug: string; type: string | null; title: string | null }>(
    'SELECT slug, type, title FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [sourceId, slug]);
}

/** The live page's text, its `mention_ignore` and whether it is due for the mention pass at extractor `version`. */
export function readExplainScanPage(raw: MentionRaw, sourceId: string, slug: string, version: number): Promise<ExplainScanPageRow[]> {
  return raw.executeRaw<ExplainScanPageRow>(
    `SELECT p.id, p.slug, p.title, p.compiled_truth, p.timeline, p.frontmatter->'mention_ignore' AS mention_ignore,
            (s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM $3) AS due
       FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
      WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL`, [sourceId, slug, version]);
}

/** How many mention links the page has to `targets` in the source. */
export function countMentionLinksTo(raw: MentionRaw, pageId: number, sourceId: string, targets: readonly string[]): Promise<Array<{ n: number }>> {
  return raw.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM links l JOIN pages t ON t.id = l.to_page_id
      WHERE l.from_page_id = $1 AND l.link_source = 'mentions' AND t.source_id = $2 AND t.slug = ANY($3::text[])`, [pageId, sourceId, [...targets]]);
}

/** The live page's title, body and frontmatter. */
export function readPageNameText(raw: MentionRaw, sourceId: string, slug: string): Promise<PageNameTextRow[]> {
  return raw.executeRaw<PageNameTextRow>(
    'SELECT title, compiled_truth, timeline, frontmatter FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [sourceId, slug]);
}

/** The page's frontmatter alias rows, by alias. */
export function listFrontmatterAliasNorms(raw: MentionRaw, sourceId: string, slug: string): Promise<Array<{ alias_norm: string }>> {
  return raw.executeRaw<{ alias_norm: string }>(
    `SELECT alias_norm FROM page_aliases WHERE source_id = $1 AND slug = $2 AND origin = 'frontmatter' ORDER BY alias_norm`, [sourceId, slug]);
}

/** Up to 50 live pages of `types` whose title or body ILIKE `pattern` (explain's rejected-declaration search). */
export function listRejectedDeclarationPages(raw: MentionRaw, sourceId: string, types: readonly string[], pattern: string): Promise<PageNameTextRow[]> {
  return raw.executeRaw<PageNameTextRow>(
    `SELECT title, compiled_truth, timeline, frontmatter FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND type = ANY($2::text[])
        AND (compiled_truth ILIKE $3 OR title ILIKE $3) LIMIT 50`, [sourceId, [...types], pattern]);
}
