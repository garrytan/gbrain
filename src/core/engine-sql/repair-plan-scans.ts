import {liveTilingSql,untiledSql} from '../page-body/schema.ts';
import {renderFragment,sqlFragment,trustedSql} from './fragment.ts';
import type {LegacyUnscopedRead} from './brands.ts';
export interface OriginPathPageRow { id: number; slug: string; source_path: string; revision: string; title: string; head: string | null }

export async function listPagesByOriginPath(exec: LegacyUnscopedRead, sourceId: string): Promise<OriginPathPageRow[]> {
  const rows = await exec.executeRaw<OriginPathPageRow>(`SELECT id, slug, source_path, knowledge_revision::text AS revision, title, left(compiled_truth, 400) AS head
    FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path IS NOT NULL ORDER BY slug COLLATE "C"`, [sourceId]);
  return rows.map(row => ({ id: Number(row.id), slug: row.slug, source_path: row.source_path, revision: row.revision, title: row.title, head: row.head ?? null }));
}

export interface UntiledPageRow {
  id: number | string; source_id: string; slug: string; revision: string; body_generation: unknown; body_bytes: unknown;
  segment_count: unknown; source_path: string | null; n: unknown; covered: unknown; gapless: boolean;
}

export interface UntiledPage {
  source_id: string; slug: string; page_id: number; revision: string; body_generation: number; body_bytes: number;
  segment_count: number | null; source_path: string | null;
  /** The live generation's rows, and the bytes they cover gapless from 0 (null: they leave a gap). */
  rows: number; covered_bytes: number | null;
}

export interface UntiledPageQuery { sourceIds?: readonly string[]; slugs?: readonly string[]; limit?: number }

export function untiledPageOf(row: UntiledPageRow): UntiledPage {
  return { source_id: row.source_id, slug: row.slug, page_id: Number(row.id), revision: row.revision, body_generation: Number(row.body_generation),
    body_bytes: Number(row.body_bytes), segment_count: row.segment_count === null ? null : Number(row.segment_count), source_path: row.source_path,
    rows: Number(row.n), covered_bytes: row.gapless ? Number(row.covered) : null };
}

export async function listUntiledSegmentedPages(exec: LegacyUnscopedRead, opts: UntiledPageQuery = {}): Promise<UntiledPage[]> {
  const sourceIds = opts.sourceIds ? [...opts.sourceIds] : null;
  const slugs = opts.slugs ? [...opts.slugs] : null;
  const { text, params } = renderFragment(sqlFragment`SELECT p.id, p.source_id, p.slug, p.knowledge_revision::text AS revision, p.body_generation, p.body_bytes, p.segment_count, p.source_path, t.n, t.covered, t.gapless
       FROM pages p JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE CROSS JOIN LATERAL (${trustedSql(liveTilingSql('p'))}) t
      WHERE p.body_storage = 'segmented' AND p.deleted_at IS NULL AND (${sourceIds}::text[] IS NULL OR p.source_id = ANY(${sourceIds}::text[]))
        AND (${slugs}::text[] IS NULL OR p.slug = ANY(${slugs}::text[])) AND ${trustedSql(untiledSql('p', 't'))}
      ORDER BY p.source_id COLLATE "C", p.slug COLLATE "C" LIMIT ${opts.limit ?? 1000}`);
  const rows = await exec.executeRaw<UntiledPageRow>(text, params);
  return rows.map(untiledPageOf);
}
