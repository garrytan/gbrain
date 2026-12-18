/**
 * legacy_facts_read_guard (brain / hygiene, strictly dry-run read-only):
 *
 * Reports counts of active rows in `facts` that predate forward-only fixes and
 * are currently hidden at read time by the read-time protection guards:
 *   1. withdrawn_still_active: active facts covered by a live `fact_withdrawals` row.
 *   2. restricted_origin_fanned: active facts sourced from a restricted/private origin
 *      page (or restricted folder rule, including renamed or purged origins) that are
 *      stored with `world` visibility or fanned onto a different holding page.
 *   3. suppressed_origin_active: active facts whose entity, holding, provenance,
 *      renamed provenance, or `derivation_inputs` origin page is soft-deleted,
 *      quarantined, or awaiting rederivation.
 *
 * Strictly dry-run only: performs read-only SELECTs and never mutates the
 * database or suggests an automatic destructive repair. Returns counts only
 * (no fact text, entity slugs, provenance slugs, or row IDs). Fails closed with
 * `health: 'unknown'` when RLS hides any guard table from the current role.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { connectedEngine, doctorSourceIds, type DoctorContext, type DoctorEntry } from '../context.ts';
import {
  deletedPageProjectionHiddenSql,
  quarantinedProjectionHiddenSql,
  REDERIVE_READABLE_SQL,
  rederiveHiddenSql,
  WITHDRAWALS_READABLE_SQL,
  withdrawnFactHiddenSql,
} from '../../../core/eligibility/sql.ts';
import {
  ACCESS_TABLES_READABLE_SQL,
  DERIVATION_INPUTS_READABLE_SQL,
  factDerivationInputPageJoinSql,
  factProvenanceSlugSql,
  FACTS_READABLE_SQL,
  factRenamedOriginPageArmsSql,
  PAGES_READABLE_SQL,
  RENAME_TABLES_READABLE_SQL,
  SOURCES_READABLE_SQL,
} from '../../../core/facts/provenance-slug-sql.ts';
import { folderRestrictedSql, privacyAliasSql, privateSnapshotFilterFragment } from '../../../core/search/private-visibility.ts';
import { isEngineCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';

const STATEMENT_TIMEOUT_MS = 30_000;

export class LegacyFactsReadGuardRlsError extends Error {
  constructor() {
    super('One or more guard tables (pages, fact_withdrawals, derivation_inputs, needs_rederive, slug_aliases, slug_rename_history, access_rules, or access_pending_coverage) are unreadable under row-level security for the current role');
    this.name = 'LegacyFactsReadGuardRlsError';
  }
}

export type LegacyFactsReadGuardCounts = {
  dry_run_only: true;
  mutation_performed: false;
  total_guarded: number;
  withdrawn_still_active: number;
  restricted_origin_fanned: number;
  suppressed_origin_active: number;
};

interface CountRow {
  readable: boolean;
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
  const slugAccessExpr = (slugExpr: string) =>
    `(${slugExpr} IS NOT NULL AND (`
    + `starts_with(${slugExpr}, 'memory/members/')`
    + ` OR (EXISTS (SELECT 1 FROM access_rules LIMIT 1) AND cardinality(COALESCE(gbrain_access_lineage_rules(f.source_id, gbrain_access_folder_rules(f.source_id, ${slugExpr})), ARRAY[]::text[])) > 0)`
    + ` OR (EXISTS (SELECT 1 FROM access_pending_coverage LIMIT 1) AND gbrain_access_pending_covers(f.source_id, ${slugExpr}))`
    + `))`;
  const renamedPurgedAccessArms = [
    `SELECT 1 FROM slug_aliases rpa WHERE EXISTS (SELECT 1 FROM slug_aliases rpa_any LIMIT 1) AND rpa.source_id = f.source_id AND rpa.alias_slug = ${provSlug} AND ${slugAccessExpr('rpa.canonical_slug')}`,
    `SELECT 1 FROM slug_rename_history rph WHERE EXISTS (SELECT 1 FROM slug_rename_history rph_any LIMIT 1) AND rph.source_id = f.source_id AND rph.old_slug = ${provSlug} AND ${slugAccessExpr('rph.new_slug')}`,
  ];
  const purgedOriginAccessExpr = `(${slugAccessExpr(provSlug)} OR EXISTS (${renamedPurgedAccessArms.join(' UNION ALL ')}))`;
  const purgedAccessExpr = `(${purgedOriginAccessExpr} OR ${slugAccessExpr('f.source_markdown_slug')})`;
  const pageMemberAccessExpr = (p: string) =>
    `(${p}.page_readers IS NOT NULL OR ${p}.frontmatter ? 'readable_by' OR (${folderRestrictedSql(p)} AND ((${p}.folder_rule_ids IS NOT NULL AND cardinality(COALESCE(gbrain_access_lineage_rules(${p}.source_id, ${p}.folder_rule_ids), ARRAY[]::text[])) > 0) OR (EXISTS (SELECT 1 FROM access_pending_coverage LIMIT 1) AND gbrain_access_pending_covers(${p}.source_id, ${p}.slug)))))`;
  const pagePrivateForFactsExpr = (p: string) =>
    `(NOT ${privateSnapshotFilterFragment(p)} OR (${p}.frontmatter->>'visibility' IS NULL AND ${privacyAliasSql(p)}) OR ${pageMemberAccessExpr(p)})`;
  const renamedAnyPrivateArms = factRenamedOriginPageArmsSql('f', 'rp', pagePrivateForFactsExpr('rp'), 'drp_rn');
  const renamedMemberAccessArms = factRenamedOriginPageArmsSql('f', 'rp', pageMemberAccessExpr('rp'), 'dma_rn');
  const originAnyPrivateExpr = `(`
    + `EXISTS (SELECT 1 FROM pages rp WHERE rp.source_id = f.source_id AND rp.slug = f.source_markdown_slug AND ${pagePrivateForFactsExpr('rp')})`
    + ` OR EXISTS (SELECT 1 FROM pages rp WHERE rp.source_id = f.source_id AND rp.slug = ${provSlug} AND ${pagePrivateForFactsExpr('rp')})`
    + ` OR EXISTS (${renamedAnyPrivateArms.join(' UNION ALL ')})`
    + ` OR EXISTS (SELECT 1 ${factDerivationInputPageJoinSql('f', 'rdi', 'rp')} AND ${pagePrivateForFactsExpr('rp')})`
    + ` OR ${purgedAccessExpr}`
    + `)`;
  const originMemberAccessExpr = `(`
    + `EXISTS (SELECT 1 FROM pages rp WHERE rp.source_id = f.source_id AND rp.slug = ${provSlug} AND ${pageMemberAccessExpr('rp')})`
    + ` OR EXISTS (${renamedMemberAccessArms.join(' UNION ALL ')})`
    + ` OR EXISTS (SELECT 1 ${factDerivationInputPageJoinSql('f', 'rdi', 'rp')} AND ${pageMemberAccessExpr('rp')})`
    + ` OR ${purgedOriginAccessExpr}`
    + `)`;
  // A fact held on a different page than its restricted extraction/derivation origin
  // (or unlinked with source_markdown_slug IS NULL) is fanned; a post-fix private fact
  // stored on its own restricted origin page is normal and reports 0.
  const renamedFannedArms = factRenamedOriginPageArmsSql(
    'f',
    'fp',
    `${pageMemberAccessExpr('fp')} AND f.source_markdown_slug IS DISTINCT FROM fp.slug`,
    'dfn_rn',
  );
  const sameRenamedOriginExpr = `(EXISTS (SELECT 1 FROM slug_aliases dfn_sa WHERE dfn_sa.source_id = f.source_id AND dfn_sa.alias_slug = ${provSlug} AND dfn_sa.canonical_slug = f.source_markdown_slug) OR EXISTS (SELECT 1 FROM slug_rename_history dfn_sh WHERE dfn_sh.source_id = f.source_id AND dfn_sh.old_slug = ${provSlug} AND dfn_sh.new_slug = f.source_markdown_slug))`;
  const fannedFromOriginExpr = `((${provSlug} IS NOT NULL AND f.source_markdown_slug IS DISTINCT FROM ${provSlug} AND NOT ${sameRenamedOriginExpr}) OR EXISTS (SELECT 1 ${factDerivationInputPageJoinSql('f', 'fdi', 'fp')} AND ${pageMemberAccessExpr('fp')} AND f.source_markdown_slug IS DISTINCT FROM fp.slug) OR EXISTS (${renamedFannedArms.join(' UNION ALL ')}))`;
  const restrictedFannedExpr = `((${originAnyPrivateExpr} AND COALESCE(f.visibility, 'world') <> 'private') OR (${originMemberAccessExpr} AND ${fannedFromOriginExpr}))`;
  const suppressedOriginExpr = `(NOT ${deletedPageProjectionHiddenSql('facts', 'f')} OR NOT ${quarantinedProjectionHiddenSql('facts', 'f')} OR NOT ${rederiveHiddenSql('facts', 'f')})`;

  const sourcesReadable = sourceIds ? '' : `${SOURCES_READABLE_SQL} AND `;
  const readableSql = `(${FACTS_READABLE_SQL} AND ${sourcesReadable}${PAGES_READABLE_SQL} AND ${ACCESS_TABLES_READABLE_SQL} AND ${WITHDRAWALS_READABLE_SQL} AND ${DERIVATION_INPUTS_READABLE_SQL} AND ${REDERIVE_READABLE_SQL} AND ${RENAME_TABLES_READABLE_SQL} AND NOT gbrain_access_state_unreadable())`;
  const rows = await engine.executeRaw<CountRow>(
    `WITH rls_ok AS (
       SELECT ${readableSql} AS readable
     ),
     active_facts AS (
       SELECT f.*
       FROM facts f
       WHERE (SELECT readable FROM rls_ok)
         AND ${sourceFilterSql}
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
       (SELECT readable FROM rls_ok) AS readable,
       COUNT(*) FILTER (WHERE is_withdrawn OR is_restricted_fanned OR is_suppressed_origin)::int AS total_guarded,
       COUNT(*) FILTER (WHERE is_withdrawn)::int AS withdrawn_still_active,
       COUNT(*) FILTER (WHERE is_restricted_fanned)::int AS restricted_origin_fanned,
       COUNT(*) FILTER (WHERE is_suppressed_origin)::int AS suppressed_origin_active
     FROM classified`,
    sourceIds ? [sourceIds] : [],
    { timeoutMs: STATEMENT_TIMEOUT_MS, jitOff: true },
  );

  const row = rows[0];
  if (!row?.readable) {
    throw new LegacyFactsReadGuardRlsError();
  }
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
    const reason = err instanceof LegacyFactsReadGuardRlsError
      ? 'rls_unreadable'
      : isEngineCapabilityRefusal(err)
        ? 'engine_unsupported'
        : undefined;
    return {
      name,
      status: 'warn',
      message: `Legacy facts read-guard count skipped: ${detail}. Health is unknown.`,
      details: {
        dry_run_only: true,
        mutation_performed: false,
        count: 'unknown',
        health: 'unknown',
        ...(reason ? { reason } : {}),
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
