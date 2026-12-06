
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

/** The source and page slug a fact row sits on (its provenance page, else its entity). */
export interface FactSubjectRow { source_id: string; slug: string | null }

/** purge's owner release: the source and page slug of fact `id`, or null when no such row. */
export async function readFactSubject(raw: EngineRawRead, id: number): Promise<FactSubjectRow | null> {
  const [row] = await raw<FactSubjectRow>('SELECT source_id, COALESCE(source_markdown_slug, entity_slug) AS slug FROM facts WHERE id = $1', [id]);
  return row ?? null;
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
