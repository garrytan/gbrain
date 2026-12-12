
import type { EngineRawRead } from './cli-reads-ops.ts';

const LIVE_STORED_BODY_SQL = 'SELECT compiled_truth, timeline FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL';
const LIVE_STORED_BODY_LOCKED_SQL = 'SELECT compiled_truth, timeline FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL FOR UPDATE';

/** A page's stored body and timeline. */
export interface StoredBodyRow { compiled_truth: string | null; timeline: string | null }

/** The live page's stored body, or null for no live page. `lock` takes the row lock (inside a transaction). */
export async function readLiveStoredBody(raw: EngineRawRead, sourceId: string, slug: string, lock = false): Promise<StoredBodyRow | null> {
  const [row] = await raw<StoredBodyRow>(lock ? LIVE_STORED_BODY_LOCKED_SQL : LIVE_STORED_BODY_SQL, [sourceId, slug]);
  return row ?? null;
}

export interface EvidenceFactRow { fact: string; context: string | null }

export async function listActiveFactsForEntity(raw: EngineRawRead, sourceId: string, entitySlug: string, limit: number): Promise<EvidenceFactRow[]> {
  return raw<EvidenceFactRow>(
    `SELECT fact, context FROM facts
        WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL
          AND (valid_until IS NULL OR valid_until > now())
        ORDER BY confidence DESC, id DESC
        LIMIT $3`,
    [sourceId, entitySlug, limit],
  );
}

export interface FactSubjectRow { source_id: string; slug: string | null }

export async function readFactSubject(raw: EngineRawRead, id: number): Promise<FactSubjectRow | null> {
  const [row] = await raw<FactSubjectRow>('SELECT source_id, COALESCE(source_markdown_slug, entity_slug) AS slug FROM facts WHERE id = $1', [id]);
  return row ?? null;
}

/** The recorded file origin of a page: its `source_path` and `source_uri`. */
export interface PageFileOrigin { source_path: string | null; source_uri: string | null }

const PAGE_FILE_ORIGIN_ANY_SQL = 'SELECT source_path, source_uri FROM pages WHERE source_id = $1 AND slug = $2 LIMIT 1';
const PAGE_FILE_ORIGIN_LIVE_SQL = 'SELECT source_path, source_uri FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL LIMIT 1';

/** The file origin of the live page `slug` in the source (also a tombstone with `includeDeleted`), or null for no such page. */
export async function readPageFileOrigin(raw: EngineRawRead, sourceId: string, slug: string, opts: { includeDeleted?: boolean } = {}): Promise<PageFileOrigin | null> {
  const [row] = await raw<PageFileOrigin>(opts.includeDeleted ? PAGE_FILE_ORIGIN_ANY_SQL : PAGE_FILE_ORIGIN_LIVE_SQL, [sourceId, slug]);
  return row ?? null;
}

/** A fenced append's next row number: the largest row number a page coordinate's facts hold, 0 for none. */
export async function maxFenceRowNum(raw: EngineRawRead, sourceId: string, slug: string): Promise<number> {
  const [row] = await raw<{ n: number }>('SELECT COALESCE(MAX(row_num),0)::int AS n FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [sourceId, slug]);
  return row?.n ?? 0;
}

/** One fence-owned fact row of a page as extract_facts reconciles it. */
export interface PageFactRow {
  id: number | string;
  fact: string;
  source: string | null;
  row_num: number | string | null;
  superseded_by: number | string | null;
  expired_at: Date | string | null;
  kind: string;
  visibility: string;
  notability: string;
  context: string | null;
  valid_from: Date | string | null;
  valid_until: Date | string | null;
  confidence: number | string;
  claim_metric: string | null;
  claim_value: number | string | null;
  claim_unit: string | null;
  claim_period: string | null;
  has_embedding: boolean;
}

/**
 * extract_facts' stored side of a reconcile: the fence-owned rows of one page coordinate, by row number (rows with no
 * row number last) then id. A `cli:` conversation row and a soft-expired legacy row (no row number) are not fence-owned.
 */
export async function listFactsForPage(raw: EngineRawRead, sourceId: string, slug: string): Promise<PageFactRow[]> {
  return raw<PageFactRow>(
    `SELECT id, fact, source, row_num, superseded_by, expired_at, kind, visibility, notability, context,
            valid_from, valid_until, confidence, claim_metric, claim_value, claim_unit, claim_period,
            embedding IS NOT NULL AS has_embedding
       FROM facts
      WHERE source_id = $1
        AND source_markdown_slug = $2
        AND COALESCE(source, '') NOT LIKE 'cli:%'
        AND NOT (row_num IS NULL AND expired_at IS NOT NULL)
      ORDER BY row_num ASC, id ASC`,
    [sourceId, slug],
  );
}
