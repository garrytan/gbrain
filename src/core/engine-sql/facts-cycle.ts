
import type { EngineRawRead } from './cli-reads-ops.ts';

/** enrich evidence: one active fact about an entity, as `listActiveFactsForEntity` returns it. */
export interface EvidenceFactRow { fact: string; context: string | null }

/**
 * enrich's grounding read: the entity's unexpired facts that have not lapsed, highest confidence first (newest id breaks
 * a tie), at most `limit`.
 */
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

const LIVE_STORED_BODY_SQL = 'SELECT compiled_truth, timeline FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL';
const LIVE_STORED_BODY_LOCKED_SQL = 'SELECT compiled_truth, timeline FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL FOR UPDATE';

/** A page's stored body and timeline. */
export interface StoredBodyRow { compiled_truth: string | null; timeline: string | null }

/** The live page's stored body, or null for no live page. `lock` takes the row lock (inside a transaction). */
export async function readLiveStoredBody(raw: EngineRawRead, sourceId: string, slug: string, lock = false): Promise<StoredBodyRow | null> {
  const [row] = await raw<StoredBodyRow>(lock ? LIVE_STORED_BODY_LOCKED_SQL : LIVE_STORED_BODY_SQL, [sourceId, slug]);
  return row ?? null;
}
