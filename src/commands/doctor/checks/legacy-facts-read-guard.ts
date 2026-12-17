/**
 * legacy_facts_read_guard (brain / hygiene, strictly dry-run read-only):
 *
 * Reports counts of active rows in `facts` that predate forward-only fixes and
 * are currently hidden at read time by the read-time protection guards:
 *   1. withdrawn_still_active: active facts covered by a live `fact_withdrawals` row.
 *   2. restricted_origin_fanned: active facts sourced from a restricted/private origin
 *      page (or restricted folder rule) that are stored with `world` visibility or
 *      fanned onto a different entity page.
 *   3. suppressed_origin_active: active facts whose entity, provenance, or
 *      `derivation_inputs` origin page is soft-deleted, quarantined, or awaiting
 *      rederivation.
 *
 * Strictly dry-run only: performs a single read-only SELECT and never mutates
 * the database or suggests an automatic destructive repair. Returns counts only
 * (no fact text, entity slugs, provenance slugs, or row IDs).
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { connectedEngine, doctorSourceIds, type DoctorContext, type DoctorEntry } from '../context.ts';
import {
  deletedPageProjectionHiddenSql,
  quarantinedProjectionHiddenSql,
  rederiveHiddenSql,
  withdrawnFactHiddenSql,
} from '../../../core/eligibility/sql.ts';
import {
  factDerivationInputPageJoinSql,
  factProvenanceSlugSql,
} from '../../../core/facts/provenance-slug-sql.ts';
import { derivationPrivateSql, folderRestrictedSql } from '../../../core/search/private-visibility.ts';
import { isEngineCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';

const STATEMENT_TIMEOUT_MS = 30_000;

export type LegacyFactsReadGuardCounts = {
  dry_run_only: true;
  mutation_performed: false;
  total_guarded: number;
  withdrawn_still_active: number;
  restricted_origin_fanned: number;
  suppressed_origin_active: number;
};

interface CountRow {
  total_guarded: number;
  withdrawn_still_active: number;
  restricted_origin_fanned: number;
  suppressed_origin_active: number;
}

export async function countLegacyGuardedFacts(
  engine: BrainEngine,
  sourceIds?: string[],
): Promise<LegacyFactsReadGuardCounts> {
  if (sourceIds && sourceIds.length === 0) {
    return {
      dry_run_only: true,
      mutation_performed: false,
      total_guarded: 0,
      withdrawn_still_active: 0,
      restricted_origin_fanned: 0,
      suppressed_origin_active: 0,
    };
  }
  const sourceFilterSql = sourceIds
    ? 'f.source_id = ANY($1::text[])'
    : 'f.source_id IN (SELECT id FROM sources WHERE archived IS NOT TRUE)';

  const provSlug = factProvenanceSlugSql('f');
  const withdrawnExpr = `(NOT ${withdrawnFactHiddenSql('f')})`;
  const purgedAccessExpr = `(${provSlug} IS NOT NULL AND (`
    + `starts_with(${provSlug}, 'memory/members/')`
    + ` OR cardinality(COALESCE(gbrain_access_lineage_rules(f.source_id, gbrain_access_folder_rules(f.source_id, ${provSlug})), ARRAY[]::text[])) > 0`
    + ` OR gbrain_access_pending_covers(f.source_id, ${provSlug})`
    + `))`;
  const pageMemberAccessExpr = (p: string) =>
    `(${p}.page_readers IS NOT NULL OR ${p}.frontmatter ? 'readable_by' OR (${folderRestrictedSql(p)} AND (cardinality(COALESCE(gbrain_access_lineage_rules(${p}.source_id, gbrain_access_folder_rules(${p}.source_id, ${p}.slug)), ARRAY[]::text[])) > 0 OR gbrain_access_pending_covers(${p}.source_id, ${p}.slug))))`;
  const originAnyPrivateExpr = `(`
    + `EXISTS (SELECT 1 FROM pages rp WHERE rp.source_id = f.source_id AND rp.slug = f.source_markdown_slug AND ${derivationPrivateSql('rp')})`
    + ` OR EXISTS (SELECT 1 FROM pages rp WHERE rp.source_id = f.source_id AND rp.slug = ${provSlug} AND ${derivationPrivateSql('rp')})`
    + ` OR EXISTS (SELECT 1 ${factDerivationInputPageJoinSql('f', 'rdi', 'rp')} AND ${derivationPrivateSql('rp')})`
    + ` OR ${purgedAccessExpr}`
    + `)`;
  const originMemberAccessExpr = `(`
    + `EXISTS (SELECT 1 FROM pages rp WHERE rp.source_id = f.source_id AND rp.slug = f.source_markdown_slug AND ${pageMemberAccessExpr('rp')})`
    + ` OR EXISTS (SELECT 1 FROM pages rp WHERE rp.source_id = f.source_id AND rp.slug = ${provSlug} AND ${pageMemberAccessExpr('rp')})`
    + ` OR EXISTS (SELECT 1 ${factDerivationInputPageJoinSql('f', 'rdi', 'rp')} AND ${pageMemberAccessExpr('rp')})`
    + ` OR ${purgedAccessExpr}`
    + `)`;
  const fannedFromOriginExpr = `((${provSlug} IS NOT NULL AND f.entity_slug IS DISTINCT FROM ${provSlug}) OR (${provSlug} IS NULL AND EXISTS (SELECT 1 ${factDerivationInputPageJoinSql('f', 'fdi', 'fp')} AND ${pageMemberAccessExpr('fp')} AND f.entity_slug IS DISTINCT FROM fp.slug)))`;
  const restrictedFannedExpr = `((${originAnyPrivateExpr} AND COALESCE(f.visibility, 'world') <> 'private') OR (${originMemberAccessExpr} AND ${fannedFromOriginExpr}))`;
  const suppressedOriginExpr = `(NOT ${deletedPageProjectionHiddenSql('facts', 'f')} OR NOT ${quarantinedProjectionHiddenSql('facts', 'f')} OR NOT ${rederiveHiddenSql('facts', 'f')})`;

  const rows = await engine.executeRaw<CountRow>(
    `WITH active_facts AS (
       SELECT f.*
       FROM facts f
       WHERE ${sourceFilterSql}
         AND f.expired_at IS NULL
         AND (f.valid_until IS NULL OR f.valid_until > now())
     ),
     classified AS MATERIALIZED (
       SELECT
         ${withdrawnExpr} AS is_withdrawn,
         ${restrictedFannedExpr} AS is_restricted_fanned,
         ${suppressedOriginExpr} AS is_suppressed_origin
       FROM active_facts f
     )
     SELECT
       COUNT(*) FILTER (WHERE is_withdrawn OR is_restricted_fanned OR is_suppressed_origin)::int AS total_guarded,
       COUNT(*) FILTER (WHERE is_withdrawn)::int AS withdrawn_still_active,
       COUNT(*) FILTER (WHERE is_restricted_fanned)::int AS restricted_origin_fanned,
       COUNT(*) FILTER (WHERE is_suppressed_origin)::int AS suppressed_origin_active
     FROM classified`,
    sourceIds ? [sourceIds] : [],
    { timeoutMs: STATEMENT_TIMEOUT_MS, jitOff: true },
  );

  const row = rows[0];
  return {
    dry_run_only: true,
    mutation_performed: false,
    total_guarded: Number(row?.total_guarded ?? 0),
    withdrawn_still_active: Number(row?.withdrawn_still_active ?? 0),
    restricted_origin_fanned: Number(row?.restricted_origin_fanned ?? 0),
    suppressed_origin_active: Number(row?.suppressed_origin_active ?? 0),
  };
}

export async function legacyFactsReadGuardCheck(
  engine: BrainEngine,
  sourceIds?: string[],
): Promise<Check> {
  const name = 'legacy_facts_read_guard';
  try {
    const counts = await countLegacyGuardedFacts(engine, sourceIds);
    if (counts.total_guarded === 0) {
      return {
        name,
        status: 'ok',
        details: counts,
        message: 'No active legacy fact rows are hidden by read-time withdrawal, restricted-origin, or suppressed-origin guards (dry-run count only; no database changes).',
      };
    }
    return {
      name,
      status: 'warn',
      details: counts,
      message: `${counts.total_guarded} active legacy fact row(s) are hidden from restricted/remote or suppressed reads (${counts.withdrawn_still_active} covered by fact_withdrawals, ${counts.restricted_origin_fanned} fanned or widened from restricted/private origin pages, ${counts.suppressed_origin_active} sourced from soft-deleted, quarantined, or rederive-pending origin pages). Read-time guards prevent disclosure; this diagnostic is strictly dry-run only and makes no database changes.`,
      fix_unavailable_reason: 'no_safe_automatic_fix',
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      name,
      status: 'warn',
      message: `Legacy facts read-guard count skipped: ${detail}. Health is unknown.`,
      details: {
        dry_run_only: true,
        mutation_performed: false,
        count: 'unknown',
        health: 'unknown',
        ...(isEngineCapabilityRefusal(err) ? { reason: 'engine_unsupported' } : {}),
      },
      fix_unavailable_reason: 'check_errored',
    };
  }
}

async function runLegacyFactsReadGuard(ctx: DoctorContext): Promise<Check[]> {
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];
  ctx.progress.heartbeat('legacy_facts_read_guard');
  checks.push(await legacyFactsReadGuardCheck(engine, doctorSourceIds(ctx)));
  return checks;
}

export const legacyFactsReadGuardEntry: DoctorEntry = {
  name: 'legacy_facts_read_guard',
  emits: ['legacy_facts_read_guard'],
  run: runLegacyFactsReadGuard,
};
