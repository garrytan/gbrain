/**
 * Takes (typed/weighted/attributed claims), contradiction-probe runs + judge
 * cache, and synthesis evidence: one SQL implementation for both engines
 * (refactor wave 1, W1-core C12). Statement text is PostgresEngine's master
 * text (SQL-text golden `sql-text/takes.json`); PGLite runs the same
 * statements. The two JSONB batch writes keep master's executeRaw path
 * (executeRawJsonb over the executor, raw gauge on Postgres). Every read was
 * unscoped on master (EO4 inventory): reads take `LegacyUnscopedRead`.
 */
import { embedSkippedByOwnerSql } from '../embed-skip.ts';
import type {
  BatchOpts,
  TakeBatchInput, Take, TakesListOpts, TakeHit, StaleTakeRow,
  TakeEmbeddingInput, StaleTakeOpts,
  TakeResolution, SynthesisEvidenceInput,
  TakesScorecard, TakesScorecardOpts, CalibrationBucket, CalibrationCurveOpts,
} from '../engine.ts';
import { clampSearchLimit } from '../engine.ts';
import type { SearchOpts } from '../types.ts';
import { GBrainError } from '../types.ts';
import type { BatchAuditSite } from '../retry.ts';
import { executeRawJsonb } from '../sql-query.ts';
import { deriveResolutionTuple, finalizeScorecard } from '../takes-resolution.ts';
import { normalizeWeightForStorage } from '../takes-fence.ts';
import { buildTakeRows } from '../batch-rows.ts';
import { staleTakeRowToRow, takeRowToTake, takeHitRowToHit, tryParseEmbedding } from '../utils.ts';
import { ownerOnlyTakeAllowedSql, privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { takeEffectiveTimestampSql } from '../search/read-policy-sql.ts';
import { jsonbParam, type SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { sqlFragment, trustedSql } from './fragment.ts';
import { projectionEligibleSql, rederiveHiddenSql } from '../eligibility/sql.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';

/** The engine's batch retry wrapper (audit JSONL + backoff + reconnect live on the engine). */
export type BatchRetry = <T>(
  auditSite: BatchAuditSite,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  batchSize: number,
) => Promise<T>;

/**
 * Retried writes re-resolve the executor on every attempt: batchRetry may
 * reconnect the engine between attempts, swapping the connection (EO1).
 */
export type ExecutorSource = () => SqlExecutor;

export async function addTakesBatch(sql: ExecutorSource, batchRetry: BatchRetry, rowsIn: TakeBatchInput[], opts?: BatchOpts): Promise<number> {
    if (rowsIn.length === 0) return 0;
    // v0.42.26: takes is a batch primitive too — wrap in batchRetry so a
    // Supavisor circuit-breaker blip doesn't silently drop takes the way it
    // could before (links/timeline already had this; takes was the gap).
    return batchRetry(opts?.auditSite ?? 'addTakesBatch', opts?.signal, () => sql().transaction(tx => _addTakesBatchOnce(tx, rowsIn)), rowsIn.length);
  }

async function _addTakesBatchOnce(exec: SqlExecutor, rowsIn: TakeBatchInput[]): Promise<number> {
    // #1861: JSONB jsonb_to_recordset instead of unnest(${arr}::text[]). `claim`
    // is free LLM-extracted prose with the same array-literal crash hazard as
    // link context. JSONB additionally lets us declare NATIVE recordset column
    // types and emit JSON-native numbers/booleans, which retires the old
    // postgres-js ${actives}::text[]::boolean[] element-type workaround entirely.
    // Weight clamp/round + NUL-stripping live in buildTakeRows (shared w/ PGLite).
    // NOTE: ON CONFLICT here is DO UPDATE (not DO NOTHING) — an intra-batch
    // duplicate (page_id, row_num) errors, identical to the pre-#1861 unnest path.
    // A stored row that already holds the values is left unwritten (no trigger,
    // no updated_at bump) and still counts: every row is inserted, updated or
    // already current, else the statement throws.
    // A rewritten claim drops what was derived from the old one: its embedding,
    // its grade_takes verdicts and the grade that step gave it (#12739). A grade
    // someone else gave stays: it may be kept nowhere but here. The first statement
    // waits for a grade being saved on such a row, so the second one sees it.
    // It locks pages before takes, in lockPageKeys order, as page edits and grades do.
    const { rows, weightClamped } = buildTakeRows(rowsIn);
    if (weightClamped > 0) {
      process.stderr.write(`[takes] TAKES_WEIGHT_CLAMPED: ${weightClamped} row(s) had weight outside [0,1]; clamped\n`);
    }
    await executeRawJsonb(
      exec,
      `WITH v AS (SELECT * FROM jsonb_to_recordset(($1::jsonb)->'rows') AS r(page_id int, row_num int, claim text)),
       p AS MATERIALIZED (SELECT id FROM pages WHERE id IN (SELECT page_id FROM v) ORDER BY source_id COLLATE "C", slug COLLATE "C" FOR KEY SHARE)
       SELECT t.id FROM p JOIN takes t ON t.page_id = p.id JOIN v ON t.page_id = v.page_id AND t.row_num = v.row_num
       WHERE t.claim IS DISTINCT FROM v.claim ORDER BY t.id FOR UPDATE OF t`,
      [],
      [{ rows }],
    );
    await executeRawJsonb(
      exec,
      `WITH v AS (SELECT * FROM jsonb_to_recordset(($1::jsonb)->'rows') AS r(
         page_id int, row_num int, claim text, kind text, holder text, weight real,
         since_date text, until_date text, source text, superseded_by int, active boolean
       )), stale_verdicts AS (DELETE FROM take_grade_cache g USING v JOIN takes t ON t.page_id = v.page_id AND t.row_num = v.row_num
         WHERE g.take_id = t.id AND t.claim IS DISTINCT FROM v.claim)
       INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date, until_date, source, superseded_by, active)
       SELECT v.page_id, v.row_num, v.claim, v.kind, v.holder, v.weight,
              v.since_date, v.until_date, v.source, v.superseded_by, v.active
       FROM v
       ON CONFLICT (page_id, row_num) DO UPDATE SET
         embedding          = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim THEN NULL ELSE takes.embedding END,
         embedded_at        = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim THEN NULL ELSE takes.embedded_at END,
         embedding_model    = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim THEN NULL ELSE takes.embedding_model END,
         embedded_text_hash = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim THEN NULL ELSE takes.embedded_text_hash END,
         resolved_at      = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim AND takes.resolved_by = 'gbrain:grade_takes' THEN NULL ELSE takes.resolved_at END,
         resolved_quality = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim AND takes.resolved_by = 'gbrain:grade_takes' THEN NULL ELSE takes.resolved_quality END,
         resolved_outcome = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim AND takes.resolved_by = 'gbrain:grade_takes' THEN NULL ELSE takes.resolved_outcome END,
         resolved_source  = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim AND takes.resolved_by = 'gbrain:grade_takes' THEN NULL ELSE takes.resolved_source END,
         resolved_value   = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim AND takes.resolved_by = 'gbrain:grade_takes' THEN NULL ELSE takes.resolved_value END,
         resolved_unit    = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim AND takes.resolved_by = 'gbrain:grade_takes' THEN NULL ELSE takes.resolved_unit END,
         resolved_by      = CASE WHEN takes.claim IS DISTINCT FROM EXCLUDED.claim AND takes.resolved_by = 'gbrain:grade_takes' THEN NULL ELSE takes.resolved_by END,
         claim         = EXCLUDED.claim,
         kind          = EXCLUDED.kind,
         holder        = EXCLUDED.holder,
         weight        = EXCLUDED.weight,
         since_date    = EXCLUDED.since_date,
         until_date    = EXCLUDED.until_date,
         source        = EXCLUDED.source,
         superseded_by = EXCLUDED.superseded_by,
         active        = EXCLUDED.active,
         updated_at    = now()
       WHERE (takes.claim, takes.kind, takes.holder, takes.weight, takes.since_date, takes.until_date, takes.source, takes.superseded_by, takes.active)
         IS DISTINCT FROM (EXCLUDED.claim, EXCLUDED.kind, EXCLUDED.holder, EXCLUDED.weight, EXCLUDED.since_date, EXCLUDED.until_date,
           EXCLUDED.source, EXCLUDED.superseded_by, EXCLUDED.active)`,
      [],
      [{ rows }],
    );
    return rows.length;
  }

  /**
   * v0.32.6 — batched per-page active-takes fetch (P1). One round-trip
   * regardless of how many pages the caller passes. Honors holder allow-list
   * for MCP scope enforcement. Pages with no active takes get an empty array.
   */
export async function listActiveTakesForPages(
  exec: LegacyUnscopedRead,
    pageIds: number[],
    opts: { takesHoldersAllowList?: string[] } = {},
  ): Promise<Map<number, Take[]>> {
    const out = new Map<number, Take[]>();
    for (const pid of pageIds) out.set(pid, []);
    if (pageIds.length === 0) return out;
    const rows = (await exec.run(sqlFragment`
      SELECT t.*, p.slug AS page_slug
      FROM takes t
      JOIN pages p ON p.id = t.page_id
      WHERE t.page_id = ANY(${pageIds}::int[])
        AND t.active = true${takeEligibility(undefined)}
        AND (
          ${opts.takesHoldersAllowList ?? null}::text[] IS NULL
          OR t.holder = ANY(${opts.takesHoldersAllowList ?? null}::text[])
        )
      ORDER BY t.page_id, t.row_num
    `)).rows;
    for (const r of rows) {
      const take = takeRowToTake(r as Record<string, unknown>);
      const bucket = out.get(take.page_id);
      if (bucket) bucket.push(take);
    }
    return out;
  }

  /**
   * v0.32.6 — persist a contradiction-probe run row (M5). Idempotent on
   * run_id via ON CONFLICT DO NOTHING. Returns true iff a row was inserted.
   */
export async function writeContradictionsRun(exec: SqlExecutor, row: {
    run_id: string;
    judge_model: string;
    prompt_version: string;
    queries_evaluated: number;
    queries_with_contradiction: number;
    total_contradictions_flagged: number;
    wilson_ci_lower: number;
    wilson_ci_upper: number;
    judge_errors_total: number;
    cost_usd_total: number;
    duration_ms: number;
    source_tier_breakdown: Record<string, unknown>;
    report_json: Record<string, unknown>;
  }): Promise<boolean> {
    const result = await exec.run(sqlFragment`
      INSERT INTO eval_contradictions_runs (
        run_id, judge_model, prompt_version,
        queries_evaluated, queries_with_contradiction, total_contradictions_flagged,
        wilson_ci_lower, wilson_ci_upper, judge_errors_total,
        cost_usd_total, duration_ms,
        source_tier_breakdown, report_json
      ) VALUES (
        ${row.run_id}, ${row.judge_model}, ${row.prompt_version},
        ${row.queries_evaluated}, ${row.queries_with_contradiction}, ${row.total_contradictions_flagged},
        ${row.wilson_ci_lower}, ${row.wilson_ci_upper}, ${row.judge_errors_total},
        ${row.cost_usd_total}, ${row.duration_ms},
        ${jsonbParam(row.source_tier_breakdown)},
        ${jsonbParam(row.report_json)}
      )
      ON CONFLICT (run_id) DO NOTHING
    `);
    return result.affectedRows > 0;
  }

  /**
   * v0.32.6 — load probe runs from the last N days, newest first (M5).
   * Used by `trend` sub-subcommand and the doctor `contradictions` check.
   */
export async function loadContradictionsTrend(exec: LegacyUnscopedRead, days: number): Promise<Array<{
    run_id: string;
    ran_at: string;
    judge_model: string;
    queries_evaluated: number;
    queries_with_contradiction: number;
    total_contradictions_flagged: number;
    wilson_ci_lower: number;
    wilson_ci_upper: number;
    judge_errors_total: number;
    cost_usd_total: number;
    duration_ms: number;
    source_tier_breakdown: Record<string, unknown>;
    report_json: Record<string, unknown>;
  }>> {
    const cutoff = new Date(Date.now() - Math.max(0, days) * 86400000);
    const rows = (await exec.run(sqlFragment`
      SELECT run_id, ran_at, judge_model,
             queries_evaluated, queries_with_contradiction, total_contradictions_flagged,
             wilson_ci_lower, wilson_ci_upper, judge_errors_total,
             cost_usd_total, duration_ms,
             source_tier_breakdown, report_json
      FROM eval_contradictions_runs
      WHERE ran_at >= ${cutoff}
      ORDER BY ran_at DESC
    `)).rows;
    return rows.map((r) => ({
      run_id: r.run_id as string,
      ran_at: (r.ran_at instanceof Date ? r.ran_at.toISOString() : String(r.ran_at)),
      judge_model: r.judge_model as string,
      queries_evaluated: Number(r.queries_evaluated),
      queries_with_contradiction: Number(r.queries_with_contradiction),
      total_contradictions_flagged: Number(r.total_contradictions_flagged),
      wilson_ci_lower: Number(r.wilson_ci_lower),
      wilson_ci_upper: Number(r.wilson_ci_upper),
      judge_errors_total: Number(r.judge_errors_total),
      cost_usd_total: Number(r.cost_usd_total),
      duration_ms: Number(r.duration_ms),
      source_tier_breakdown: r.source_tier_breakdown as Record<string, unknown>,
      report_json: r.report_json as Record<string, unknown>,
    }));
  }

  /**
   * v0.32.6 — judge cache lookup (P2). Returns verdict JSON for a non-
   * expired row matching the full 5-component key, else NULL.
   */
export async function getContradictionCacheEntry(exec: LegacyUnscopedRead, key: {
    chunk_a_hash: string;
    chunk_b_hash: string;
    model_id: string;
    prompt_version: string;
    truncation_policy: string;
  }): Promise<Record<string, unknown> | null> {
    const rows = (await exec.run(sqlFragment`
      SELECT verdict
      FROM eval_contradictions_cache
      WHERE chunk_a_hash = ${key.chunk_a_hash}
        AND chunk_b_hash = ${key.chunk_b_hash}
        AND model_id = ${key.model_id}
        AND prompt_version = ${key.prompt_version}
        AND truncation_policy = ${key.truncation_policy}
        AND expires_at > now()
      LIMIT 1
    `)).rows;
    if (rows.length === 0) return null;
    return rows[0].verdict as Record<string, unknown>;
  }

  /**
   * v0.32.6 — judge cache upsert. ON CONFLICT DO UPDATE refreshes verdict +
   * slides expires_at forward; same-key re-runs are safe.
   */
export async function putContradictionCacheEntry(exec: SqlExecutor, opts: {
    chunk_a_hash: string;
    chunk_b_hash: string;
    model_id: string;
    prompt_version: string;
    truncation_policy: string;
    verdict: Record<string, unknown>;
    ttl_seconds?: number;
  }): Promise<void> {
    const ttl = Math.max(60, opts.ttl_seconds ?? 30 * 86400);
    const expiresAt = new Date(Date.now() + ttl * 1000);
    (await exec.run(sqlFragment`
      INSERT INTO eval_contradictions_cache (
        chunk_a_hash, chunk_b_hash, model_id, prompt_version, truncation_policy,
        verdict, expires_at
      ) VALUES (
        ${opts.chunk_a_hash}, ${opts.chunk_b_hash}, ${opts.model_id},
        ${opts.prompt_version}, ${opts.truncation_policy},
        ${jsonbParam(opts.verdict)}, ${expiresAt}
      )
      ON CONFLICT (chunk_a_hash, chunk_b_hash, model_id, prompt_version, truncation_policy)
      DO UPDATE SET
        verdict = EXCLUDED.verdict,
        expires_at = EXCLUDED.expires_at,
        created_at = now()
    `)).rows;
  }

  /** v0.32.6 — periodic sweep of expired cache rows. */
export async function sweepContradictionCache(exec: SqlExecutor): Promise<number> {
    const result = await exec.run(sqlFragment`
      DELETE FROM eval_contradictions_cache WHERE expires_at <= now()
    `);
    return result.affectedRows;
  }

function takeEligibility(policy: ReadEligibility | undefined) {
  return sqlFragment` AND ${trustedSql(policy ? projectionEligibleSql('takes', 't', policy) : rederiveHiddenSql('takes', 't'))}`;
}

export async function listTakes(exec: LegacyUnscopedRead, opts: TakesListOpts = {}): Promise<Take[]> {
    const limit = clampSearchLimit(opts.limit, 100, 500);
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const active = opts.active ?? true;
    // #2200-class: takes have no source_id of their own; scope via the page's
    // source_id (already JOINed). Array wins over scalar, matching sourceScopeOpts.
    const sourceFilter =
      opts.sourceIds && opts.sourceIds.length > 0
        ? sqlFragment`AND p.source_id = ANY(${opts.sourceIds}::text[])`
        : opts.sourceId
          ? sqlFragment`AND p.source_id = ${opts.sourceId}`
          : sqlFragment``;
    const rows = (await exec.run(sqlFragment`
      SELECT t.*, p.slug AS page_slug
      FROM takes t
      JOIN pages p ON p.id = t.page_id
      WHERE 1=1
        ${opts.excludePrivate ? trustedSql(`AND ${privatePagesFilterForCaller('p')}${ownerOnlyTakeAllowedSql('t')}`) : sqlFragment``}
        AND (${opts.page_id ?? null}::int   IS NULL OR t.page_id = ${opts.page_id ?? null}::int)
        AND (${opts.page_slug ?? null}::text IS NULL OR p.slug   = ${opts.page_slug ?? null}::text)
        AND (${opts.holder ?? null}::text   IS NULL OR t.holder  = ${opts.holder ?? null}::text)
        AND (${opts.kind ?? null}::text     IS NULL OR t.kind    = ${opts.kind ?? null}::text)
        AND (${active}::boolean IS NULL OR t.active = ${active}::boolean)
        AND (
          ${opts.resolved === undefined ? null : opts.resolved}::boolean IS NULL
          OR (${opts.resolved === undefined ? null : opts.resolved}::boolean = true  AND t.resolved_at IS NOT NULL)
          OR (${opts.resolved === undefined ? null : opts.resolved}::boolean = false AND t.resolved_at IS NULL)
        )
        AND (
          ${opts.takesHoldersAllowList ?? null}::text[] IS NULL
          OR t.holder = ANY(${opts.takesHoldersAllowList ?? null}::text[])
        )
        AND (${opts.sinceOnOrBefore ?? null}::text IS NULL OR (t.since_date IS NOT NULL AND NOT (
          t.since_date ~ '^[0-9]{4}-[0-9]{2}(-[0-9]{2})?$'
          AND (CASE WHEN length(t.since_date) = 7 THEN t.since_date || '-15' ELSE t.since_date END) > ${opts.sinceOnOrBefore ?? null}::text)))
        ${sourceFilter}${opts.excludeFacts ? sqlFragment` AND t.kind <> 'fact'` : sqlFragment``}${takeEligibility(opts.eligibility)}
      ORDER BY
        ${opts.ungradedFirst ? sqlFragment`EXISTS (SELECT 1 FROM take_grade_cache g WHERE g.take_id = t.id
          AND g.prompt_version = ${opts.ungradedFirst.promptVersion} AND g.judge_model_id = ${opts.ungradedFirst.judgeModelId}),` : sqlFragment``}
        CASE WHEN ${opts.sortBy ?? 'created_at'} = 'since_date' AND ${opts.oldestFirst ?? false}::boolean THEN t.since_date END ASC NULLS LAST,
        CASE WHEN ${opts.sortBy ?? 'created_at'} = 'weight'      THEN t.weight     END DESC NULLS LAST,
        CASE WHEN ${opts.sortBy ?? 'created_at'} = 'since_date' AND NOT ${opts.oldestFirst ?? false}::boolean THEN t.since_date END DESC NULLS LAST,
        CASE WHEN ${opts.sortBy ?? 'created_at'} = 'created_at'  THEN t.created_at END DESC NULLS LAST,
        t.id DESC
      LIMIT ${limit} OFFSET ${offset}
    `)).rows;
    return rows.map((r) => takeRowToTake(r as Record<string, unknown>));
  }

function takeActiveFilter(opts: Pick<SearchOpts, 'beforeDate' | 'beforeDateInclusive'>) {
  if (!opts.beforeDate) return sqlFragment`t.active`;
  const afterOp = opts.beforeDateInclusive ? '>' : '>=';
  return sqlFragment`(t.active = TRUE OR (t.superseded_by IS NOT NULL AND EXISTS (SELECT 1 FROM takes sup WHERE sup.page_id = t.page_id AND sup.row_num = t.superseded_by AND ${trustedSql(takeEffectiveTimestampSql('sup'))} ${trustedSql(afterOp)} ${opts.beforeDate}::text::timestamptz)))`;
}

function takeDateBoundsFilter(opts: Pick<SearchOpts, 'afterDate' | 'afterDateInclusive' | 'beforeDate' | 'beforeDateInclusive'>) {
  const afterFrag = opts.afterDate
    ? sqlFragment` AND ${trustedSql(takeEffectiveTimestampSql('t'))} ${trustedSql(opts.afterDateInclusive ? '>=' : '>')} ${opts.afterDate}::text::timestamptz`
    : sqlFragment``;
  const beforeFrag = opts.beforeDate
    ? sqlFragment` AND ${trustedSql(takeEffectiveTimestampSql('t'))} ${trustedSql(opts.beforeDateInclusive ? '<=' : '<')} ${opts.beforeDate}::text::timestamptz AND COALESCE(p.effective_date, p.updated_at, p.created_at) ${trustedSql(opts.beforeDateInclusive ? '<=' : '<')} ${opts.beforeDate}::text::timestamptz`
    : sqlFragment``;
  return sqlFragment`${afterFrag}${beforeFrag}`;
}

export async function searchTakes(exec: LegacyUnscopedRead, query: string, opts: SearchOpts & { takesHoldersAllowList?: string[]; sourceId?: string; sourceIds?: string[]; eligibility?: ReadEligibility } = {}): Promise<TakeHit[]> {
    const limit = clampSearchLimit(opts.limit, 30, 100);
    const sourceFilter = opts.sourceIds && opts.sourceIds.length > 0
      ? sqlFragment`AND p.source_id = ANY(${opts.sourceIds}::text[])`
      : opts.sourceId
        ? sqlFragment`AND p.source_id = ${opts.sourceId}`
        : sqlFragment``;
    const dateFilter = takeDateBoundsFilter(opts);
    const rows = (await exec.run(sqlFragment`
      SELECT t.id AS take_id, t.page_id, p.slug AS page_slug, t.row_num,
             t.claim, t.kind, t.holder, t.weight, t.since_date, t.until_date, t.source,
             word_similarity(${query}, t.claim)::real AS score
      FROM takes t
      JOIN pages p ON p.id = t.page_id
      WHERE ${takeActiveFilter(opts)}
        AND ${query} <% t.claim
        ${opts.excludePrivate ? trustedSql(`AND ${privatePagesFilterForCaller('p')}${ownerOnlyTakeAllowedSql('t')}`) : sqlFragment``}
        AND (
          ${opts.takesHoldersAllowList ?? null}::text[] IS NULL
          OR t.holder = ANY(${opts.takesHoldersAllowList ?? null}::text[])
        )
        ${sourceFilter}${takeEligibility(opts.eligibility)}${dateFilter}
      ORDER BY score DESC, t.weight DESC, t.id
      LIMIT ${limit}
    `)).rows;
    // #2450-class: int8 columns arrive as native BigInt from the pg driver;
    // coerce per-row (takeRowToTake precedent) so MCP/CLI JSON.stringify
    // doesn't crash the moment a search actually matches.
    return rows.map((r) => takeHitRowToHit(r as Record<string, unknown>));
  }

export async function searchTakesVector(
  exec: LegacyUnscopedRead,
    embedding: Float32Array,
    opts: SearchOpts & { takesHoldersAllowList?: string[]; sourceId?: string; sourceIds?: string[]; eligibility?: ReadEligibility } = {},
  ): Promise<TakeHit[]> {
    const limit = clampSearchLimit(opts.limit, 30, 100);
    const vec = `[${Array.from(embedding).join(',')}]`;
    const sourceFilter = opts.sourceIds && opts.sourceIds.length > 0
      ? sqlFragment`AND p.source_id = ANY(${opts.sourceIds}::text[])`
      : opts.sourceId
        ? sqlFragment`AND p.source_id = ${opts.sourceId}`
        : sqlFragment``;
    const rows = (await exec.run(sqlFragment`
      SELECT t.id AS take_id, t.page_id, p.slug AS page_slug, t.row_num,
             t.claim, t.kind, t.holder, t.weight, t.since_date, t.until_date, t.source,
             (1 - (t.embedding <=> ${vec}::vector))::real AS score
      FROM takes t
      JOIN pages p ON p.id = t.page_id
      WHERE ${takeActiveFilter(opts)}
        AND t.embedding IS NOT NULL
        ${opts.excludePrivate ? trustedSql(`AND ${privatePagesFilterForCaller('p')}${ownerOnlyTakeAllowedSql('t')}`) : sqlFragment``}
        AND (
          ${opts.takesHoldersAllowList ?? null}::text[] IS NULL
          OR t.holder = ANY(${opts.takesHoldersAllowList ?? null}::text[])
        )
        ${sourceFilter}${takeEligibility(opts.eligibility)}${takeDateBoundsFilter(opts)}
      ORDER BY t.embedding <=> ${vec}::vector
      LIMIT ${limit}
    `)).rows;
    // #2450-class: int8 columns arrive as native BigInt from the pg driver;
    // coerce per-row (takeRowToTake precedent) so MCP/CLI JSON.stringify
    // doesn't crash the moment a search actually matches.
    return rows.map((r) => takeHitRowToHit(r as Record<string, unknown>));
  }

export async function getTakeEmbeddings(exec: LegacyUnscopedRead, ids: number[]): Promise<Map<number, Float32Array>> {
    if (ids.length === 0) return new Map();
    const rows = (await exec.run(sqlFragment`
      SELECT id, embedding FROM takes WHERE id = ANY(${ids}::bigint[]) AND embedding IS NOT NULL
    `)).rows;
    const out = new Map<number, Float32Array>();
    for (const r of rows as unknown as Array<{ id: number; embedding: unknown }>) {
      const parsed = tryParseEmbedding(r.embedding);
      if (parsed) out.set(Number(r.id), parsed);
    }
    return out;
  }

/**
 * #5885 take vector lifecycle: an active take on a live page in an
 * unarchived source is stale when it has no vector, its vector was computed
 * from other claim text, or (when the caller names the target) another model
 * or width produced it. Legacy vectors with no recorded provenance are stale.
 */
function staleTakeWhere(opts?: StaleTakeOpts) {
  return sqlFragment`t.active
        AND p.deleted_at IS NULL
        AND NOT ${trustedSql(embedSkippedByOwnerSql('p'))}
        AND EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND NOT s.archived)
        AND (${opts?.sourceId ?? null}::text IS NULL OR p.source_id = ${opts?.sourceId ?? null}::text)
        AND (t.embedding IS NULL
          OR t.embedded_text_hash IS DISTINCT FROM md5(t.claim)
          OR (${opts?.model ?? null}::text IS NOT NULL AND t.embedding_model IS DISTINCT FROM ${opts?.model ?? null}::text)
          OR (${opts?.dims ?? null}::int IS NOT NULL AND vector_dims(t.embedding) <> ${opts?.dims ?? null}::int))`;
}

export async function countStaleTakes(exec: LegacyUnscopedRead, opts?: StaleTakeOpts): Promise<number> {
    const [row] = (await exec.run(sqlFragment`
      SELECT count(*)::int AS count FROM takes t JOIN pages p ON p.id = t.page_id
      WHERE ${staleTakeWhere(opts)}
    `)).rows;
    return Number((row as { count?: number } | undefined)?.count ?? 0);
  }

export async function listStaleTakes(exec: LegacyUnscopedRead, opts?: StaleTakeOpts): Promise<StaleTakeRow[]> {
    const rows = (await exec.run(sqlFragment`
      SELECT t.id AS take_id, p.slug AS page_slug, t.row_num, t.claim
      FROM takes t
      JOIN pages p ON p.id = t.page_id
      WHERE ${staleTakeWhere(opts)}
      ORDER BY t.id
      LIMIT 100000
    `)).rows;
    return rows.map((row) => staleTakeRowToRow(row as Record<string, unknown>));
  }

export async function updateTakeEmbeddings(
  sql: ExecutorSource,
  batchRetry: BatchRetry,
  rowsIn: TakeEmbeddingInput[],
  opts?: BatchOpts,
): Promise<number> {
  if (rowsIn.length === 0) return 0;
  return batchRetry(
    opts?.auditSite ?? 'updateTakeEmbeddings',
    opts?.signal,
    () => _updateTakeEmbeddingsOnce(sql(), rowsIn),
    rowsIn.length,
  );
}

async function _updateTakeEmbeddingsOnce(
  exec: SqlExecutor,
  rowsIn: TakeEmbeddingInput[],
): Promise<number> {
  const seen = new Set<number>();
  const rows = rowsIn.map(({ take_id, embedding, claim, model }) => {
    if (!Number.isInteger(take_id) || take_id <= 0) throw new Error(`invalid take_id: ${take_id}`);
    if (seen.has(take_id)) throw new Error(`duplicate take_id in embedding batch: ${take_id}`);
    seen.add(take_id);
    if (typeof claim !== 'string' || typeof model !== 'string' || model.length === 0) {
      throw new Error(`take embedding for take_id=${take_id} must name its claim text and model`);
    }
    const values = Array.from(embedding);
    if (values.length === 0 || values.some(v => !Number.isFinite(v))) {
      throw new Error(`invalid embedding for take_id=${take_id}`);
    }
    return { take_id, embedding: `[${values.join(',')}]`, claim, model };
  });
  // The claim compare discards a vector whose row was edited while it was in flight.
  const result = await executeRawJsonb(
      exec,
    `WITH updated AS (
       UPDATE takes AS t
          SET embedding = v.embedding::vector,
              embedded_at = now(),
              embedding_model = v.model,
              embedded_text_hash = md5(v.claim),
              updated_at = now()
         FROM jsonb_to_recordset(($1::jsonb)->'rows') AS v(take_id bigint, embedding text, claim text, model text)
        WHERE t.id = v.take_id AND t.active AND t.claim = v.claim
        RETURNING t.id
     )
     SELECT id FROM updated`,
    [],
    [{ rows }],
  );
  return result.length;
}

export async function updateTake(
  exec: SqlExecutor,
    pageId: number,
    rowNum: number,
    fields: { weight?: number; since_date?: string; source?: string },
  ): Promise<void> {
    let weight = fields.weight;
    if (weight !== undefined) {
      const norm = normalizeWeightForStorage(weight);
      if (norm.clamped) {
        process.stderr.write(`[takes] TAKES_WEIGHT_CLAMPED: updateTake clamped weight ${weight} → ${norm.weight}\n`);
      }
      weight = norm.weight;
    }
    const result = (await exec.run(sqlFragment`
      UPDATE takes SET
        weight     = COALESCE(${weight ?? null}::real, weight),
        since_date = COALESCE(${fields.since_date ?? null}::text, since_date),
        source     = COALESCE(${fields.source ?? null}::text, source),
        updated_at = now()
      WHERE page_id = ${pageId} AND row_num = ${rowNum}
      RETURNING 1
    `)).rows;
    if (result.length === 0) {
      throw new GBrainError('TAKE_ROW_NOT_FOUND', `take not found at page_id=${pageId} row=${rowNum}`, 'list takes for this page with `gbrain takes <slug>` to see valid row numbers');
    }
  }

export async function supersedeTake(
  exec: SqlExecutor,
    pageId: number,
    oldRow: number,
    newRow: Omit<TakeBatchInput, 'page_id' | 'row_num' | 'superseded_by'>,
  ): Promise<{ oldRow: number; newRow: number }> {
    return await exec.transaction(async (tx) => {
      const [existing] = (await tx.run(sqlFragment`
        SELECT resolved_at FROM takes WHERE page_id = ${pageId} AND row_num = ${oldRow}
      `)).rows;
      if (!existing) throw new GBrainError('TAKE_ROW_NOT_FOUND', `take not found at page_id=${pageId} row=${oldRow}`, 'list takes with `gbrain takes <slug>`');
      if ((existing as { resolved_at?: unknown }).resolved_at) {
        throw new GBrainError('TAKE_RESOLVED_IMMUTABLE', `take ${pageId}#${oldRow} is resolved`, 'resolved bets are immutable; add a new take instead');
      }
      const [maxRow] = (await tx.run(sqlFragment`SELECT COALESCE(MAX(row_num), 0) + 1 AS next FROM takes WHERE page_id = ${pageId}`)).rows;
      const newRowNum = Number((maxRow as { next?: number })?.next ?? 1);
      const wClamped = Math.max(0, Math.min(1, newRow.weight ?? 0.5));
      (await tx.run(sqlFragment`
        INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date, until_date, source, active)
        VALUES (${pageId}, ${newRowNum}, ${newRow.claim}, ${newRow.kind}, ${newRow.holder}, ${wClamped},
                ${newRow.since_date ?? null}::text, ${newRow.until_date ?? null}::text,
                ${newRow.source ?? null}, ${newRow.active ?? true})
      `)).rows;
      (await tx.run(sqlFragment`
        UPDATE takes SET active = false, superseded_by = ${newRowNum}, updated_at = now()
        WHERE page_id = ${pageId} AND row_num = ${oldRow}
      `)).rows;
      return { oldRow, newRow: newRowNum };
    }) as { oldRow: number; newRow: number };
  }

const alreadyResolved = (pageId: number, rowNum: number) =>
  new GBrainError('TAKE_ALREADY_RESOLVED', `take ${pageId}#${rowNum} already resolved`, 'resolution is immutable; add a new take to record a new outcome');

export async function resolveTake(exec: SqlExecutor, pageId: number, rowNum: number, resolution: TakeResolution): Promise<void> {
    const [existing] = (await exec.run(sqlFragment`SELECT resolved_at FROM takes WHERE page_id = ${pageId} AND row_num = ${rowNum}`)).rows;
    if (!existing) throw new GBrainError('TAKE_ROW_NOT_FOUND', `take not found at page_id=${pageId} row=${rowNum}`, 'list takes for this page with `gbrain takes <slug>` to see valid row numbers');
    if ((existing as { resolved_at?: unknown }).resolved_at) {
      throw alreadyResolved(pageId, rowNum);
    }
    // v0.30.0: derive (quality, outcome) tuple. quality wins when both set.
    // Schema CHECK enforces consistency as a defense-in-depth backstop.
    const { quality, outcome } = deriveResolutionTuple(resolution);
    // A grade another connection saved since the read above is kept: the UPDATE waits for it and then matches no row.
    const saved = (await exec.run(sqlFragment`
      UPDATE takes SET
        resolved_at      = now(),
        resolved_quality = ${quality}::text,
        resolved_outcome = ${outcome},
        resolved_value   = ${resolution.value ?? null}::real,
        resolved_unit    = ${resolution.unit ?? null}::text,
        resolved_source  = ${resolution.source ?? null}::text,
        resolved_by      = ${resolution.resolvedBy},
        updated_at       = now()
      WHERE page_id = ${pageId} AND row_num = ${rowNum} AND resolved_at IS NULL AND resolved_quality IS NULL
      RETURNING id
    `)).rows;
    if (!saved.length) throw alreadyResolved(pageId, rowNum);
  }

function scoringCohort(opts: TakesScorecardOpts | CalibrationCurveOpts, allowList: string[] | undefined) {
  const sources = opts.sourceIds?.length
    ? sqlFragment`AND p.source_id = ANY(${opts.sourceIds}::text[])`
    : opts.sourceId ? sqlFragment`AND p.source_id = ${opts.sourceId}` : sqlFragment``;
  return sqlFragment`active AND kind <> 'fact'
    ${opts.holder ? sqlFragment`AND holder = ${opts.holder}` : sqlFragment``}
    ${allowList ? sqlFragment`AND holder = ANY(${allowList}::text[])` : sqlFragment``}
    AND EXISTS (SELECT 1 FROM pages p JOIN sources s ON s.id = p.source_id
      WHERE p.id = takes.page_id AND p.deleted_at IS NULL AND NOT s.archived ${sources}
      ${opts.excludePrivate ? trustedSql(`AND ${privatePagesFilterForCaller('p')}`) : sqlFragment``})
    ${opts.excludePrivate ? trustedSql(ownerOnlyTakeAllowedSql('takes')) : sqlFragment``}`;
}

  /**
   * v0.30.0: aggregate scorecard. SQL-level allow-list filter (D4 fail-closed).
   * Hidden-holder rows contribute zero to aggregates. NULL allowList means
   * trusted caller (no filtering). Empty array → zero results.
   */
export async function getScorecard(exec: LegacyUnscopedRead, opts: TakesScorecardOpts, allowList: string[] | undefined): Promise<TakesScorecard> {
    const domainClause = opts.domainPrefix && opts.domainPrefixAlso?.length
      ? sqlFragment`AND EXISTS (SELECT 1 FROM pages p WHERE p.id = takes.page_id AND p.slug LIKE ANY(${[opts.domainPrefix, ...opts.domainPrefixAlso].map(prefix => prefix + '%')}::text[]))`
      : opts.domainPrefix
      ? sqlFragment`AND EXISTS (SELECT 1 FROM pages p WHERE p.id = takes.page_id AND p.slug LIKE ${opts.domainPrefix + '%'})`
      : sqlFragment``;
    const sinceClause = opts.since ? sqlFragment`AND since_date >= ${opts.since}` : sqlFragment``;
    const untilClause = opts.until ? sqlFragment`AND since_date <= ${opts.until}` : sqlFragment``;
    // v0.36.1.1 T1c: `resolved` deliberately filters to the 3-state subset
    // (correct|incorrect|partial) — NOT `resolved_quality IS NOT NULL` — so
    // historical comparisons against pre-v74 scorecards stay valid.
    // `unresolvable_count` is a sibling field counting the new 4th state.
    const rows = (await exec.run(sqlFragment`
      SELECT
        COUNT(*) FILTER (WHERE kind = 'bet')::int                                              AS total_bets,
        COUNT(*) FILTER (WHERE resolved_quality IN ('correct','incorrect','partial'))::int     AS resolved,
        COUNT(*) FILTER (WHERE resolved_quality = 'correct')::int                              AS correct,
        COUNT(*) FILTER (WHERE resolved_quality = 'incorrect')::int                            AS incorrect,
        COUNT(*) FILTER (WHERE resolved_quality = 'partial')::int                              AS partial,
        COUNT(*) FILTER (WHERE resolved_quality = 'unresolvable')::int                         AS unresolvable_count,
        AVG(
          CASE WHEN resolved_quality IN ('correct','incorrect')
               THEN POWER(weight - (CASE resolved_quality WHEN 'correct' THEN 1 ELSE 0 END), 2)
          END
        )::float                                                                               AS brier
      FROM takes
      WHERE ${scoringCohort(opts, allowList)} ${domainClause} ${sinceClause} ${untilClause}
    `)).rows;
    const r = rows[0] as { total_bets: number; resolved: number; correct: number; incorrect: number; partial: number; unresolvable_count: number; brier: number | null };
    return finalizeScorecard(r);
  }

  /**
   * v0.30.0: calibration curve. Bins resolved correct/incorrect bets by stated
   * weight. Same allow-list contract as getScorecard.
   *
   * Real-Postgres-via-postgres.js sends scalar params as text by default, so
   * `${bucketSize}` arrives as the string `'0.1'`. Without explicit `::float`
   * casts the FLOOR/LEAST/multiplication contexts try to coerce text to int
   * and bomb with `invalid input syntax for type integer: "0.1"`. PGLite is
   * more permissive — caught by test/engine-parity/takes.test.ts.
   */
export async function getCalibrationCurve(exec: LegacyUnscopedRead, opts: CalibrationCurveOpts, allowList: string[] | undefined): Promise<CalibrationBucket[]> {
    const bucketSize = opts.bucketSize && opts.bucketSize > 0 && opts.bucketSize <= 1 ? opts.bucketSize : 0.1;
    const maxIdx = Math.floor(1 / bucketSize) - 1;
    // Bucketing uses NUMERIC for exact decimal arithmetic. Going through
    // FLOAT introduces IEEE 754 rounding (e.g. 0.7/0.1 = 6.9999..., FLOOR=6
    // instead of the expected 7), which makes Postgres and PGLite diverge
    // at bucket boundaries. NUMERIC is exact, so the bucket index is
    // engine-agnostic and the parity test holds.
    const rows = (await exec.run(sqlFragment`
      WITH binned AS (
        SELECT
          LEAST(FLOOR(weight::numeric / ${bucketSize}::numeric)::int, ${maxIdx}::int)::int AS bucket_idx,
          weight,
          (resolved_quality = 'correct')::int AS hit
        FROM takes
        WHERE resolved_quality IN ('correct','incorrect')
          AND ${scoringCohort(opts, allowList)}
      )
      SELECT
        (bucket_idx::numeric * ${bucketSize}::numeric)::float       AS bucket_lo,
        ((bucket_idx + 1)::numeric * ${bucketSize}::numeric)::float AS bucket_hi,
        COUNT(*)::int                                                AS n,
        AVG(hit)::float                                              AS observed,
        AVG(weight)::float                                           AS predicted
      FROM binned
      GROUP BY bucket_idx
      ORDER BY bucket_idx
    `)).rows;
    return (rows as unknown as { bucket_lo: number; bucket_hi: number; n: number; observed: number | null; predicted: number | null }[]).map(r => ({
      bucket_lo: r.bucket_lo,
      bucket_hi: r.bucket_hi,
      n: r.n,
      observed: r.n > 0 ? r.observed : null,
      predicted: r.n > 0 ? r.predicted : null,
    }));
  }

export async function addSynthesisEvidence(exec: SqlExecutor, rowsIn: SynthesisEvidenceInput[]): Promise<number> {
    if (rowsIn.length === 0) return 0;
    const synthesisIds = rowsIn.map(r => r.synthesis_page_id);
    const takePageIds  = rowsIn.map(r => r.take_page_id);
    const takeRowNums  = rowsIn.map(r => r.take_row_num);
    const citationIxs  = rowsIn.map(r => r.citation_index);
    const result = (await exec.run(sqlFragment`
      INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index)
      SELECT v.synthesis_page_id::int, v.take_page_id::int, v.take_row_num::int, v.citation_index::int
      FROM unnest(
        ${synthesisIds}::int[], ${takePageIds}::int[], ${takeRowNums}::int[], ${citationIxs}::int[]
      ) AS v(synthesis_page_id, take_page_id, take_row_num, citation_index)
      ON CONFLICT (synthesis_page_id, take_page_id, take_row_num) DO NOTHING
      RETURNING 1
    `)).rows;
    return result.length;
  }


/** A fence row's identity fields, as a page write compares them with the stored take at the same row number. */
export interface TakeFenceRow { row_num: number; claim: string; kind: string; holder: string }

/** The page's stored takes a fence's new rows (`$2`) would collide with: the same row number, another claim, kind or holder. */
export const TAKE_COLLISIONS_SQL = `SELECT k.row_num FROM takes k
    JOIN jsonb_to_recordset($2::text::jsonb) AS n(row_num integer,claim text,kind text,holder text) ON n.row_num=k.row_num
    WHERE k.page_id=$1 AND (k.claim,k.kind,k.holder) IS DISTINCT FROM (n.claim,n.kind,n.holder) ORDER BY k.row_num LIMIT $3`;

const DELETE_TAKE_ROWS_SQL = 'DELETE FROM takes WHERE page_id=$1 AND row_num=ANY($2::integer[])';

/** The row numbers of the page's stored takes that differ from the fence row of the same number, ascending, at most `limit` (`BrainEngine.matchTakeRows`). */
export async function matchTakeRows(exec: LegacyUnscopedRead, pageId: number, rows: readonly TakeFenceRow[], limit: number): Promise<number[]> {
  return (await exec.executeRaw<{ row_num: number }>(TAKE_COLLISIONS_SQL, [pageId, JSON.stringify(rows), limit])).map(r => Number(r.row_num));
}

/** Deletes the page's takes at the given row numbers (`BrainEngine.deleteTakeRows`); an empty list deletes nothing. */
export async function deleteTakeRows(exec: SqlExecutor, pageId: number, rowNums: readonly number[]): Promise<void> {
  await exec.executeRaw(DELETE_TAKE_ROWS_SQL, [pageId, [...rowNums]]);
}
