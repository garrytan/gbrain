/**
 * SQL fragments for the read eligibility policy (eligibility/policy.ts).
 *
 * Every builder splices only a caller-supplied table alias and constants from
 * the closed tier / reason-family vocabularies; no caller value reaches the
 * text, so they are registered as vetted builders in
 * scripts/check-engine-sql-dynamic.ts. Each returns a predicate (no leading
 * AND) that callers splice into the WHERE clause of an arm, before LIMIT.
 *
 * Chunks carry no tier: a chunk's tier is its page's tier, read through the
 * pages join every search arm already has (pageTrustFloorSql on `p`).
 */
import { QUARANTINE_KEY } from '../quarantine.ts';
import { rederiveRowIdSql } from '../facts/purge-schema.ts';
import { DERIVATION_INPUTS_READABLE_SQL, factDerivationInputPagesExistSql, factProvenanceSlugSql, factRenamedOriginPageArmsSql, RENAME_TABLES_READABLE_SQL, tableReadableUnderRlsSql } from '../facts/provenance-slug-sql.ts';
import { withdrawalCoversRowSplitSql } from '../facts/withdrawal-schema.ts';
import { TrustFloorError } from '../engine-errors.ts';
import { TRUST_TIER_RANK, isTrustTier, tiersAtOrAbove, trustRankSql, type TrustTier } from '../trust/tier.ts';
import type { ReadEligibility } from './policy.ts';

/** Write-gate reason families that make an unconfirmed row ineligible for proactive injection (CEO-20). */
export const ACTIVATION_REASON_FAMILIES = ['standing_instruction', 'override', 'exfiltration', 'credential'] as const;
/** Rows at or below this tier are subject to activation control; confirmation lifts a row above it. */
export const ACTIVATION_TIER_CEILING: TrustTier = 'agent_written';

export type EligibilityTable = 'facts' | 'takes' | 'timeline_entries' | 'pages';

const tierListSql = (tiers: readonly TrustTier[]) => tiers.map(t => `'${t}'`).join(',');

/** `alias.trust_tier` admitted by a floor; 'TRUE' without one. A floor that names no tier throws `TrustFloorError`. */
export function trustFloorSql(alias: string, floor: TrustTier | undefined): string {
  if (!floor) return 'TRUE';
  if (!isTrustTier(floor)) throw new TrustFloorError(floor);
  const tiers = tiersAtOrAbove(floor);
  return tiers.length === 6 ? 'TRUE' : `${alias}.trust_tier IN (${tierListSql(tiers)})`;
}

const quarantined = (pageAlias: string) => `(COALESCE(${pageAlias}.frontmatter, '{}'::jsonb) ? '${QUARANTINE_KEY}')`;

/**
 * ENG-8: a projection of a quarantined page is hidden while the page stays
 * quarantined. Facts reach their page through (source_id,
 * source_markdown_slug); takes and timeline entries through page_id. A fact
 * with no source page is never hidden by this rule.
 */
/**
 * Read-time guard for facts covered by the withdrawal ledger (`fact_withdrawals`):
 * hides any row matching the canonical withdrawal rule (current and v1
 * fingerprints, scope-page and unbacked-name arms, member-page isolation) even
 * if the row was stored active before forward-only insert guards shipped.
 */
export const WITHDRAWALS_READABLE_SQL = tableReadableUnderRlsSql('fact_withdrawals', 'elig_fw');

const DI_PAGE_ID_EXPR = (diAlias: string) =>
  `(CASE WHEN ${diAlias}.input_id ~ '^[0-9]{1,18}$' THEN ${diAlias}.input_id::bigint END)`;

function factWithdrawnArmSql(alias: string): string {
  const split = withdrawalCoversRowSplitSql('elig_fw', alias);
  const pre = withdrawalCoversRowSplitSql('elig_fws', alias);
  const anySubjectCovers = `(EXISTS (SELECT 1 FROM fact_withdrawals elig_fws WHERE elig_fws.source_id = ${alias}.source_id AND elig_fws.visibility = ${alias}.visibility AND ${pre.keyed})`
    + ` OR (${pre.rowUnbacked} AND EXISTS (SELECT 1 FROM fact_withdrawals elig_fws WHERE elig_fws.source_id = ${alias}.source_id AND elig_fws.visibility = ${alias}.visibility AND ${pre.subjectReachesUnbacked})))`;
  const matchHash = `(EXISTS (SELECT 1 FROM fact_withdrawals elig_fw WHERE elig_fw.source_id = ${alias}.source_id AND elig_fw.visibility = ${alias}.visibility AND ${split.keyed} AND elig_fw.fact_hash IN (elig_fp.fp, elig_fp.fp_v1))`
    + ` OR (${split.rowUnbacked} AND EXISTS (SELECT 1 FROM fact_withdrawals elig_fw WHERE elig_fw.source_id = ${alias}.source_id AND elig_fw.visibility = ${alias}.visibility AND ${split.subjectReachesUnbacked} AND elig_fw.fact_hash IN (elig_fp.fp, elig_fp.fp_v1))))`;
  return `SELECT 1 FROM (SELECT gbrain_fact_fingerprint(${alias}.fact) AS fp, gbrain_fact_fingerprint_v1(${alias}.fact) AS fp_v1 OFFSET 0) elig_fp WHERE ${alias}.expired_at IS NULL AND EXISTS (SELECT 1 FROM fact_withdrawals elig_fw_any LIMIT 1) AND ${anySubjectCovers} AND ${matchHash}`;
}

export function withdrawnFactHiddenSql(alias: string): string {
  return `NOT EXISTS (SELECT 1 WHERE NOT ${WITHDRAWALS_READABLE_SQL} UNION ALL ${factWithdrawnArmSql(alias)})`;
}

function factHoldingQuarantineSql(alias: string): string {
  const cond = `elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? '${QUARANTINE_KEY}')`;
  return `(${alias}.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = ${alias}.source_id AND elig_qp.slug = ${alias}.source_markdown_slug AND ${cond}))`;
}

function factProvQuarantineSql(alias: string): string {
  const prov = factProvenanceSlugSql(alias);
  const cond = `elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? '${QUARANTINE_KEY}')`;
  return `(${prov} IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = ${alias}.source_id AND elig_qp.slug = ${prov} AND ${cond}))`;
}

function factQuarantineExtraArmsSql(alias: string): string[] {
  const cond = `elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? '${QUARANTINE_KEY}')`;
  return [
    `SELECT 1 FROM derivation_inputs elig_qdi JOIN pages elig_qp ON elig_qp.id = ${DI_PAGE_ID_EXPR('elig_qdi')} WHERE ${factDerivationInputPagesExistSql('elig_qdi_any')} AND elig_qdi.derived_table = 'facts' AND elig_qdi.derived_id = ${alias}.id::text AND elig_qdi.input_table = 'pages' AND ${cond}`,
    ...factRenamedOriginPageArmsSql(alias, 'elig_qp', cond, 'elig_qrn'),
  ];
}

export function quarantinedProjectionHiddenSql(table: Exclude<EligibilityTable, 'pages'>, alias: string): string {
  if (table === 'facts') {
    return `(${factHoldingQuarantineSql(alias)} AND ${factProvQuarantineSql(alias)} AND NOT EXISTS (SELECT 1 WHERE NOT ${DERIVATION_INPUTS_READABLE_SQL} UNION ALL ${factQuarantineExtraArmsSql(alias).join(' UNION ALL ')}))`;
  }
  return `NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.id = ${alias}.page_id AND ${quarantined('elig_qp')})`;
}

function factDeletedArmsSql(alias: string): string[] {
  const prov = factProvenanceSlugSql(alias);
  const anyDel = 'EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL)';
  const cond = 'elig_dp.deleted_at IS NOT NULL';
  return [
    `SELECT 1 FROM pages elig_dp WHERE ${anyDel} AND elig_dp.source_id = ${alias}.source_id AND elig_dp.slug = ${alias}.source_markdown_slug AND ${cond}`,
    `SELECT 1 FROM pages elig_dp WHERE ${anyDel} AND elig_dp.source_id = ${alias}.source_id AND elig_dp.slug = ${alias}.entity_slug AND ${cond}`,
    `SELECT 1 FROM pages elig_dp WHERE ${anyDel} AND elig_dp.source_id = ${alias}.source_id AND elig_dp.slug = ${prov} AND ${cond}`,
    `SELECT 1 FROM derivation_inputs elig_ddi JOIN pages elig_dp ON elig_dp.id = ${DI_PAGE_ID_EXPR('elig_ddi')} WHERE ${anyDel} AND ${factDerivationInputPagesExistSql('elig_ddi_any')} AND elig_ddi.derived_table = 'facts' AND elig_ddi.derived_id = ${alias}.id::text AND elig_ddi.input_table = 'pages' AND ${cond}`,
    ...factRenamedOriginPageArmsSql(alias, 'elig_dp', cond, 'elig_drn', anyDel),
  ];
}

/**
 * A deleted page takes its projections with it: a fact held on, extracted from,
 * or about a soft-deleted page (`source_markdown_slug`, provenance origin slug,
 * recorded page derivation input, or `entity_slug`, in the fact's own source),
 * and a take or timeline entry of a soft-deleted page, is hidden from every
 * reader until the page is restored. Nothing is changed, so a restore brings
 * every row back as it was.
 */
export function deletedPageProjectionHiddenSql(table: Exclude<EligibilityTable, 'pages'>, alias: string): string {
  if (table === 'facts') {
    return `NOT EXISTS (SELECT 1 WHERE NOT ${DERIVATION_INPUTS_READABLE_SQL} UNION ALL ${factDeletedArmsSql(alias).join(' UNION ALL ')})`;
  }
  return `NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.id = ${alias}.page_id AND elig_dp.deleted_at IS NOT NULL)`;
}

/**
 * CEO-20: true for rows a proactive surface must not inject: tier at or below
 * agent_written and a write-gate flag receipt in an instruction family. The
 * receipt contract is the write gate's `write_gate_receipts (target_table,
 * target_id, verdict, reason_families)`; owner confirmation raises the tier,
 * which lifts the suppression without touching the receipt.
 */
export function activationSuppressedSql(table: EligibilityTable, alias: string): string {
  return `(${trustRankSql(`${alias}.trust_tier`)} <= ${TRUST_TIER_RANK[ACTIVATION_TIER_CEILING]}
    AND EXISTS (SELECT 1 FROM write_gate_receipts elig_r WHERE elig_r.target_table = '${table}' AND elig_r.target_id = ${alias}.id::text
      AND elig_r.verdict = 'flag' AND elig_r.reason_families && ARRAY[${ACTIVATION_REASON_FAMILIES.map(f => `'${f}'`).join(',')}]::text[]))`;
}

/**
 * Fail-closed RLS guard for `needs_rederive`: when row-level security is active
 * for the current role on `needs_rederive` (a non-owner NOBYPASSRLS role, or an
 * owner under FORCE ROW LEVEL SECURITY) and no permissive SELECT policy covers
 * that role, Postgres would otherwise read 0 rows from `needs_rederive` and
 * fail open on `NOT EXISTS`. Require either RLS inactive or a permissive
 * SELECT/ALL policy visible to the current role (matching v322's catalog check,
 * with no SECURITY DEFINER helper).
 */
export const REDERIVE_READABLE_SQL = tableReadableUnderRlsSql('needs_rederive', 'elig_nr');

/**
 * A row marked in `needs_rederive` (written by facts/derivation-inputs.ts on
 * purge or trust/propagation.ts on cross-source tier lowering) never surfaces
 * on read surfaces, even on reads that include expired or inactive rows.
 * Marks fail closed until an explicit rebuild or re-derivation removes or
 * replaces the row; ordinary `put_page` edits do not clear them.
 */
function factRederiveArmsSql(alias: string): string[] {
  const prov = factProvenanceSlugSql(alias);
  const anyNrPage = `EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages')`;
  const pageArm = (slugExpr: string) =>
    `SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = ${rederiveRowIdSql('elig_nr')} WHERE ${anyNrPage} AND elig_nrp.source_id = ${alias}.source_id AND elig_nrp.slug = ${slugExpr}`;
  return [
    `SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = ${alias}.id::text`,
    pageArm(`${alias}.source_markdown_slug`),
    pageArm(`${alias}.entity_slug`),
    pageArm(prov),
    `SELECT 1 FROM derivation_inputs elig_nrdi JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrdi.input_id WHERE ${anyNrPage} AND ${factDerivationInputPagesExistSql('elig_nrdi_any')} AND elig_nrdi.derived_table = 'facts' AND elig_nrdi.derived_id = ${alias}.id::text AND elig_nrdi.input_table = 'pages'`,
    `SELECT 1 FROM slug_aliases elig_nra JOIN pages elig_nrp ON elig_nrp.source_id = elig_nra.source_id AND elig_nrp.slug = elig_nra.canonical_slug JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = ${rederiveRowIdSql('elig_nr')} WHERE ${anyNrPage} AND EXISTS (SELECT 1 FROM slug_aliases elig_nra_any LIMIT 1) AND elig_nra.source_id = ${alias}.source_id AND elig_nra.alias_slug = ${prov}`,
    `SELECT 1 FROM slug_rename_history elig_nrh JOIN pages elig_nrp ON elig_nrp.source_id = elig_nrh.source_id AND elig_nrp.slug = elig_nrh.new_slug JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = ${rederiveRowIdSql('elig_nr')} WHERE ${anyNrPage} AND EXISTS (SELECT 1 FROM slug_rename_history elig_nrh_any LIMIT 1) AND elig_nrh.source_id = ${alias}.source_id AND elig_nrh.old_slug = ${prov}`,
  ];
}

export function rederiveHiddenSql(table: EligibilityTable, alias: string): string {
  const unmarked = (relation: EligibilityTable, id: string) =>
    `NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = '${relation}' AND elig_nr.derived_id = ${id}::text)`;
  const direct = unmarked(table, `${alias}.id`);
  if (table === 'pages') return `(${REDERIVE_READABLE_SQL} AND ${direct})`;
  if (table === 'facts') {
    return `NOT EXISTS (SELECT 1 WHERE NOT (${REDERIVE_READABLE_SQL} AND ${DERIVATION_INPUTS_READABLE_SQL} AND ${RENAME_TABLES_READABLE_SQL}) UNION ALL ${factRederiveArmsSql(alias).join(' UNION ALL ')})`;
  }
  const ownPage = unmarked('pages', `${alias}.page_id`);
  return table === 'takes' ? `(${REDERIVE_READABLE_SQL} AND ${direct} AND ${ownPage})`
    : `(${REDERIVE_READABLE_SQL} AND ${direct} AND ${ownPage} AND (${alias}.event_page_id IS NULL OR ${unmarked('pages', `${alias}.event_page_id`)}))`;
}

/**
 * True when page `alias` owns any take row marked in `needs_rederive` (or when
 * `needs_rederive` is hidden from the current role by RLS with no policy).
 * Salience reads treat `pages.emotional_weight` as 0 (and `salience_touched_at`
 * as unset) while any take on the page is marked so neither a stale cached
 * weight nor an in-flight `recompute_emotional_weight` write can leak a purged
 * take's signal.
 */
export function pageHasMarkedTakeSql(alias: string): string {
  return `(NOT ${REDERIVE_READABLE_SQL} OR EXISTS (SELECT 1 FROM takes elig_mt JOIN needs_rederive elig_mtnr ON elig_mtnr.derived_table = 'takes' AND elig_mtnr.derived_id = elig_mt.id::text WHERE elig_mt.page_id = ${alias}.id))`;
}

/**
 * True when a live page returned by a raw snapshot read (`engine.getPage`) is
 * hidden by `needs_rederive`. Uses `livePageIdsAt` (served on PGLite, Postgres,
 * and Rust) for live reads and falls back to `pageAwaitsRederive` when
 * `includeDeleted` is set or `livePageIdsAt` is unavailable on a mock engine.
 */
export async function isPageHiddenByRederive(
  engine: {
    livePageIdsAt?: (refs: Array<{ slug: string; source_id: string }>) => Promise<number[]>;
    pageAwaitsRederive?: (pageId: number) => Promise<boolean>;
  },
  page: { id: number; slug: string; source_id?: string | null },
  opts?: { includeDeleted?: boolean },
): Promise<boolean> {
  if (!opts?.includeDeleted && typeof engine.livePageIdsAt === 'function') {
    const live = await engine.livePageIdsAt([{ slug: page.slug, source_id: page.source_id ?? 'default' }]);
    return !live.includes(page.id);
  }
  if (typeof engine.pageAwaitsRederive === 'function') {
    return engine.pageAwaitsRederive(page.id);
  }
  return false;
}

/**
 * The whole row predicate for one projection table under a policy. Always
 * hides deleted-page and quarantined-page projections and rows awaiting re-derivation.
 * Gate holds never reach these tables (write_gate_holds) and purged rows are
 * deleted, so neither needs a clause here.
 */
export function projectionEligibleSql(
  table: Exclude<EligibilityTable, 'pages'>,
  alias: string,
  policy: ReadEligibility | undefined,
  opts?: { includeWithdrawn?: boolean; requireWithdrawalsReadable?: boolean },
): string {
  const includeWithdrawn = opts?.includeWithdrawn === true;
  const checkWithdrawalsReadable = !includeWithdrawn || opts?.requireWithdrawalsReadable === true;
  const clauses = table === 'facts'
    ? [
      factHoldingQuarantineSql(alias),
      factProvQuarantineSql(alias),
      `NOT EXISTS (${[
        `SELECT 1 WHERE NOT (${DERIVATION_INPUTS_READABLE_SQL} AND ${REDERIVE_READABLE_SQL}${checkWithdrawalsReadable ? ` AND ${WITHDRAWALS_READABLE_SQL}` : ''})`,
        ...factDeletedArmsSql(alias),
        ...factQuarantineExtraArmsSql(alias),
        ...factRederiveArmsSql(alias),
        ...(includeWithdrawn ? [] : [factWithdrawnArmSql(alias)]),
      ].join(' UNION ALL ')})`,
    ]
    : [
      deletedPageProjectionHiddenSql(table, alias),
      quarantinedProjectionHiddenSql(table, alias),
      rederiveHiddenSql(table, alias),
    ];
  if (policy?.floor) clauses.push(trustFloorSql(alias, policy.floor));
  if (policy?.suppressFlagged) clauses.push(`NOT ${activationSuppressedSql(table, alias)}`);
  return clauses.join(' AND ');
}

/** The page-level predicate (floor and activation) over a pages alias; 'TRUE' when the policy restricts nothing. */
export function pageEligibleSql(alias: string, policy: ReadEligibility | undefined): string {
  const clauses: string[] = [];
  if (policy?.floor) clauses.push(trustFloorSql(alias, policy.floor));
  if (policy?.suppressFlagged) clauses.push(`NOT ${activationSuppressedSql('pages', alias)}`);
  return clauses.length ? clauses.join(' AND ') : 'TRUE';
}

/**
 * Plan A5: `tp<id>:challenger|challenged` for the first pending supersede
 * proposal naming the row (as the new lower-tier row or the row it would
 * supersede), or NULL. labels.ts `parseContested` reads it back.
 */
export function contestedRefSql(table: Exclude<EligibilityTable, 'pages' | 'timeline_entries'>, alias: string): string {
  return `(SELECT 'tp' || elig_tp.id::text || ':' || CASE WHEN elig_tp.related_table = '${table}' AND elig_tp.related_id = ${alias}.id THEN 'challenger' ELSE 'challenged' END
    FROM trust_proposals elig_tp WHERE elig_tp.status = 'pending' AND elig_tp.action IN ('supersede_fact', 'supersede_take')
      AND ((elig_tp.target_table = '${table}' AND elig_tp.target_id = ${alias}.id) OR (elig_tp.related_table = '${table}' AND elig_tp.related_id = ${alias}.id))
    ORDER BY elig_tp.id LIMIT 1)`;
}
