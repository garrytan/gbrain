/**
 * The page batch that `chronicle-backfill` (src/core/chronicle/backfill.ts) ran through `executeRaw`, as a typed member:
 * SQL once for both SQL engines, so the Rust store serves the same member (rust/docs/store/chronicle-reads.md). The text
 * is the one the caller built (pinned in test/engine-sql-caller-raw-sql-pins.test.ts). Carried from 6f801f6d17
 * (rust-engine/chronicle-reads-rebased c827c0c60c), the batch read only.
 */
import type { BrainEngine } from '../engine.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** The two constants the backfill page batch spells into its text: the batch size and CHRONICLE_DEFAULTS.maxAttempts. */
export const CHRONICLE_BACKFILL_BATCH = { pageBatch: 500, maxAttempts: 5 } as const;

/** One page batch of `chronicle-backfill`: chronicle-shaped pages after `afterId`, in id order. */
export interface ChronicleBackfillBatchQuery {
  /** Page types that qualify (CHRONICLE_TYPES). */
  types: string[];
  /** `LIKE` patterns of slugs that qualify whatever their type (RESCUE_SLUG_PREFIXES with `%`). */
  slugPatterns: string[];
  extractorVersion: number;
  /** The federated source scope; wins over `sourceId`. Neither means every source. */
  sourceIds?: string[];
  sourceId?: string;
  /** `YYYY-MM-DD`: only pages updated on or after that date. */
  since?: string;
  afterId: number;
}

/** One page of the batch; `done` is a ledger row at the page's content and extractor version that needs no new queue. */
export interface ChronicleBackfillPage {
  id: number;
  source_id: string;
  slug: string;
  type: string;
  compiled_truth: string | null;
  frontmatter: Record<string, unknown> | null;
  effective_date: Date | string | null;
  effective_date_source: string | null;
  content_hash: string | null;
  done: boolean;
}

/**
 * The page batch of src/core/chronicle/backfill.ts, one sqlFragment per scope and `since` shape: every
 * value bound by renderFragment, with master's #11294 rule (the needs_rederive mark, the quarantine
 * frontmatter key and the archived source each drop a page) applied by the statement itself.
 */
export async function readChronicleBackfillBatch(tx: Raw, q: ChronicleBackfillBatchQuery): Promise<ChronicleBackfillPage[]> {
  const scope = q.sourceIds?.length ? 'sources' : q.sourceId ? 'source' : 'all';
  const key = q.since ? (`${scope}Since` as const) : scope;
  const statements: Record<'all' | 'allSince' | 'sources' | 'sourcesSince' | 'source' | 'sourceSince', SqlFragment> = {
    all: sqlFragment`SELECT p.id, p.source_id, p.slug, p.type, coalesce(p.compiled_truth, p.truth_lead) AS compiled_truth, p.frontmatter, p.effective_date, p.effective_date_source, p.content_hash,
              EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.page_id=p.id AND c.content_hash=p.content_hash
                AND c.extractor_version=${q.extractorVersion} AND (c.state='extracted' OR (c.state IN ('pending','failed') AND c.trigger='backfill' AND c.attempts < ${CHRONICLE_BACKFILL_BATCH.maxAttempts}))) AS done
         FROM pages p
        WHERE p.deleted_at IS NULL
          AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND ${trustedSql(quarantineFilterFragment('p'))} AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived = true)
          AND (p.type = ANY(${q.types}::text[]) OR p.slug LIKE ANY(${q.slugPatterns}::text[])) AND p.id > ${q.afterId}
        ORDER BY p.id LIMIT ${CHRONICLE_BACKFILL_BATCH.pageBatch}`,
    allSince: sqlFragment`SELECT p.id, p.source_id, p.slug, p.type, coalesce(p.compiled_truth, p.truth_lead) AS compiled_truth, p.frontmatter, p.effective_date, p.effective_date_source, p.content_hash,
              EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.page_id=p.id AND c.content_hash=p.content_hash
                AND c.extractor_version=${q.extractorVersion} AND (c.state='extracted' OR (c.state IN ('pending','failed') AND c.trigger='backfill' AND c.attempts < ${CHRONICLE_BACKFILL_BATCH.maxAttempts}))) AS done
         FROM pages p
        WHERE p.deleted_at IS NULL
          AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND ${trustedSql(quarantineFilterFragment('p'))} AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived = true)
          AND (p.type = ANY(${q.types}::text[]) OR p.slug LIKE ANY(${q.slugPatterns}::text[])) AND p.updated_at >= ${q.since}::date AND p.id > ${q.afterId}
        ORDER BY p.id LIMIT ${CHRONICLE_BACKFILL_BATCH.pageBatch}`,
    sources: sqlFragment`SELECT p.id, p.source_id, p.slug, p.type, coalesce(p.compiled_truth, p.truth_lead) AS compiled_truth, p.frontmatter, p.effective_date, p.effective_date_source, p.content_hash,
              EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.page_id=p.id AND c.content_hash=p.content_hash
                AND c.extractor_version=${q.extractorVersion} AND (c.state='extracted' OR (c.state IN ('pending','failed') AND c.trigger='backfill' AND c.attempts < ${CHRONICLE_BACKFILL_BATCH.maxAttempts}))) AS done
         FROM pages p
        WHERE p.deleted_at IS NULL
          AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND ${trustedSql(quarantineFilterFragment('p'))} AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived = true)
          AND (p.type = ANY(${q.types}::text[]) OR p.slug LIKE ANY(${q.slugPatterns}::text[])) AND p.source_id = ANY(${q.sourceIds}::text[]) AND p.id > ${q.afterId}
        ORDER BY p.id LIMIT ${CHRONICLE_BACKFILL_BATCH.pageBatch}`,
    sourcesSince: sqlFragment`SELECT p.id, p.source_id, p.slug, p.type, coalesce(p.compiled_truth, p.truth_lead) AS compiled_truth, p.frontmatter, p.effective_date, p.effective_date_source, p.content_hash,
              EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.page_id=p.id AND c.content_hash=p.content_hash
                AND c.extractor_version=${q.extractorVersion} AND (c.state='extracted' OR (c.state IN ('pending','failed') AND c.trigger='backfill' AND c.attempts < ${CHRONICLE_BACKFILL_BATCH.maxAttempts}))) AS done
         FROM pages p
        WHERE p.deleted_at IS NULL
          AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND ${trustedSql(quarantineFilterFragment('p'))} AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived = true)
          AND (p.type = ANY(${q.types}::text[]) OR p.slug LIKE ANY(${q.slugPatterns}::text[])) AND p.source_id = ANY(${q.sourceIds}::text[]) AND p.updated_at >= ${q.since}::date AND p.id > ${q.afterId}
        ORDER BY p.id LIMIT ${CHRONICLE_BACKFILL_BATCH.pageBatch}`,
    source: sqlFragment`SELECT p.id, p.source_id, p.slug, p.type, coalesce(p.compiled_truth, p.truth_lead) AS compiled_truth, p.frontmatter, p.effective_date, p.effective_date_source, p.content_hash,
              EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.page_id=p.id AND c.content_hash=p.content_hash
                AND c.extractor_version=${q.extractorVersion} AND (c.state='extracted' OR (c.state IN ('pending','failed') AND c.trigger='backfill' AND c.attempts < ${CHRONICLE_BACKFILL_BATCH.maxAttempts}))) AS done
         FROM pages p
        WHERE p.deleted_at IS NULL
          AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND ${trustedSql(quarantineFilterFragment('p'))} AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived = true)
          AND (p.type = ANY(${q.types}::text[]) OR p.slug LIKE ANY(${q.slugPatterns}::text[])) AND p.source_id = ${q.sourceId} AND p.id > ${q.afterId}
        ORDER BY p.id LIMIT ${CHRONICLE_BACKFILL_BATCH.pageBatch}`,
    sourceSince: sqlFragment`SELECT p.id, p.source_id, p.slug, p.type, coalesce(p.compiled_truth, p.truth_lead) AS compiled_truth, p.frontmatter, p.effective_date, p.effective_date_source, p.content_hash,
              EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.page_id=p.id AND c.content_hash=p.content_hash
                AND c.extractor_version=${q.extractorVersion} AND (c.state='extracted' OR (c.state IN ('pending','failed') AND c.trigger='backfill' AND c.attempts < ${CHRONICLE_BACKFILL_BATCH.maxAttempts}))) AS done
         FROM pages p
        WHERE p.deleted_at IS NULL
          AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND ${trustedSql(quarantineFilterFragment('p'))} AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived = true)
          AND (p.type = ANY(${q.types}::text[]) OR p.slug LIKE ANY(${q.slugPatterns}::text[])) AND p.source_id = ${q.sourceId} AND p.updated_at >= ${q.since}::date AND p.id > ${q.afterId}
        ORDER BY p.id LIMIT ${CHRONICLE_BACKFILL_BATCH.pageBatch}`,
  } as const;
  const { text, params } = renderFragment(statements[key] ?? statements.all!);
  return tx.executeRaw<ChronicleBackfillPage>(text, params);
}
