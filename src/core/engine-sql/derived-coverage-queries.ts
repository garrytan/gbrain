/**
 * Read-only SQL queries and bulk held-row retry reset for durable derived-state
 * coverage (page_extraction_state, v358).
 */
import type { BrainEngine } from '../engine.ts';
import type { SqlEngine } from '../persistence/model.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import {
  DERIVED_COVERAGE_PIPELINE_VERSION,
  isContentCoveredOutcome,
  type DerivedCoverageOutcome,
  type DerivedCoverageRow,
  type DerivedCoverageWritePolicy,
  type DerivedPipeline,
} from './derived-coverage-state.ts';

export const FACTS_DURABLE_SINCE_KEY = 'derived.facts_durable_since_at';

const REQUIRED_V358_COVERAGE_COLUMNS = [
  'covered_revision',
  'covered_extractable_hash',
  'policy_hash',
  'lineage_hash',
  'outcome',
  'last_attempted_revision',
  'last_attempted_at',
  'first_pending_at',
  'next_retry_at',
  'consecutive_failures',
  'failure_budget_spent',
  'last_error_code',
  'in_flight_owner',
  'in_flight_lease_expires_at',
  'in_flight_attempt_id',
  'in_flight_idempotency_key',
  'dispatched_at',
  'provider_batch_ref',
  'authority_request_id',
  'write_policy',
] as const;

const DERIVED_COVERAGE_TABLES = ['page_extraction_state', 'guest_sources', 'guest_marks'] as const;
const DERIVED_COVERAGE_COLUMNS = [
  ...REQUIRED_V358_COVERAGE_COLUMNS,
  'watermark_updated_at',
] as const;

export function isMissingDerivedCoverageSchemaError(err: unknown): boolean {
  return isMissingSchemaObject(err, 'table', DERIVED_COVERAGE_TABLES)
    || isMissingSchemaObject(err, 'column', DERIVED_COVERAGE_COLUMNS);
}

const SCHEMA_FALSE_TTL_MS = 30_000;
const DERIVED_COVERAGE_SCHEMA_SYM = Symbol('gbrain.derivedCoverageSchema');

type EngineWithSchemaCache = object & { [DERIVED_COVERAGE_SCHEMA_SYM]?: { ok: boolean; at: number } };

function rootEngineOf(engine: Pick<SqlEngine, 'executeRaw'>): EngineWithSchemaCache {
  let cur: object = engine;
  for (let depth = 0; depth < 8; depth++) {
    if (
      !Object.prototype.hasOwnProperty.call(cur, '_pageTransaction')
      || (cur as { _pageTransaction?: unknown })._pageTransaction !== true
    ) break;
    const proto = Object.getPrototypeOf(cur);
    if (!proto || proto === Object.prototype) break;
    cur = proto;
  }
  return cur as EngineWithSchemaCache;
}

export function isDerivedCoverageSchemaCachedMissing(engine: Pick<SqlEngine, 'executeRaw'>): boolean {
  const cached = rootEngineOf(engine)[DERIVED_COVERAGE_SCHEMA_SYM];
  return cached !== undefined && !cached.ok && Date.now() - cached.at < SCHEMA_FALSE_TTL_MS;
}

export function markDerivedCoverageSchemaMissing(engine: Pick<SqlEngine, 'executeRaw'>): void {
  rootEngineOf(engine)[DERIVED_COVERAGE_SCHEMA_SYM] = { ok: false, at: Date.now() };
}

/**
 * Non-aborting v358 schema probe (pg_catalog only — never raises 42P01/42703 or aborts a transaction with 25P02).
 * Caches true permanently per root engine and false for 30s so rolling upgrades pick up v358 without restart.
 */
export async function probeDerivedCoverageSchemaSql(engine: Pick<SqlEngine, 'executeRaw'>): Promise<boolean> {
  const root = rootEngineOf(engine);
  const cached = root[DERIVED_COVERAGE_SCHEMA_SYM];
  if (cached) {
    if (cached.ok) return true;
    if (Date.now() - cached.at < SCHEMA_FALSE_TTL_MS) return false;
  }
  const [row] = await engine.executeRaw<{ col_count: number }>(
    `SELECT COUNT(DISTINCT a.attname)::int AS col_count
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
      WHERE c.relname = 'page_extraction_state'
        AND c.relkind IN ('r', 'p')
        AND pg_catalog.pg_table_is_visible(c.oid)
        AND NOT a.attisdropped
        AND a.attname = ANY($1::text[])`,
    [[...REQUIRED_V358_COVERAGE_COLUMNS]],
  );
  const ok = Number(row?.col_count ?? 0) === REQUIRED_V358_COVERAGE_COLUMNS.length;
  root[DERIVED_COVERAGE_SCHEMA_SYM] = { ok, at: Date.now() };
  return ok;
}

export interface DueDerivedPageRow {
  page_id: number;
  source_id: string;
  slug: string;
  type: string;
  knowledge_revision: string;
  pipeline_version: number;
  outcome: DerivedCoverageOutcome | null;
  covered_revision: string | null;
  last_attempted_revision: string | null;
  authority_request_id: string | null;
  write_policy: DerivedCoverageWritePolicy | null;
  policy_hash: string | null;
  provider_batch_ref: string | null;
  dispatched_at: string | null;
  in_flight_attempt_id: string | null;
  in_flight_lease_expires_at: string | null;
  failure_budget_spent: number;
  consecutive_failures: number;
  last_error_code: string | null;
}

export interface DurableFactsOfferState {
  exists: boolean;
  covered: boolean;
  pending: boolean;
  outcome: DerivedCoverageOutcome | null;
  firstPendingAt: string | null;
}

export interface SourceFactsCoverageHealth {
  source_id: string;
  pending_stalled: number;
  deferred_stalled: number;
  failed_stalled: number;
  uncertain_reconciling: number;
  budget_exhausted: number;
  ambiguous_held: number;
  oldest_pending_at: string | null;
}

export interface CutCFactsReceiptProbe {
  landed: boolean;
  inProgress: boolean;
  terminalFailure: boolean;
  matchedCount: number;
  source: 'completed_job' | 'managed_facts_completion' | 'remote_batch_item' | 'watermark' | 'none';
  batchState: string | null;
  itemState: string | null;
  needsBatchChainVerification?: boolean;
}

function isoOrNull(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function parseWritePolicy(v: unknown): DerivedCoverageWritePolicy | null {
  if (v == null) return null;
  if (typeof v === 'string') {
    try { return JSON.parse(v) as DerivedCoverageWritePolicy; } catch { return null; }
  }
  return typeof v === 'object' ? (v as DerivedCoverageWritePolicy) : null;
}

export function normalizeCoverageRow(raw: Record<string, unknown>): DerivedCoverageRow {
  return {
    page_id: Number(raw.page_id),
    pipeline: String(raw.pipeline) as DerivedPipeline,
    pipeline_version: Number(raw.pipeline_version ?? 1),
    covered_revision: raw.covered_revision == null ? null : String(raw.covered_revision),
    covered_extractable_hash: raw.covered_extractable_hash == null ? null : String(raw.covered_extractable_hash),
    policy_hash: raw.policy_hash == null ? null : String(raw.policy_hash),
    lineage_hash: raw.lineage_hash == null ? null : String(raw.lineage_hash),
    outcome: raw.outcome == null ? null : (String(raw.outcome) as DerivedCoverageOutcome),
    last_attempted_revision: raw.last_attempted_revision == null ? null : String(raw.last_attempted_revision),
    last_attempted_at: isoOrNull(raw.last_attempted_at),
    first_pending_at: isoOrNull(raw.first_pending_at),
    next_retry_at: isoOrNull(raw.next_retry_at),
    consecutive_failures: Number(raw.consecutive_failures ?? 0),
    failure_budget_spent: Number(raw.failure_budget_spent ?? 0),
    last_error_code: raw.last_error_code == null ? null : String(raw.last_error_code),
    in_flight_owner: raw.in_flight_owner == null ? null : String(raw.in_flight_owner),
    in_flight_lease_expires_at: isoOrNull(raw.in_flight_lease_expires_at),
    in_flight_attempt_id: raw.in_flight_attempt_id == null ? null : String(raw.in_flight_attempt_id),
    in_flight_idempotency_key: raw.in_flight_idempotency_key == null ? null : String(raw.in_flight_idempotency_key),
    dispatched_at: isoOrNull(raw.dispatched_at),
    provider_batch_ref: raw.provider_batch_ref == null ? null : String(raw.provider_batch_ref),
    authority_request_id: raw.authority_request_id == null ? null : String(raw.authority_request_id),
    write_policy: parseWritePolicy(raw.write_policy),
    updated_at: isoOrNull(raw.updated_at) ?? new Date().toISOString(),
  };
}

export async function readDerivedCoverageRowSql(
  engine: BrainEngine,
  pageId: number,
  pipeline: DerivedPipeline = 'facts_backstop',
): Promise<DerivedCoverageRow | null> {
  const [row] = await engine.executeRaw<Record<string, unknown>>(
    `SELECT page_id, pipeline, pipeline_version, covered_revision, covered_extractable_hash,
            policy_hash, lineage_hash, outcome, last_attempted_revision, last_attempted_at,
            first_pending_at, next_retry_at, consecutive_failures, failure_budget_spent,
            last_error_code, in_flight_owner, in_flight_lease_expires_at, in_flight_attempt_id,
            in_flight_idempotency_key, dispatched_at, provider_batch_ref, authority_request_id,
            write_policy, updated_at
       FROM page_extraction_state
      WHERE page_id = $1::integer AND pipeline = $2::text`,
    [pageId, pipeline],
  );
  return row ? normalizeCoverageRow(row) : null;
}

export async function readDurableFactsOfferStateSql(
  engine: BrainEngine,
  pageId: number,
  extractableHash: string,
  beforeRevision?: string | null,
): Promise<DurableFactsOfferState> {
  const [row] = await engine.executeRaw<{
    outcome: DerivedCoverageOutcome | null;
    covered_revision: string | null;
    covered_extractable_hash: string | null;
    first_pending_at: string | Date | null;
    live_lease: boolean;
  }>(
    `SELECT outcome,
            covered_revision,
            covered_extractable_hash,
            first_pending_at,
            (in_flight_attempt_id IS NOT NULL AND in_flight_lease_expires_at > now()) AS live_lease
       FROM page_extraction_state
      WHERE page_id = $1::integer AND pipeline = 'facts_backstop'`,
    [pageId],
  );
  if (!row || row.outcome === null) {
    return { exists: false, covered: false, pending: false, outcome: null, firstPendingAt: null };
  }
  const covered = isContentCoveredOutcome(row.outcome) && (
    row.covered_extractable_hash === extractableHash
    || (
      row.covered_extractable_hash === null
      && beforeRevision != null
      && row.covered_revision === beforeRevision
    )
  );
  const pending = Boolean(row.live_lease)
    || row.outcome === 'pending'
    || row.outcome === 'deferred'
    || row.outcome === 'failed'
    || row.outcome === 'uncertain_reconciling';
  return { exists: true, covered, pending, outcome: row.outcome, firstPendingAt: isoOrNull(row.first_pending_at) };
}

export async function discoverDueDerivedPagesSql(
  engine: BrainEngine,
  opts: {
    pipeline?: DerivedPipeline;
    pipelineVersion?: number;
    limit?: number;
    includeRevisionDrift?: boolean;
  } = {},
): Promise<DueDerivedPageRow[]> {
  const pipeline = opts.pipeline ?? 'facts_backstop';
  const pipelineVersion = opts.pipelineVersion ?? DERIVED_COVERAGE_PIPELINE_VERSION[pipeline];
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
  const includeRevisionDrift = opts.includeRevisionDrift === true;

  const rows = !includeRevisionDrift
    ? await engine.executeRaw<Record<string, unknown>>(
      `SELECT p.id AS page_id,
              p.source_id,
              p.slug,
              p.type,
              p.knowledge_revision::text AS knowledge_revision,
              COALESCE(s.pipeline_version, 1) AS pipeline_version,
              s.outcome,
              s.covered_revision,
              s.last_attempted_revision,
              s.authority_request_id::text AS authority_request_id,
              s.write_policy,
              s.policy_hash,
              s.provider_batch_ref,
              s.dispatched_at,
              s.in_flight_attempt_id::text AS in_flight_attempt_id,
              s.in_flight_lease_expires_at,
              COALESCE(s.failure_budget_spent, 0) AS failure_budget_spent,
              COALESCE(s.consecutive_failures, 0) AS consecutive_failures,
              s.last_error_code
         FROM page_extraction_state s
         JOIN pages p ON p.id = s.page_id
         JOIN sources src ON src.id = p.source_id
        WHERE s.pipeline = $1::text
          AND s.pipeline_version <= $2::integer
          AND s.outcome IN ('pending', 'deferred', 'failed', 'uncertain_reconciling')
          AND (s.next_retry_at IS NULL OR s.next_retry_at <= now())
          AND p.deleted_at IS NULL
          AND p.knowledge_revision IS NOT NULL
          AND NOT COALESCE(src.archived, false)
          AND NOT COALESCE(src.config->>'guest' = 'true', false)
          AND NOT EXISTS (SELECT 1 FROM guest_sources gs WHERE gs.source_id = p.source_id)
          AND NOT EXISTS (SELECT 1 FROM guest_marks gm WHERE gm.page_id = p.id)
          AND NOT (pg_catalog.row_security_active('guest_sources') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol WHERE pol.polrelid = 'guest_sources'::regclass::oid AND pol.polpermissive AND pol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(pol.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END)))
          AND NOT (pg_catalog.row_security_active('guest_marks') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol WHERE pol.polrelid = 'guest_marks'::regclass::oid AND pol.polpermissive AND pol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(pol.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END)))
          AND (s.in_flight_attempt_id IS NULL OR s.in_flight_lease_expires_at <= now())
          AND NOT EXISTS (
            SELECT 1 FROM persistence_effects pe
             WHERE pe.kind = 'facts-backstop'
               AND pe.state IN ('queued', 'running')
               AND pe.data->>'page_id' = p.id::text
               AND pe.revision::text = p.knowledge_revision::text
          )
          AND NOT EXISTS (
            SELECT 1 FROM minion_jobs mj
             WHERE mj.name = 'facts-absorb'
               AND mj.status IN ('waiting', 'delayed', 'paused', 'waiting-children', 'active')
               AND mj.data->>'page_id' = p.id::text
               AND (mj.data->>'revision' = p.knowledge_revision::text OR mj.data->>'revision' IS NULL)
          )
          AND NOT (
            s.outcome = 'pending'
            AND s.last_attempted_revision IS NULL
            AND EXISTS (
              SELECT 1 FROM minion_jobs mj
               WHERE mj.name = 'facts-absorb'
                 AND mj.idempotency_key LIKE 'facts-absorb:write:%'
                 AND mj.status IN ('dead', 'failed')
                 AND mj.data->>'page_id' = p.id::text
                 AND mj.data->>'revision' = p.knowledge_revision::text
            )
          )
        ORDER BY COALESCE(s.next_retry_at, s.first_pending_at, p.updated_at) ASC, p.id ASC
        LIMIT $3::integer`,
      [pipeline, pipelineVersion, limit],
    )
    : await engine.executeRaw<Record<string, unknown>>(
      `WITH cutoff AS (
         SELECT NULLIF(BTRIM(value), '')::timestamptz AS since_at
           FROM config
          WHERE key = $3::text
          LIMIT 1
       )
       SELECT p.id AS page_id,
              p.source_id,
              p.slug,
              p.type,
              p.knowledge_revision::text AS knowledge_revision,
              COALESCE(s.pipeline_version, 1) AS pipeline_version,
              s.outcome,
              s.covered_revision,
              s.last_attempted_revision,
              s.authority_request_id::text AS authority_request_id,
              s.write_policy,
              s.policy_hash,
              s.provider_batch_ref,
              s.dispatched_at,
              s.in_flight_attempt_id::text AS in_flight_attempt_id,
              s.in_flight_lease_expires_at,
              COALESCE(s.failure_budget_spent, 0) AS failure_budget_spent,
              COALESCE(s.consecutive_failures, 0) AS consecutive_failures,
              s.last_error_code
         FROM pages p
         JOIN sources src ON src.id = p.source_id
         LEFT JOIN page_extraction_state s
           ON s.page_id = p.id AND s.pipeline = $1::text
        WHERE p.deleted_at IS NULL
          AND p.knowledge_revision IS NOT NULL
          AND NOT COALESCE(src.archived, false)
          AND NOT COALESCE(src.config->>'guest' = 'true', false)
          AND NOT EXISTS (SELECT 1 FROM guest_sources gs WHERE gs.source_id = p.source_id)
          AND NOT EXISTS (SELECT 1 FROM guest_marks gm WHERE gm.page_id = p.id)
          AND NOT (pg_catalog.row_security_active('guest_sources') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol WHERE pol.polrelid = 'guest_sources'::regclass::oid AND pol.polpermissive AND pol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(pol.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END)))
          AND NOT (pg_catalog.row_security_active('guest_marks') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol WHERE pol.polrelid = 'guest_marks'::regclass::oid AND pol.polpermissive AND pol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(pol.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END)))
          AND (s.in_flight_attempt_id IS NULL OR s.in_flight_lease_expires_at <= now())
          AND NOT EXISTS (
            SELECT 1 FROM persistence_effects pe
             WHERE pe.kind = 'facts-backstop'
               AND pe.state IN ('queued', 'running')
               AND pe.data->>'page_id' = p.id::text
               AND pe.revision::text = p.knowledge_revision::text
          )
          AND NOT EXISTS (
            SELECT 1 FROM minion_jobs mj
             WHERE mj.name = 'facts-absorb'
               AND mj.status IN ('waiting', 'delayed', 'paused', 'waiting-children', 'active')
               AND mj.data->>'page_id' = p.id::text
               AND (mj.data->>'revision' = p.knowledge_revision::text OR mj.data->>'revision' IS NULL)
          )
          AND NOT (
            s.outcome = 'pending'
            AND s.last_attempted_revision IS NULL
            AND EXISTS (
              SELECT 1 FROM minion_jobs mj
               WHERE mj.name = 'facts-absorb'
                 AND mj.idempotency_key LIKE 'facts-absorb:write:%'
                 AND mj.status IN ('dead', 'failed')
                 AND mj.data->>'page_id' = p.id::text
                 AND mj.data->>'revision' = p.knowledge_revision::text
            )
          )
          AND (
            (
              s.pipeline_version <= $2::integer
              AND s.outcome IN ('pending', 'deferred', 'failed', 'uncertain_reconciling')
              AND (s.next_retry_at IS NULL OR s.next_retry_at <= now())
            )
            OR (
              s.outcome IN ('covered_populated', 'covered_empty', 'partial_truncated', 'skipped_policy')
              AND (
                s.covered_revision IS DISTINCT FROM p.knowledge_revision::text
                OR s.pipeline_version < $2::integer
              )
            )
            OR (
              s.outcome IN ('budget_exhausted', 'ambiguous_held')
              AND (
                (
                  s.last_attempted_revision IS DISTINCT FROM p.knowledge_revision::text
                  AND COALESCE(s.write_policy->>'authority_revision', s.write_policy->>'pending_revision') IS DISTINCT FROM p.knowledge_revision::text
                )
                OR s.pipeline_version < $2::integer
              )
            )
            OR (
              (s.page_id IS NULL OR s.outcome IS NULL)
              AND (SELECT since_at FROM cutoff) IS NOT NULL
              AND p.updated_at > (SELECT since_at FROM cutoff)
            )
          )
        ORDER BY COALESCE(s.next_retry_at, s.first_pending_at, p.updated_at) ASC, p.id ASC
        LIMIT $4::integer`,
      [pipeline, pipelineVersion, FACTS_DURABLE_SINCE_KEY, limit],
    );

  return rows.map((r) => ({
    page_id: Number(r.page_id),
    source_id: String(r.source_id),
    slug: String(r.slug),
    type: String(r.type),
    knowledge_revision: String(r.knowledge_revision),
    pipeline_version: Number(r.pipeline_version ?? 1),
    outcome: r.outcome == null ? null : (String(r.outcome) as DerivedCoverageOutcome),
    covered_revision: r.covered_revision == null ? null : String(r.covered_revision),
    last_attempted_revision: r.last_attempted_revision == null ? null : String(r.last_attempted_revision),
    authority_request_id: r.authority_request_id == null ? null : String(r.authority_request_id),
    write_policy: parseWritePolicy(r.write_policy),
    policy_hash: r.policy_hash == null ? null : String(r.policy_hash),
    provider_batch_ref: r.provider_batch_ref == null ? null : String(r.provider_batch_ref),
    dispatched_at: isoOrNull(r.dispatched_at),
    in_flight_attempt_id: r.in_flight_attempt_id == null ? null : String(r.in_flight_attempt_id),
    in_flight_lease_expires_at: isoOrNull(r.in_flight_lease_expires_at),
    failure_budget_spent: Number(r.failure_budget_spent ?? 0),
    consecutive_failures: Number(r.consecutive_failures ?? 0),
    last_error_code: r.last_error_code == null ? null : String(r.last_error_code),
  }));
}

export async function readFactsCoverageHealthSql(
  engine: BrainEngine,
  sourceIds?: readonly string[] | null,
  stalledMs = 3_600_000,
): Promise<SourceFactsCoverageHealth[]> {
  if (sourceIds != null && sourceIds.length === 0) return [];
  const stalledSeconds = Math.max(1, Math.floor(stalledMs / 1_000));
  const filterSources = sourceIds != null ? [...sourceIds] : null;
  const rows = await engine.executeRaw<{
    source_id: string;
    pending_stalled: string | number;
    deferred_stalled: string | number;
    failed_stalled: string | number;
    uncertain_reconciling: string | number;
    budget_exhausted: string | number;
    ambiguous_held: string | number;
    oldest_pending_at: string | Date | null;
  }>(
    `SELECT p.source_id,
            COUNT(*) FILTER (WHERE s.outcome = 'pending' AND COALESCE(s.first_pending_at, s.updated_at) <= now() - ($1::double precision * interval '1 second')) AS pending_stalled,
            COUNT(*) FILTER (WHERE s.outcome = 'deferred' AND COALESCE(s.first_pending_at, s.updated_at) <= now() - ($1::double precision * interval '1 second')) AS deferred_stalled,
            COUNT(*) FILTER (WHERE s.outcome = 'failed' AND COALESCE(s.first_pending_at, s.last_attempted_at, s.updated_at) <= now() - ($1::double precision * interval '1 second')) AS failed_stalled,
            COUNT(*) FILTER (WHERE s.outcome = 'uncertain_reconciling') AS uncertain_reconciling,
            COUNT(*) FILTER (WHERE s.outcome = 'budget_exhausted') AS budget_exhausted,
            COUNT(*) FILTER (WHERE s.outcome = 'ambiguous_held') AS ambiguous_held,
            MIN(COALESCE(s.first_pending_at, s.last_attempted_at, s.updated_at)) AS oldest_pending_at
       FROM page_extraction_state s
       JOIN pages p ON p.id = s.page_id AND p.deleted_at IS NULL
       JOIN sources src ON src.id = p.source_id
      WHERE s.pipeline = 'facts_backstop'
        AND s.outcome IN ('pending', 'deferred', 'failed', 'uncertain_reconciling', 'budget_exhausted', 'ambiguous_held')
        AND NOT COALESCE(src.archived, false)
        AND NOT COALESCE(src.config->>'guest' = 'true', false)
        AND NOT EXISTS (SELECT 1 FROM guest_sources gs WHERE gs.source_id = p.source_id)
        AND NOT EXISTS (SELECT 1 FROM guest_marks gm WHERE gm.page_id = p.id)
        AND NOT (pg_catalog.row_security_active('guest_sources') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol WHERE pol.polrelid = 'guest_sources'::regclass::oid AND pol.polpermissive AND pol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(pol.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END)))
        AND NOT (pg_catalog.row_security_active('guest_marks') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol WHERE pol.polrelid = 'guest_marks'::regclass::oid AND pol.polpermissive AND pol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(pol.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END)))
        AND ($2::text[] IS NULL OR p.source_id = ANY($2::text[]))
      GROUP BY p.source_id
     HAVING COUNT(*) FILTER (WHERE s.outcome = 'pending' AND COALESCE(s.first_pending_at, s.updated_at) <= now() - ($1::double precision * interval '1 second')) > 0
         OR COUNT(*) FILTER (WHERE s.outcome = 'deferred' AND COALESCE(s.first_pending_at, s.updated_at) <= now() - ($1::double precision * interval '1 second')) > 0
         OR COUNT(*) FILTER (WHERE s.outcome = 'failed' AND COALESCE(s.first_pending_at, s.last_attempted_at, s.updated_at) <= now() - ($1::double precision * interval '1 second')) > 0
         OR COUNT(*) FILTER (WHERE s.outcome = 'uncertain_reconciling') > 0
         OR COUNT(*) FILTER (WHERE s.outcome = 'budget_exhausted') > 0
         OR COUNT(*) FILTER (WHERE s.outcome = 'ambiguous_held') > 0
      ORDER BY p.source_id`,
    [stalledSeconds, filterSources],
  );
  return rows.map((r) => ({
    source_id: String(r.source_id),
    pending_stalled: Number(r.pending_stalled ?? 0),
    deferred_stalled: Number(r.deferred_stalled ?? 0),
    failed_stalled: Number(r.failed_stalled ?? 0),
    uncertain_reconciling: Number(r.uncertain_reconciling ?? 0),
    budget_exhausted: Number(r.budget_exhausted ?? 0),
    ambiguous_held: Number(r.ambiguous_held ?? 0),
    oldest_pending_at: isoOrNull(r.oldest_pending_at),
  }));
}

export async function probeCutCFactsReceiptsSql(
  engine: BrainEngine,
  params: {
    pageId: number;
    sourceId: string;
    slug: string;
    readRevision: string;
    dispatchedAt: string;
    bodySha256?: string | null;
    bodySha256Candidates?: readonly string[] | null;
    providerBatchRef?: string | null;
    authorityRequestId?: string | null;
    segmented?: boolean;
  },
): Promise<CutCFactsReceiptProbe> {
  const [completedJob] = await engine.executeRaw<{ cnt: string | number }>(
    `SELECT COUNT(*) AS cnt
       FROM minion_jobs
      WHERE name = 'facts-absorb'
        AND status = 'completed'
        AND finished_at IS NOT NULL
        AND finished_at >= $3::timestamptz
        AND data->>'page_id' = $1::text
        AND data->>'revision' = $2::text
        AND (
          result IS NULL
          OR (
            result->>'skipped' IS NULL
            AND result->>'skipped_reason' IS NULL
            AND result->>'segmented_stop' IS NULL
            AND COALESCE((result->>'fence_refused')::int, 0) = 0
            AND (
              result->'refused' IS NULL
              OR jsonb_typeof(result->'refused') <> 'array'
              OR jsonb_array_length(result->'refused') = 0
            )
          )
        )`,
    [String(params.pageId), params.readRevision, params.dispatchedAt],
  );
  const completedCount = Number(completedJob?.cnt ?? 0);
  if (completedCount > 0) {
    return {
      landed: true, inProgress: false, terminalFailure: false,
      matchedCount: completedCount, source: 'completed_job',
      batchState: null, itemState: null,
    };
  }

  // Per-page remote batch proof via model_batch_attempts + model_batch_items:
  // never infer per-page success from batch-level collected/deleted state.
  if (params.providerBatchRef) {
    const [batchRow] = await engine.executeRaw<{ id: string; state: string }>(
      `SELECT id, state FROM model_batches WHERE id = $1::text OR provider_batch_id = $1::text LIMIT 1`,
      [params.providerBatchRef],
    );
    if (batchRow) {
      const [itemRow] = await engine.executeRaw<{
        item_state: string;
        applied_at: string | Date | null;
        publication_ref: string | null;
        attempt_outcome: string | null;
      }>(
        `SELECT i.state AS item_state,
                i.applied_at,
                i.publication_ref,
                a.outcome AS attempt_outcome
           FROM model_batch_attempts a
           JOIN model_batch_items i ON i.id = a.item_id
          WHERE a.batch_id = $1::text
            AND i.source_id = $2::text
            AND i.origin_kind = 'page'
            AND i.origin_key IN ($3::text, $4::text)
          ORDER BY i.id DESC
          LIMIT 1`,
        [batchRow.id, params.sourceId, params.slug, String(params.pageId)],
      );

      if (itemRow) {
        const iState = String(itemRow.item_state);
        const aOutcome = itemRow.attempt_outcome == null ? null : String(itemRow.attempt_outcome);
        const hasApplyProof = itemRow.applied_at != null || (itemRow.publication_ref != null && itemRow.publication_ref.length > 0);
        if (iState === 'applied' && (hasApplyProof || aOutcome === 'succeeded')) {
          return {
            landed: true, inProgress: false, terminalFailure: false,
            matchedCount: 1, source: 'remote_batch_item',
            batchState: batchRow.state, itemState: iState,
          };
        }
        if (iState === 'queued' || iState === 'in_batch' || iState === 'succeeded' || iState === 'publishing') {
          return {
            landed: false, inProgress: true, terminalFailure: false,
            matchedCount: 0, source: 'remote_batch_item',
            batchState: batchRow.state, itemState: iState,
          };
        }
        return {
          landed: false, inProgress: false, terminalFailure: true,
          matchedCount: 0, source: 'remote_batch_item',
          batchState: batchRow.state, itemState: iState,
        };
      }

      if (
        batchRow.state === 'preparing'
        || batchRow.state === 'unknown_submission'
        || batchRow.state === 'in_progress'
        || batchRow.state === 'ended'
      ) {
        return {
          landed: false, inProgress: true, terminalFailure: false,
          matchedCount: 0, source: 'remote_batch_item',
          batchState: batchRow.state, itemState: null,
        };
      }
      return {
        landed: false, inProgress: false, terminalFailure: true,
        matchedCount: 0, source: 'remote_batch_item',
        batchState: batchRow.state, itemState: null,
      };
    }
  }

  if (!params.segmented) {
    const completions = await engine.executeRaw<{ state: string; entity_requests: number }>(`
      SELECT state,
             COALESCE((outcome->>'entity_requests')::int, 0) AS entity_requests
        FROM persistence_requests
       WHERE source_id = $1::text
         AND slug = '__managed_facts_complete__'
         AND operation = 'extract_facts'
         AND created_at >= $2::timestamptz
         AND intent IS NOT NULL
         AND intent->>'segmentedWindowKey' IS NULL
         AND (
           ($5::text IS NOT NULL AND intent->>'originalRequestId' = $5::text)
           OR (
             $5::text IS NULL
             AND intent->>'originalRequestId' IS NULL
             AND intent->'origin'->>'pageId' = $3::text
             AND intent->'origin'->>'slug' = $4::text
             AND intent->'origin'->>'revision' = $6::text
           )
         )
       ORDER BY sequence ASC
       LIMIT 20
    `, [params.sourceId, params.dispatchedAt, String(params.pageId), params.slug, params.authorityRequestId ?? null, params.readRevision]);
    if (completions.length > 0) {
      const inProgressRow = completions.find((r) =>
        r.state === 'queued'
        || r.state === 'deferred'
        || r.state === 'running'
        || r.state === 'recovering',
      );
      if (inProgressRow) {
        return {
          landed: false, inProgress: true, terminalFailure: false,
          matchedCount: 0,
          source: 'managed_facts_completion',
          batchState: inProgressRow.state, itemState: null,
        };
      }
      const rootRow = completions[0]!;
      const hasFailedSibling = completions.some((r) => r.state !== 'committed');
      if (rootRow.state === 'committed' && !hasFailedSibling) {
        return {
          landed: true, inProgress: false, terminalFailure: false,
          matchedCount: Math.max(1, Number(rootRow.entity_requests ?? 0)),
          source: 'managed_facts_completion',
          batchState: null, itemState: null,
        };
      }
      const committedFollowUp = [...completions].reverse().find((r) => r.state === 'committed');
      if (committedFollowUp && params.authorityRequestId) {
        return {
          landed: false, inProgress: false, terminalFailure: false,
          matchedCount: Math.max(1, Number(committedFollowUp.entity_requests ?? 0)),
          source: 'managed_facts_completion',
          batchState: null, itemState: null,
          needsBatchChainVerification: true,
        };
      }
    }
  }

  const shaCandidates = params.bodySha256Candidates?.length
    ? [...params.bodySha256Candidates]
    : (params.bodySha256 ? [params.bodySha256] : []);
  if (shaCandidates.length > 0) {
    const [wm] = await engine.executeRaw<{ matched: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM page_extraction_state
          WHERE page_id = $1::integer
            AND pipeline = 'facts_backstop'
            AND watermark_sha256 = ANY($2::text[])
            AND watermark_updated_at IS NOT NULL
            AND watermark_updated_at >= $3::timestamptz
       ) AS matched`,
      [params.pageId, shaCandidates, params.dispatchedAt],
    );
    if (wm?.matched) {
      return {
        landed: true, inProgress: false, terminalFailure: false,
        matchedCount: 1, source: 'watermark',
        batchState: null, itemState: null,
      };
    }
  }

  return {
    landed: false, inProgress: false, terminalFailure: false,
    matchedCount: 0, source: 'none',
    batchState: null, itemState: null,
  };
}

export async function resetHeldDerivedCoverageForRetrySql(
  engine: BrainEngine,
  params: {
    pageId?: number | null;
    sourceId?: string | null;
    slug?: string | null;
    expectedRevision?: string | null;
    expectedAuthorityRequestId?: string | null;
    expectedExtractableHash?: string | null;
    computeExtractableHash?: (compiledTruth: string) => string;
    pipeline?: DerivedPipeline;
    mode?: 'all' | 'transient_budget_only';
    jobId?: number | string | null;
  },
): Promise<number> {
  if (!(await probeDerivedCoverageSchemaSql(engine))) return 0;
  const pipeline = params.pipeline ?? 'facts_backstop';
  const mode = params.mode ?? 'all';
  const sameOwner = params.jobId != null ? `job:${params.jobId}` : null;
  const expectedRev = params.expectedRevision ?? null;
  const expectedAuthId =
    params.expectedAuthorityRequestId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(params.expectedAuthorityRequestId)
      ? params.expectedAuthorityRequestId
      : null;

  return engine.transaction(async (tx) => {
    let targetPageId = params.pageId ?? null;
    let liveRev: string | null = null;
    let liveBodyStorage: string | null = null;
    let liveBodyGen: string | null = null;
    if (targetPageId != null) {
      const [live] = await tx.executeRaw<{ id: number; rev: string | null; body_storage: string | null; body_generation: number | null }>(
        `SELECT id, knowledge_revision::text AS rev, body_storage, body_generation FROM pages WHERE id = $1::integer AND deleted_at IS NULL FOR SHARE`,
        [targetPageId],
      );
      if (!live) return 0;
      liveRev = live.rev;
      liveBodyStorage = live.body_storage;
      liveBodyGen = live.body_generation == null ? null : String(live.body_generation);
    } else if (params.slug) {
      const [live] = await tx.executeRaw<{ id: number; rev: string | null; body_storage: string | null; body_generation: number | null }>(
        `SELECT id, knowledge_revision::text AS rev, body_storage, body_generation FROM pages WHERE source_id = $1::text AND slug = $2::text AND deleted_at IS NULL FOR SHARE`,
        [params.sourceId ?? 'default', params.slug],
      );
      if (!live) return 0;
      targetPageId = Number(live.id);
      liveRev = live.rev;
      liveBodyStorage = live.body_storage;
      liveBodyGen = live.body_generation == null ? null : String(live.body_generation);
    }
    if (targetPageId == null) return 0;

    let liveExtractableHash = params.expectedExtractableHash ?? null;
    if (
      liveExtractableHash == null
      && expectedRev !== null
      && liveRev !== null
      && liveRev !== expectedRev
      && liveBodyStorage !== 'segmented'
      && params.computeExtractableHash
    ) {
      const { truth } = await inlineRegions(tx, targetPageId);
      liveExtractableHash = params.computeExtractableHash(truth);
    }
    const liveSegmentedGen = liveBodyStorage === 'segmented' ? liveBodyGen : null;

    const rows = await tx.executeRaw<{ page_id: number }>(
      `UPDATE page_extraction_state
          SET outcome = 'pending',
              failure_budget_spent = 0,
              consecutive_failures = 0,
              last_error_code = NULL,
              write_policy = write_policy - 'shutdown_retry_used',
              next_retry_at = NULL,
              first_pending_at = now(),
              dispatched_at = NULL,
              provider_batch_ref = NULL,
              in_flight_owner = NULL,
              in_flight_lease_expires_at = NULL,
              in_flight_attempt_id = NULL,
              in_flight_idempotency_key = NULL,
              updated_at = now()
        WHERE page_id = $1::integer
          AND pipeline = $2::text
          AND (
            $5::text IS NULL
            OR (
              $6::text = $5::text
              AND (
                COALESCE(last_attempted_revision, covered_revision) IS NULL
                OR COALESCE(last_attempted_revision, covered_revision) = $5::text
                OR write_policy->>'authority_revision' = $5::text
                OR write_policy->>'pending_revision' = $5::text
              )
            )
            OR (
              $6::text IS NOT NULL
              AND (
                last_attempted_revision = $5::text
                OR (last_attempted_revision IS NOT NULL AND write_policy->>'claimed_revision' = $5::text)
              )
              AND (
                write_policy->>'authority_revision' = $6::text
                OR write_policy->>'pending_revision' = $6::text
                OR ($7::text IS NOT NULL AND write_policy->>'authority_extractable_hash' = $7::text)
                OR ($9::text IS NOT NULL AND write_policy->>'authority_body_generation' = $9::text)
              )
            )
            OR (
              $6::text IS NOT NULL
              AND $8::uuid IS NOT NULL
              AND authority_request_id = $8::uuid
              AND write_policy->>'authority_revision' = $6::text
            )
          )
          AND NOT (
            in_flight_attempt_id IS NOT NULL
            AND in_flight_lease_expires_at > now()
            AND ($4::text IS NULL OR in_flight_owner <> $4::text)
          )
          AND (
            ($3::text = 'all' AND outcome IN ('budget_exhausted', 'ambiguous_held', 'failed'))
            OR (
              $3::text = 'transient_budget_only'
              AND outcome = 'budget_exhausted'
              AND dispatched_at IS NULL
              AND provider_batch_ref IS NULL
              AND COALESCE(last_error_code, '') NOT IN ('write_refused', 'unrecoverable')
            )
          )
        RETURNING page_id`,
      [targetPageId, pipeline, mode, sameOwner, expectedRev, liveRev, liveExtractableHash, expectedAuthId, liveSegmentedGen],
    );
    return rows.length;
  });
}

export async function hasLiveFactsWorkForRevisionSql(
  engine: BrainEngine,
  pageId: number,
  revision: string,
): Promise<boolean> {
  const [row] = await engine.executeRaw<{ live: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM persistence_effects
        WHERE kind = 'facts-backstop'
          AND state IN ('queued', 'running')
          AND data->>'page_id' = $1::text
          AND revision::text = $2::text
     ) OR EXISTS (
       SELECT 1 FROM minion_jobs
        WHERE name = 'facts-absorb'
          AND status IN ('waiting', 'delayed', 'paused', 'waiting-children', 'active')
          AND data->>'page_id' = $1::text
          AND (data->>'revision' = $2::text OR data->>'revision' IS NULL)
     ) AS live`,
    [String(pageId), revision],
  );
  return Boolean(row?.live);
}

export async function readPersistenceRequestByIdSql<T>(
  engine: BrainEngine,
  requestId: string,
): Promise<T | null> {
  const [row] = await engine.executeRaw<T>(
    `SELECT * FROM persistence_requests WHERE id = $1::uuid`,
    [requestId],
  );
  return row ?? null;
}

export async function clearTerminalReconcileIdempotencyKeySql(
  engine: BrainEngine,
  idempotencyKey: string,
): Promise<void> {
  await engine.executeRaw(
    `UPDATE minion_jobs SET idempotency_key = NULL WHERE idempotency_key = $1::text AND status IN ('completed', 'failed', 'dead')`,
    [idempotencyKey],
  );
}

export async function commitExtractionWatermarkLegacySql(
  engine: BrainEngine,
  args: unknown[],
): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, watermark_bytes, watermark_sha256, input_truncated, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, now())
     ON CONFLICT (page_id, pipeline) DO UPDATE SET pipeline_version = GREATEST(page_extraction_state.pipeline_version, EXCLUDED.pipeline_version),
       watermark_bytes = EXCLUDED.watermark_bytes, watermark_sha256 = EXCLUDED.watermark_sha256,
       input_truncated = CASE WHEN $7 THEN page_extraction_state.input_truncated ELSE EXCLUDED.input_truncated END,
       updated_at = now()`,
    args,
  );
}

export async function clearExtractionReceiptLegacySql(
  engine: BrainEngine,
  pageId: number,
  pipeline: string,
): Promise<void> {
  await engine.executeRaw(
    `UPDATE page_extraction_state
        SET input_truncated = NULL,
            watermark_bytes = NULL,
            watermark_sha256 = NULL,
            updated_at = now()
      WHERE page_id = $1 AND pipeline = $2`,
    [pageId, pipeline],
  );
}

/**
 * Stranded recovery skip optimization: returns true when durable coverage already
 * proves the page should not be automatically requeued (live lease, Cut C mark,
 * held/reconciling, or terminally covered for the job's revision).
 */
export async function hasBlockedDerivedCoverageForStrandedRetrySql(
  engine: BrainEngine,
  pageId: number,
  revision?: string | null,
  pipeline: DerivedPipeline = 'facts_backstop',
): Promise<boolean> {
  if (!(await probeDerivedCoverageSchemaSql(engine))) return false;
  const rev = revision ?? null;
  const [row] = await engine.executeRaw<{ blocked: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM page_extraction_state s
         JOIN pages p ON p.id = s.page_id AND p.deleted_at IS NULL
        WHERE s.page_id = $1::integer
          AND s.pipeline = $2::text
          AND (
            (s.in_flight_attempt_id IS NOT NULL AND s.in_flight_lease_expires_at > now())
            OR (
              (s.dispatched_at IS NOT NULL OR s.provider_batch_ref IS NOT NULL)
              AND (
                $3::text IS NULL
                OR s.last_attempted_revision = $3::text
                OR s.write_policy->>'authority_revision' = $3::text
                OR s.write_policy->>'pending_revision' = $3::text
                OR s.last_attempted_revision = p.knowledge_revision::text
                OR s.write_policy->>'authority_revision' = p.knowledge_revision::text
                OR s.write_policy->>'pending_revision' = p.knowledge_revision::text
              )
            )
            OR (
              s.outcome IN ('ambiguous_held', 'uncertain_reconciling', 'budget_exhausted')
              AND (
                $3::text IS NULL
                OR s.last_attempted_revision = $3::text
                OR s.write_policy->>'authority_revision' = $3::text
                OR s.write_policy->>'pending_revision' = $3::text
                OR s.last_attempted_revision = p.knowledge_revision::text
                OR s.write_policy->>'authority_revision' = p.knowledge_revision::text
                OR s.write_policy->>'pending_revision' = p.knowledge_revision::text
              )
            )
            OR (
              s.outcome IN ('covered_populated', 'covered_empty', 'partial_truncated', 'skipped_policy')
              AND s.covered_revision = COALESCE($3::text, p.knowledge_revision::text)
            )
          )
     ) AS blocked`,
    [pageId, pipeline, rev],
  );
  return Boolean(row?.blocked);
}

/**
 * Dead-absorb retry skip predicate: returns true when durable coverage blocks
 * automated dead-job resubmission (ambiguous_held, uncertain_reconciling, live lease,
 * active Cut C dispatch/batch mark, terminal covered, or non-transient write_refused/unrecoverable
 * budget_exhausted). Allows transient budget_exhausted with no Cut C state so recovery can unhold it.
 */
export type DeadRetryCoverageDisposition = 'eligible' | 'blocked' | 'covered';

export async function classifyDerivedCoverageForDeadRetrySql(
  engine: BrainEngine,
  target: number | { pageId?: number | null; sourceId?: string | null; slug?: string | null },
  revision?: string | null,
  pipeline: DerivedPipeline = 'facts_backstop',
): Promise<DeadRetryCoverageDisposition> {
  if (!(await probeDerivedCoverageSchemaSql(engine))) return 'eligible';
  const pageId = typeof target === 'number' ? target : (target.pageId ?? null);
  const sourceId = typeof target === 'number' ? null : (target.sourceId ?? 'default');
  const slug = typeof target === 'number' ? null : (target.slug ?? null);
  if (pageId === null && !slug) return 'eligible';
  const rev = revision ?? null;
  const [row] = await engine.executeRaw<{ state: DeadRetryCoverageDisposition }>(
    `SELECT CASE
       WHEN (
         (s.in_flight_attempt_id IS NOT NULL AND s.in_flight_lease_expires_at > now())
         OR (
           (s.dispatched_at IS NOT NULL OR s.provider_batch_ref IS NOT NULL)
           AND (
             $3::text IS NULL
             OR s.last_attempted_revision = $3::text
             OR s.write_policy->>'authority_revision' = $3::text
             OR s.write_policy->>'pending_revision' = $3::text
             OR s.write_policy->>'claimed_revision' = $3::text
             OR s.last_attempted_revision = p.knowledge_revision::text
             OR s.write_policy->>'authority_revision' = p.knowledge_revision::text
             OR s.write_policy->>'pending_revision' = p.knowledge_revision::text
           )
         )
         OR (
           s.outcome IN ('ambiguous_held', 'uncertain_reconciling')
           AND (
             $3::text IS NULL
             OR s.last_attempted_revision = $3::text
             OR s.write_policy->>'authority_revision' = $3::text
             OR s.write_policy->>'pending_revision' = $3::text
             OR s.write_policy->>'claimed_revision' = $3::text
             OR s.last_attempted_revision = p.knowledge_revision::text
             OR s.write_policy->>'authority_revision' = p.knowledge_revision::text
             OR s.write_policy->>'pending_revision' = p.knowledge_revision::text
           )
         )
         OR (
           s.outcome = 'budget_exhausted'
           AND COALESCE(s.last_error_code, '') IN ('write_refused', 'unrecoverable')
           AND (
             $3::text IS NULL
             OR s.last_attempted_revision = $3::text
             OR s.write_policy->>'authority_revision' = $3::text
             OR s.write_policy->>'pending_revision' = $3::text
             OR s.write_policy->>'claimed_revision' = $3::text
             OR s.last_attempted_revision = p.knowledge_revision::text
             OR s.write_policy->>'authority_revision' = p.knowledge_revision::text
             OR s.write_policy->>'pending_revision' = p.knowledge_revision::text
           )
         )
       ) THEN 'blocked'
       WHEN (
         s.outcome IN ('covered_populated', 'covered_empty', 'partial_truncated', 'skipped_policy')
         AND (
           s.covered_revision = COALESCE($3::text, p.knowledge_revision::text)
           OR ($3::text IS NOT NULL AND s.covered_revision = p.knowledge_revision::text)
         )
       ) THEN 'covered'
       ELSE 'eligible'
     END AS state
       FROM page_extraction_state s
       JOIN pages p ON p.id = s.page_id AND p.deleted_at IS NULL
      WHERE (
              ($1::integer IS NOT NULL AND s.page_id = $1::integer)
              OR ($1::integer IS NULL AND p.source_id = $4::text AND p.slug = $5::text)
            )
        AND s.pipeline = $2::text
      LIMIT 1`,
    [pageId, pipeline, rev, sourceId, slug],
  );
  return row?.state ?? 'eligible';
}

export async function isDerivedCoverageBlockedForDeadRetrySql(
  engine: BrainEngine,
  target: number | { pageId?: number | null; sourceId?: string | null; slug?: string | null },
  revision?: string | null,
  pipeline: DerivedPipeline = 'facts_backstop',
): Promise<boolean> {
  return (await classifyDerivedCoverageForDeadRetrySql(engine, target, revision, pipeline)) !== 'eligible';
}

/**
 * Detects PostgreSQL RLS hiding rows from SELECT on page_extraction_state (or guest_sources/guest_marks),
 * where PostgreSQL returns [] instead of SQLSTATE 42501.
 */
export async function isDerivedCoverageRlsHiddenSql(
  engine: BrainEngine,
): Promise<{ hidden: boolean; tables: string[] }> {
  const rows = await engine.executeRaw<{ tbl: string }>(
    `SELECT t.tbl
       FROM (VALUES ('page_extraction_state'), ('guest_sources'), ('guest_marks')) AS t(tbl)
      WHERE pg_catalog.to_regclass(t.tbl) IS NOT NULL
        AND pg_catalog.row_security_active(pg_catalog.to_regclass(t.tbl))
        AND NOT EXISTS (
          SELECT 1
            FROM pg_catalog.pg_policy pol
           WHERE pol.polrelid = pg_catalog.to_regclass(t.tbl)
             AND pol.polpermissive
             AND pol.polcmd::text IN ('*', 'r')
             AND EXISTS (
               SELECT 1
                 FROM pg_catalog.unnest(pol.polroles) AS r(id)
                WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END
             )
        )`,
    [],
  );
  const tables = rows.map(r => String(r.tbl));
  return { hidden: tables.length > 0, tables };
}
