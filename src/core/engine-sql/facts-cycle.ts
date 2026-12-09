import { projectionEligibleSql } from '../eligibility/sql.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { privateFactFilterForReader } from '../search/private-visibility.ts';
import { renderFragment } from './fragment.ts';
import { sqlFragment } from './fragment.ts';
import { trustedSql } from './fragment.ts';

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



/** What `countWorldFacts` counts: the entity-card payload's predicate. */
export interface EntityFactCountOpts {
  sourceId: string;
  entitySlugs: string[];
  /** Keep world facts only (a remote card). */
  worldOnly: boolean;
  /** Drop facts the caller may not read (a private-provenance page), by `privateFactFilterForReader`. */
  excludePrivate: boolean;
  eligibility?: ReadEligibility;
}


/**
 * The entity card's exact active-fact count: facts of the named entity slugs in one source that are unexpired (a lapsed
 * `valid_until` still counts), under the card's visibility, privacy and read eligibility.
 */
export async function countWorldFacts(raw: EngineRawRead, opts: EntityFactCountOpts): Promise<number> {
  const visibility = trustedSql(opts.worldOnly ? ` AND visibility = 'world'` : '');
  const privacy = opts.excludePrivate ? trustedSql(` AND ${privateFactFilterForReader('facts')}`) : trustedSql('');
  const { text, params } = renderFragment(sqlFragment`SELECT COUNT(*) AS n
           FROM facts
          WHERE source_id = ${opts.sourceId} AND entity_slug = ANY(${opts.entitySlugs}::text[])
            AND expired_at IS NULL${visibility}${privacy}
            AND ${trustedSql(projectionEligibleSql('facts', 'facts', opts.eligibility))}`);
  const rows = await raw<{ n: string | number }>(text, params);
  return Number(rows[0]?.n ?? 0);
}
