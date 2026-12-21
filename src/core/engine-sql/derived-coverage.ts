/**
 * Unified transactional SQL adapter for durable derived-state coverage
 * (page_extraction_state, v358).
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { SqlEngine } from '../persistence/model.ts';
import { isMissingSchemaObject } from '../utils.ts';
import {
  DERIVED_COVERAGE_PIPELINE_VERSION,
  enrichWritePolicy,
  transitionAdvanceCoveredRevisionNoop,
  transitionAdvanceFactsFenceRewrite,
  transitionAdvanceNonBodyWrite,
  transitionAttachProviderBatchRef,
  transitionClaimLease,
  transitionClearAuthorityOnSkip,
  transitionMarkDispatched,
  transitionMarkPending,
  transitionRecordOutcome,
  transitionReleaseLease,
  transitionRenewLease,
  type AdvanceCoveredNoopInput,
  type AdvanceFactsFenceRewriteInput,
  type AdvanceNonBodyWriteInput,
  type ClaimLeaseResult,
  type DerivedCoverageOutcome,
  type DerivedCoverageRow,
  type DerivedCoverageWritePolicy,
  type DerivedPipeline,
  type LeaseScopeFence,
  type LockedPageSnapshot,
  type MarkPendingResult,
  type RecordOutcomeResult,
  type TransitionClock,
  type TransitionDecision,
} from './derived-coverage-state.ts';
import { commitExtractionWatermarkLegacySql, normalizeCoverageRow } from './derived-coverage-queries.ts';

export * from './derived-coverage-state.ts';
export * from './derived-coverage-queries.ts';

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

async function writeCoverageRow(tx: BrainEngine, row: DerivedCoverageRow): Promise<DerivedCoverageRow> {
  const [saved] = await tx.executeRaw<Record<string, unknown>>(
    `UPDATE page_extraction_state
        SET pipeline_version = $3::integer,
            covered_revision = $4::text,
            covered_extractable_hash = $5::text,
            policy_hash = $6::text,
            lineage_hash = $7::text,
            outcome = $8::text,
            last_attempted_revision = $9::text,
            last_attempted_at = $10::timestamptz,
            first_pending_at = $11::timestamptz,
            next_retry_at = $12::timestamptz,
            consecutive_failures = $13::integer,
            failure_budget_spent = $14::integer,
            last_error_code = $15::text,
            in_flight_owner = $16::text,
            in_flight_lease_expires_at = $17::timestamptz,
            in_flight_attempt_id = $18::uuid,
            in_flight_idempotency_key = $19::text,
            dispatched_at = $20::timestamptz,
            provider_batch_ref = $21::text,
            authority_request_id = $22::uuid,
            write_policy = $23::text::jsonb,
            updated_at = $24::timestamptz
      WHERE page_id = $1::integer AND pipeline = $2::text
      RETURNING page_id, pipeline, pipeline_version, covered_revision, covered_extractable_hash,
                policy_hash, lineage_hash, outcome, last_attempted_revision, last_attempted_at,
                first_pending_at, next_retry_at, consecutive_failures, failure_budget_spent,
                last_error_code, in_flight_owner, in_flight_lease_expires_at, in_flight_attempt_id,
                in_flight_idempotency_key, dispatched_at, provider_batch_ref, authority_request_id,
                write_policy, updated_at`,
    [
      row.page_id,
      row.pipeline,
      row.pipeline_version,
      row.covered_revision,
      row.covered_extractable_hash,
      row.policy_hash,
      row.lineage_hash,
      row.outcome,
      row.last_attempted_revision,
      row.last_attempted_at,
      row.first_pending_at,
      row.next_retry_at,
      row.consecutive_failures,
      row.failure_budget_spent,
      row.last_error_code,
      row.in_flight_owner,
      row.in_flight_lease_expires_at,
      row.in_flight_attempt_id,
      row.in_flight_idempotency_key,
      row.dispatched_at,
      row.provider_batch_ref,
      row.authority_request_id,
      row.write_policy ? JSON.stringify(row.write_policy) : null,
      row.updated_at,
    ],
  );
  return saved ? normalizeCoverageRow(saved) : row;
}

async function runCoverageTransition<R>(
  engine: BrainEngine,
  opts: {
    pageId: number;
    pipeline: DerivedPipeline;
    allowInsert: boolean;
    defaultPipelineVersion?: number;
    inTransaction?: boolean;
    lockedPage?: LockedPageSnapshot | null;
  },
  decide: (
    page: LockedPageSnapshot | null,
    existing: DerivedCoverageRow | null,
    clock: TransitionClock,
  ) => TransitionDecision<R>,
): Promise<R> {
  const runBody = async (tx: BrainEngine): Promise<R> => {
    let page: LockedPageSnapshot | null;
    let clock: TransitionClock;
    if (opts.lockedPage !== undefined) {
      page = opts.lockedPage;
      const nowDate = new Date();
      clock = { nowIso: nowDate.toISOString(), nowMs: nowDate.getTime() };
    } else {
      const [pageRaw] = await tx.executeRaw<{
        id: number;
        knowledge_revision: string | null;
        deleted_at: string | Date | null;
        db_now: string | Date;
      }>(
        `SELECT id, knowledge_revision::text AS knowledge_revision, deleted_at, now() AS db_now
           FROM pages
          WHERE id = $1::integer
            FOR SHARE`,
        [opts.pageId],
      );

      const dbNowRaw = pageRaw?.db_now ?? (await tx.executeRaw<{ db_now: string | Date }>('SELECT now() AS db_now'))[0]?.db_now;
      const nowDate = dbNowRaw instanceof Date ? dbNowRaw : new Date(dbNowRaw ? String(dbNowRaw) : Date.now());
      clock = { nowIso: nowDate.toISOString(), nowMs: nowDate.getTime() };

      page = pageRaw
        ? {
            id: Number(pageRaw.id),
            knowledgeRevision: pageRaw.knowledge_revision == null ? null : String(pageRaw.knowledge_revision),
            deletedAt: pageRaw.deleted_at == null ? null : (pageRaw.deleted_at instanceof Date ? pageRaw.deleted_at.toISOString() : String(pageRaw.deleted_at)),
          }
        : null;
    }

    if (!page || page.deletedAt !== null) {
      return decide(page, null, clock).result;
    }

    const selectForUpdateSql = `SELECT page_id, pipeline, pipeline_version, covered_revision, covered_extractable_hash,
            policy_hash, lineage_hash, outcome, last_attempted_revision, last_attempted_at,
            first_pending_at, next_retry_at, consecutive_failures, failure_budget_spent,
            last_error_code, in_flight_owner, in_flight_lease_expires_at, in_flight_attempt_id,
            in_flight_idempotency_key, dispatched_at, provider_batch_ref, authority_request_id,
            write_policy, updated_at, now() AS _db_now
       FROM page_extraction_state
      WHERE page_id = $1::integer AND pipeline = $2::text
        FOR UPDATE`;

    let [rowRaw] = await tx.executeRaw<Record<string, unknown>>(selectForUpdateSql, [opts.pageId, opts.pipeline]);
    if (opts.lockedPage !== undefined && rowRaw?._db_now != null) {
      const dbDate = rowRaw._db_now instanceof Date ? rowRaw._db_now : new Date(String(rowRaw._db_now));
      clock = { nowIso: dbDate.toISOString(), nowMs: dbDate.getTime() };
    }

    let createdAnchor = false;
    if (!rowRaw && opts.allowInsert) {
      const prelim = decide(page, null, clock);
      if (!prelim.write) return prelim.result;

      const anchorVer = opts.defaultPipelineVersion ?? DERIVED_COVERAGE_PIPELINE_VERSION[opts.pipeline];
      const inserted = await tx.executeRaw<{ inserted: number }>(
        `INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, updated_at)
         VALUES ($1::integer, $2::text, $3::integer, $4::timestamptz)
         ON CONFLICT (page_id, pipeline) DO NOTHING
         RETURNING 1 AS inserted`,
        [opts.pageId, opts.pipeline, anchorVer, clock.nowIso],
      );
      createdAnchor = inserted.length > 0;

      [rowRaw] = await tx.executeRaw<Record<string, unknown>>(selectForUpdateSql, [opts.pageId, opts.pipeline]);
    }

    const existing = !createdAnchor && rowRaw ? normalizeCoverageRow(rowRaw) : null;
    const decision = decide(page, existing, clock);

    if (!decision.write) {
      if (createdAnchor) {
        await tx.executeRaw(
          `DELETE FROM page_extraction_state WHERE page_id = $1::integer AND pipeline = $2::text`,
          [opts.pageId, opts.pipeline],
        );
      }
      return decision.result;
    }

    const saved = await writeCoverageRow(tx, decision.write);
    if (decision.result && typeof decision.result === 'object' && 'row' in (decision.result as Record<string, unknown>)) {
      const resObj = decision.result as Record<string, unknown>;
      if (resObj.row !== null) return { ...resObj, row: saved } as R;
    }
    return decision.result;
  };
  return opts.inTransaction ? runBody(engine) : engine.transaction(runBody);
}

export async function markDerivedPendingSql(
  engine: BrainEngine,
  params: {
    pageId: number;
    pipeline?: DerivedPipeline;
    pipelineVersion?: number;
    revision: string;
    extractableHash?: string | null;
    bodyGeneration?: number | null;
    policyHash: string | null;
    authorityRequestId?: string | null;
    writePolicy?: DerivedCoverageWritePolicy | null;
    resurrected?: boolean;
    inTransaction?: boolean;
    lockedPage?: LockedPageSnapshot;
  },
): Promise<MarkPendingResult> {
  const pipeline = params.pipeline ?? 'facts_backstop';
  if (params.inTransaction && !(await probeDerivedCoverageSchemaSql(engine))) {
    return { noopAdvanced: false, held: false };
  }
  if (params.inTransaction && params.lockedPage && params.lockedPage.deletedAt === null && params.lockedPage.knowledgeRevision === params.revision) {
    const targetVer = params.pipelineVersion ?? DERIVED_COVERAGE_PIPELINE_VERSION[pipeline];
    const effectivePolicy = enrichWritePolicy(params.writePolicy, params.extractableHash, params.bodyGeneration, params.revision);
    const inserted = await engine.executeRaw<{ inserted: number }>(
      `INSERT INTO page_extraction_state (
         page_id, pipeline, pipeline_version, policy_hash, outcome,
         first_pending_at, consecutive_failures, failure_budget_spent,
         authority_request_id, write_policy, updated_at
       ) VALUES ($1::integer, $2::text, $3::integer, $4::text, 'pending',
                 now(), 0, 0, $5::uuid, $6::text::jsonb, now())
       ON CONFLICT (page_id, pipeline) DO NOTHING
       RETURNING 1 AS inserted`,
      [
        params.pageId,
        pipeline,
        targetVer,
        params.policyHash,
        params.authorityRequestId ?? null,
        effectivePolicy ? JSON.stringify(effectivePolicy) : null,
      ],
    );
    if (inserted.length > 0) return { noopAdvanced: false, held: false };
  }
  return runCoverageTransition(
    engine,
    {
      pageId: params.pageId,
      pipeline,
      allowInsert: true,
      defaultPipelineVersion: params.pipelineVersion,
      inTransaction: params.inTransaction,
      lockedPage: params.lockedPage,
    },
    (page, existing, clock) => transitionMarkPending(page, existing, { ...params, pipeline }, clock),
  );
}

export async function advanceCoveredRevisionOnNonBodyWriteSql(
  engine: BrainEngine,
  params: AdvanceNonBodyWriteInput & {
    pageId: number;
    pipeline?: DerivedPipeline;
    inTransaction?: boolean;
    lockedPage?: LockedPageSnapshot;
  },
): Promise<boolean> {
  const pipeline = params.pipeline ?? 'facts_backstop';
  if (params.inTransaction && !(await probeDerivedCoverageSchemaSql(engine))) {
    return false;
  }
  return runCoverageTransition(
    engine,
    {
      pageId: params.pageId,
      pipeline,
      allowInsert: false,
      inTransaction: params.inTransaction,
      lockedPage: params.lockedPage,
    },
    (page, existing, clock) => transitionAdvanceNonBodyWrite(page, existing, params, clock),
  );
}

export async function clearStaleFactsAuthorityOnSkipSql(
  engine: BrainEngine,
  params: {
    pageId: number;
    pipeline?: DerivedPipeline;
    pipelineVersion?: number;
    revision: string;
    reason: string;
    preserveCovered?: boolean;
    extractableHash?: string | null;
    inTransaction?: boolean;
    lockedPage?: LockedPageSnapshot;
  },
): Promise<boolean> {
  const pipeline = params.pipeline ?? 'facts_backstop';
  if (params.inTransaction && !(await probeDerivedCoverageSchemaSql(engine))) {
    return false;
  }
  return runCoverageTransition(
    engine,
    {
      pageId: params.pageId,
      pipeline,
      allowInsert: true,
      defaultPipelineVersion: params.pipelineVersion,
      inTransaction: params.inTransaction,
      lockedPage: params.lockedPage,
    },
    (page, existing, clock) => transitionClearAuthorityOnSkip(page, existing, { ...params, pipeline }, clock),
  );
}

export async function claimDerivedCoverageLeaseSql(
  engine: BrainEngine,
  params: {
    pageId: number;
    pipeline?: DerivedPipeline;
    pipelineVersion?: number;
    readRevision: string;
    extractableHash?: string | null;
    bodyGeneration?: number | null;
    policyHash?: string | null;
    owner: string;
    attemptId?: string;
    leaseMs?: number;
    idempotencyKey?: string;
    allowSameOwnerTakeover?: boolean;
  },
): Promise<ClaimLeaseResult> {
  const pipeline = params.pipeline ?? 'facts_backstop';
  const attemptId = params.attemptId ?? randomUUID();
  const idempotencyKey = params.idempotencyKey ?? `${pipeline}:${params.pageId}:${params.readRevision}:${attemptId}`;
  return runCoverageTransition(
    engine,
    { pageId: params.pageId, pipeline, allowInsert: true, defaultPipelineVersion: params.pipelineVersion },
    (page, existing, clock) => transitionClaimLease(page, existing, { ...params, pipeline, attemptId, idempotencyKey }, clock),
  );
}

export async function markDerivedDispatchedSql(
  engine: BrainEngine,
  pageId: number,
  attemptId: string,
  pipeline: DerivedPipeline = 'facts_backstop',
  scope?: LeaseScopeFence,
): Promise<boolean> {
  return runCoverageTransition(
    engine,
    { pageId, pipeline, allowInsert: false },
    (page, existing, clock) => transitionMarkDispatched(page, existing, attemptId, clock, scope),
  );
}

export async function attachDerivedProviderBatchRefSql(
  engine: BrainEngine,
  pageId: number,
  attemptId: string,
  providerBatchRef: string,
  pipeline: DerivedPipeline = 'facts_backstop',
  scope?: LeaseScopeFence,
): Promise<boolean> {
  return runCoverageTransition(
    engine,
    { pageId, pipeline, allowInsert: false },
    (page, existing, clock) => transitionAttachProviderBatchRef(page, existing, attemptId, providerBatchRef, clock, scope),
  );
}

export async function renewDerivedCoverageLeaseSql(
  engine: BrainEngine,
  pageId: number,
  attemptId: string,
  leaseMs: number,
  pipeline: DerivedPipeline = 'facts_backstop',
  scope?: LeaseScopeFence,
): Promise<boolean> {
  return runCoverageTransition(
    engine,
    { pageId, pipeline, allowInsert: false },
    (page, existing, clock) => transitionRenewLease(page, existing, attemptId, leaseMs, clock, scope),
  );
}

export async function releaseDerivedCoverageLeaseSql(
  engine: BrainEngine,
  pageId: number,
  attemptId: string,
  pipeline: DerivedPipeline = 'facts_backstop',
): Promise<boolean> {
  return runCoverageTransition(
    engine,
    { pageId, pipeline, allowInsert: false },
    (page, existing, clock) => transitionReleaseLease(page, existing, attemptId, clock),
  );
}

export async function recordDerivedCoverageOutcomeSql(
  engine: BrainEngine,
  params: {
    pageId: number;
    pipeline?: DerivedPipeline;
    pipelineVersion?: number;
    readRevision: string;
    outcome: DerivedCoverageOutcome;
    attemptId?: string | null;
    extractableHash?: string | null;
    policyHash?: string | null;
    lineageHash?: string | null;
    errorCode?: string | null;
    retryDelayMs?: number | null;
    budgetDelta?: number;
    maxFailureBudget?: number;
    preserveDispatchedAt?: boolean;
    providerBatchRef?: string | null;
    clearProviderBatchRef?: boolean;
    keepLeaseOnRevisionChange?: boolean;
    clearAuthority?: boolean;
    allowReconcileCutCParking?: boolean;
    clearDispatchedOnRevisionConflict?: boolean;
  },
): Promise<RecordOutcomeResult> {
  const pipeline = params.pipeline ?? 'facts_backstop';
  return runCoverageTransition(
    engine,
    { pageId: params.pageId, pipeline, allowInsert: params.attemptId == null, defaultPipelineVersion: params.pipelineVersion },
    (page, existing, clock) => transitionRecordOutcome(page, existing, { ...params, pipeline }, clock),
  );
}

export async function advanceCoverageOnFactsFenceRewriteSql(
  engine: BrainEngine,
  params: AdvanceFactsFenceRewriteInput & {
    pageId: number;
    pipeline?: DerivedPipeline;
    inTransaction?: boolean;
    lockedPage?: LockedPageSnapshot;
  },
): Promise<boolean> {
  const pipeline = params.pipeline ?? 'facts_backstop';
  if (params.inTransaction && !(await probeDerivedCoverageSchemaSql(engine))) {
    return false;
  }
  return runCoverageTransition(
    engine,
    {
      pageId: params.pageId,
      pipeline,
      allowInsert: false,
      inTransaction: params.inTransaction,
      lockedPage: params.lockedPage,
    },
    (page, existing, clock) => transitionAdvanceFactsFenceRewrite(page, existing, params, clock),
  );
}

export async function advanceCoveredRevisionNoopSql(
  engine: BrainEngine,
  params: AdvanceCoveredNoopInput & { pageId: number; pipeline?: DerivedPipeline },
): Promise<boolean> {
  const pipeline = params.pipeline ?? 'facts_backstop';
  return runCoverageTransition(
    engine,
    { pageId: params.pageId, pipeline, allowInsert: false },
    (page, existing, clock) => transitionAdvanceCoveredRevisionNoop(page, existing, params, clock),
  );
}

export async function commitFencedExtractionWatermarkSql(
  engine: BrainEngine,
  params: {
    pageId: number;
    pipeline: string;
    attemptId: string;
    readRevision?: string | null;
    allowSelfFenceRevisionDrift?: boolean;
    args: unknown[];
  },
): Promise<boolean> {
  return engine.transaction(async (tx) => {
    const [page] = await tx.executeRaw<{ knowledge_revision: string; deleted_at: unknown }>(
      `SELECT knowledge_revision::text AS knowledge_revision, deleted_at
         FROM pages WHERE id = $1::integer FOR SHARE`,
      [params.pageId],
    );
    if (!page || page.deleted_at !== null) return false;
    if (!(await probeDerivedCoverageSchemaSql(tx))) {
      if (params.readRevision != null && page.knowledge_revision !== params.readRevision && !params.allowSelfFenceRevisionDrift) {
        return false;
      }
      await commitExtractionWatermarkLegacySql(tx, params.args);
      return true;
    }
    const [row] = await tx.executeRaw<{
      in_flight_attempt_id: string | null;
      scope_revision: string | null;
    }>(
      `SELECT in_flight_attempt_id::text AS in_flight_attempt_id,
              COALESCE(write_policy->>'authority_revision', write_policy->>'pending_revision') AS scope_revision
         FROM page_extraction_state
        WHERE page_id = $1::integer AND pipeline = $2::text
        FOR UPDATE`,
      [params.pageId, params.pipeline],
    );
    if (!row || row.in_flight_attempt_id !== params.attemptId) return false;
    if (
      params.readRevision != null
      && page.knowledge_revision !== params.readRevision
      && !params.allowSelfFenceRevisionDrift
      && row.scope_revision !== page.knowledge_revision
    ) {
      return false;
    }
    await tx.executeRaw(
      `UPDATE page_extraction_state
          SET pipeline_version = GREATEST(pipeline_version, $3::integer),
              watermark_bytes = $4::integer,
              watermark_sha256 = $5::text,
              input_truncated = CASE WHEN $7 THEN input_truncated ELSE $6::text::jsonb END,
              watermark_updated_at = now(),
              updated_at = now()
        WHERE page_id = $1::integer
          AND pipeline = $2::text
          AND in_flight_attempt_id = $8::uuid`,
      [...params.args, params.attemptId],
    );
    return true;
  });
}

