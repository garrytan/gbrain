import { chunkGenerationFilter } from '../search/safe-chunks.ts';
import { quoteIdentifier } from '../search/embedding-column.ts';
import { budgetRowAppliesFilter } from '../page-size-policy.ts';
import type { HoldRead } from './sync-hold-reads.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
export interface WriteWatermarkRow {
  last_commit: string | null; last_sync_at: unknown; pending_min: number | string | null;
  pending_count: number | string; pending_since: unknown; newest_sequence: number | string | null;
}

export interface SourceCheckoutRoot { incarnation: string | null; root: string | null }

export interface UnembeddedPageSummary { pages: number | string; oldest: unknown; held: number | string }

export const WRITE_WATERMARK_SQL = `SELECT s.last_commit, s.last_sync_at, p.pending_min, p.pending_count, p.pending_since
    , n.newest_sequence FROM (SELECT 1) base LEFT JOIN sources s ON s.id=$1 LEFT JOIN LATERAL (SELECT min(r.sequence) AS pending_min, count(*) AS pending_count, min(r.created_at) AS pending_since FROM persistence_requests r
      WHERE r.source_id=s.id AND r.source_incarnation=s.incarnation AND r.state IN ('queued','deferred','running','recovering')) p ON true LEFT JOIN LATERAL
      (SELECT max(sequence) AS newest_sequence FROM persistence_requests WHERE p.pending_min IS NULL) n ON true`;

export const NEWEST_REQUEST_SEQUENCE_SQL = 'SELECT max(sequence) AS sequence FROM persistence_requests';

export const SOURCE_CHECKOUT_ROOT_SQL = `SELECT s.incarnation::text AS incarnation,
      COALESCE((SELECT h.local_path FROM persistence_host_bindings h JOIN persistence_source_bindings b ON b.worktree_id=h.worktree_id
        WHERE b.source_id=s.id AND h.host_id::text=$2 LIMIT 1), s.local_path) AS root FROM sources s WHERE s.id=$1`;

export function unembeddedPageSummaryFragment(sourceId: string, column: string): SqlFragment {
  return sqlFragment`WITH w AS (SELECT DISTINCT p.id, p.updated_at FROM content_chunks cc
        JOIN pages p ON p.id=cc.page_id WHERE cc.${trustedSql(quoteIdentifier(column))} IS NULL AND p.source_id=${sourceId} AND p.deleted_at IS NULL AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}
          AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip'))
      SELECT count(*) AS pages, min(w.updated_at) AS oldest,
        (SELECT count(*) FROM w JOIN page_embedding_budget b ON b.page_id=w.id JOIN pages p ON p.id=w.id WHERE ${trustedSql(budgetRowAppliesFilter('b', 'p'))}) AS held FROM w`;
}

const NO_WATERMARK: Omit<WriteWatermarkRow, 'newest_sequence'> = { last_commit: null, last_sync_at: null, pending_min: null, pending_count: 0, pending_since: null };

export async function readWriteWatermarkRow(exec: HoldRead, sourceId: string): Promise<WriteWatermarkRow> {
  const [row] = await exec.executeRaw<WriteWatermarkRow>(WRITE_WATERMARK_SQL, [sourceId]);
  return { ...NO_WATERMARK, ...row, pending_count: Number(row?.pending_count ?? 0), newest_sequence: row?.newest_sequence ?? null };
}

export async function readSourceCheckoutRoot(exec: HoldRead, sourceId: string, hostId: string | null): Promise<SourceCheckoutRoot | null> {
  const [row] = await exec.executeRaw<SourceCheckoutRoot>(SOURCE_CHECKOUT_ROOT_SQL, [sourceId, hostId]);
  return row ?? null;
}

export async function readUnembeddedPageSummary(exec: HoldRead, sourceId: string, column: string): Promise<UnembeddedPageSummary> {
  const { text, params } = renderFragment(unembeddedPageSummaryFragment(sourceId, column));
  const [row] = await exec.executeRaw<UnembeddedPageSummary>(text, params);
  return row ? { ...row, pages: Number(row.pages), held: Number(row.held) } : { pages: 0, oldest: null, held: 0 };
}
