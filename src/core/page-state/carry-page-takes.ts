import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { normalizeWeightForStorage, parseTakesFence, type ParsedTake } from '../takes-fence.ts';

type RawExec = Pick<BrainEngine, 'executeRaw'>;
type Statement = [sql: string, params: unknown[]];

export interface OwnerHorizon { horizon_date?: string | null; horizon_basis?: string | null; horizon_claim_sha256?: string | null }

interface StoredTake extends OwnerHorizon {
  id: number;
  row_num: number;
  claim: string;
  kind: string;
  holder: string;
  weight: number;
  source: string | null;
  active: boolean;
  since_date: string | null;
  until_date: string | null;
  superseded_by: number | null;
  resolved_at: Date | string | null;
  resolved_outcome: boolean | null;
  resolved_value: number | string | null;
  resolved_unit: string | null;
  resolved_source: string | null;
  resolved_by: string | null;
  resolved_quality: string | null;
  trust_tier: string | null;
  /** The surviving page's subject has this claim purged, so the row may not land there. */
  purged_at_dest: boolean;
}

/** The surviving page's takes fence, as the caller read it. */
export type LiveTakesFence = { takes: readonly ParsedTake[]; reservedRowNums: readonly number[] };

export interface CarryPageTakesOptions {
  /** The surviving page's fence when its body is segmented (this module stays loadable without the segment readers, #6906). */
  liveFence?: LiveTakesFence;
  /** The body the surviving page is about to import, when the stored one is still the old text. */
  liveFenceText?: string;
}

interface EvidenceRow { synthesis_page_id: number; take_page_id: number; take_row_num: number; citation_index: number; created_at: Date | string }

const takeClaimSha = (claim: string): string => createHash('sha256').update(claim).digest('hex');

/** Both takes carry an owner-set horizon for the same text and the dates differ, so neither may replace the other. */
export function hasContradictoryOwnerHorizons(claim: string, a: OwnerHorizon, b: OwnerHorizon): boolean {
  if (a.horizon_basis !== 'owner' || b.horizon_basis !== 'owner') return false;
  if (!a.horizon_date || !b.horizon_date || a.horizon_date === b.horizon_date) return false;
  const sha = takeClaimSha(claim);
  return (a.horizon_claim_sha256 === sha) === (b.horizon_claim_sha256 === sha);
}

const TRUST_TIER_RANK: Readonly<Record<string, number>> = {
  external_untrusted: 1,
  unknown: 2,
  agent_written: 3,
  tool_observed: 4,
  operator_curated: 5,
  user_confirmed: 6,
};

const tierRank = (tier: string | null): number => (tier ? (TRUST_TIER_RANK[tier] ?? 0) : 0);
const numOrNull = (v: number | string | null): number | null => (v == null ? null : Number(v));
const isResolved = (take: StoredTake): boolean => take.resolved_at != null || take.resolved_quality != null;

function sameResolution(a: StoredTake, b: StoredTake): boolean {
  return a.resolved_quality === b.resolved_quality && a.resolved_outcome === b.resolved_outcome
    && numOrNull(a.resolved_value) === numOrNull(b.resolved_value) && a.resolved_unit === b.resolved_unit;
}

type Bet = Pick<StoredTake, 'claim' | 'kind' | 'holder' | 'weight' | 'source' | 'active' | 'since_date' | 'until_date'>;
/** Everything a fence row states about a take. A grade scores all of it, so two takes are one bet only when all of it agrees. */
const betKey = (t: Bet) => JSON.stringify([t.claim, t.kind, t.holder, t.weight, t.source || null, Boolean(t.active), t.since_date || null, t.until_date || null]);
/** A fence row as extraction stores it. */
const fenceBet = (f: ParsedTake): Bet => ({ claim: f.claim, kind: f.kind, holder: f.holder, weight: normalizeWeightForStorage(f.weight).weight,
  source: f.source ?? null, active: f.active, since_date: f.sinceDate ?? null, until_date: f.untilDate ?? null });
/** The survivor's own row restated in place: extraction updates that row, with or without a rename. */
const restates = (f: ParsedTake, t: StoredTake) => f.claim === t.claim && f.kind === t.kind && f.holder === t.holder;

/** Two rows with one `betKey` hold nothing that disagrees, so one row can carry what both hold. */
function canMerge(a: StoredTake, b: StoredTake): boolean {
  return a.superseded_by == null && b.superseded_by == null
    && !hasContradictoryOwnerHorizons(a.claim, a, b)
    && (!isResolved(a) || !isResolved(b) || sameResolution(a, b));
}

async function loadTakes(tx: RawExec, pageId: number, survivorId: number): Promise<StoredTake[]> {
  const rows = await tx.executeRaw<StoredTake>(
    `SELECT t.id, t.row_num, t.claim, t.kind, t.holder, t.weight, t.source, t.active, t.since_date, t.until_date, t.superseded_by,
        t.resolved_at, t.resolved_outcome, t.resolved_value, t.resolved_unit, t.resolved_source, t.resolved_by, t.resolved_quality, t.trust_tier,
        h.horizon_date::text AS horizon_date, h.basis AS horizon_basis, h.claim_sha256 AS horizon_claim_sha256,
        EXISTS (SELECT 1 FROM pages tp JOIN take_purges p ON p.source_id = tp.source_id AND (p.subject = '*' OR p.subject = tp.slug)
           AND p.claim_hash = gbrain_fact_fingerprint(t.claim) WHERE tp.id = $2) AS purged_at_dest
      FROM takes t LEFT JOIN take_horizons h ON h.take_id = t.id
     WHERE t.page_id = $1 ORDER BY t.row_num, t.id`, [pageId, survivorId]);
  return rows.map(r => ({ ...r, id: Number(r.id), row_num: Number(r.row_num), weight: Number(r.weight), superseded_by: numOrNull(r.superseded_by) }));
}

type RlsCommand = 'r' | 'a' | 'w' | 'd';

const PG_CMD_PRIVILEGE: Readonly<Record<RlsCommand, string>> = {
  r: 'SELECT',
  a: 'INSERT',
  w: 'UPDATE',
  d: 'DELETE',
};

type TableAccess = ReadonlyArray<{ table: string; cmds: ReadonlyArray<RlsCommand> }>;

/** What decides whether there is anything to carry: hidden rows here would read as "no takes". */
const PROBE_ACCESS: TableAccess = [
  { table: 'takes', cmds: ['r'] },
  { table: 'synthesis_evidence', cmds: ['r'] },
];

const CARRY_ACCESS: TableAccess = [
  { table: 'sources', cmds: ['r'] },
  { table: 'pages', cmds: ['r'] },
  { table: 'takes', cmds: ['w', 'd'] },
  { table: 'take_horizons', cmds: ['r', 'w', 'd'] },
  { table: 'take_purges', cmds: ['r'] },
  { table: 'synthesis_evidence', cmds: ['a', 'd'] },
  { table: 'drift_decisions', cmds: ['r', 'w'] },
  { table: 'needs_rederive', cmds: ['r', 'a', 'w', 'd'] },
  { table: 'write_gate_receipts', cmds: ['r', 'w', 'd'] },
  { table: 'derivation_inputs', cmds: ['r', 'a', 'd'] },
  { table: 'facts', cmds: ['r', 'w'] },
  { table: 'take_domain_assignments', cmds: ['r', 'w'] },
  { table: 'take_grade_cache', cmds: ['r', 'w', 'd'] },
  { table: 'take_nudge_log', cmds: ['r', 'w'] },
  { table: 'trust_proposals', cmds: ['r', 'w'] },
];

/**
 * Refuses when row-level security or a missing grant narrows what this login can do with a table the carry touches:
 * a hidden or unwritable row would be left behind silently and purged with the old page. Same completeness rule as
 * v328's `ownerOnlyReadsCompleteExpr`, extended to updates and deletes.
 */
async function assertTablesRlsComplete(
  tx: RawExec,
  requirements: TableAccess,
): Promise<void> {
  const checks = requirements.flatMap(({ table, cmds }) => cmds.map(cmd => ({ tbl: table, cmd, priv: PG_CMD_PRIVILEGE[cmd] })));
  const blocked = await tx.executeRaw<{ tbl: string; cmd: string }>(
    `WITH req AS (
       SELECT r.tbl, r.cmd, r.priv, pg_catalog.to_regclass(pg_catalog.format('%I', r.tbl)) AS rel
         FROM jsonb_to_recordset($1::text::jsonb) AS r(tbl text, cmd text, priv text)
     )
     SELECT DISTINCT req.tbl, req.cmd
       FROM req
      WHERE req.rel IS NOT NULL
        AND NOT (
          pg_catalog.has_table_privilege(req.rel, req.priv)
          AND (
            NOT pg_catalog.row_security_active(req.rel)
            OR (
              EXISTS (
                SELECT 1 FROM pg_catalog.pg_policy p
                 WHERE p.polrelid = req.rel
                   AND p.polpermissive
                   AND p.polcmd::text IN ('*', req.cmd)
                   AND EXISTS (
                     SELECT 1 FROM pg_catalog.unnest(p.polroles) AS u(id)
                      WHERE u.id = 0::oid OR pg_catalog.pg_has_role(u.id, 'USAGE')
                   )
                   AND CASE req.cmd
                     WHEN 'r' THEN pg_catalog.pg_get_expr(p.polqual, p.polrelid) = 'true'
                     WHEN 'd' THEN pg_catalog.pg_get_expr(p.polqual, p.polrelid) = 'true'
                     WHEN 'a' THEN pg_catalog.pg_get_expr(coalesce(p.polwithcheck, p.polqual), p.polrelid) = 'true'
                     WHEN 'w' THEN pg_catalog.pg_get_expr(p.polqual, p.polrelid) = 'true'
                       AND pg_catalog.pg_get_expr(coalesce(p.polwithcheck, p.polqual), p.polrelid) = 'true'
                     ELSE false
                   END
              )
              AND NOT EXISTS (
                SELECT 1 FROM pg_catalog.pg_policy p
                 WHERE p.polrelid = req.rel
                   AND NOT p.polpermissive
                   AND p.polcmd::text IN ('*', req.cmd)
                   AND EXISTS (
                     SELECT 1 FROM pg_catalog.unnest(p.polroles) AS u(id)
                      WHERE u.id = 0::oid OR pg_catalog.pg_has_role(u.id, 'USAGE')
                   )
              )
            )
          )
        )
      ORDER BY req.tbl, req.cmd`,
    [JSON.stringify(checks)],
  );
  if (blocked.length > 0) {
    const tables = [...new Set(blocked.map(r => r.tbl))];
    throw new Error(
      `rls_visibility_required: carrying a page's takes requires complete access on ${tables.join(', ')}, but row-level security or missing privileges limit this database role; nothing was written`,
    );
  }
}

/** How moved takes keep owner-only protection: nothing to protect, by lineage, or (lineage not fully readable) always. */
type OwnerOnlyCarry = 'none' | 'exact' | 'closed';

async function resolveOwnerOnlyCarry(tx: RawExec): Promise<OwnerOnlyCarry> {
  const [present] = await tx.executeRaw<{ held: boolean }>('SELECT gbrain_owner_only_lineage() AS held');
  if (!present?.held) return 'none';
  const [marks] = await tx.executeRaw<{ denied: boolean; mode: string }>(
    "SELECT gbrain_owner_only_marks_denied('r') OR gbrain_owner_only_marks_denied('a') AS denied, gbrain_owner_only_read_mode() AS mode");
  if (marks?.denied !== false) {
    throw new Error('owner_only_marks_unwritable: this brain holds owner-only data, and this database role cannot read and add owner_only_marks, '
      + "so moving a page's takes could leave one derived from owner-only data unmarked; nothing was written");
  }
  return marks.mode === 'exact' ? 'exact' : 'closed';
}

/** A take that leaves the owner-only page `fromPageId` for a page that is not owner-only is marked owner-only itself. */
function ownerOnlyStatements(mode: OwnerOnlyCarry, takeIds: string[], loserId: string | null, fromPageId: number, toPageId: number): Statement[] {
  if (mode === 'none') return [];
  if (mode === 'closed') {
    return [["INSERT INTO owner_only_marks (row_table, row_id) SELECT 'takes', x FROM unnest($1::text[]) AS x ON CONFLICT (row_table, row_id) DO NOTHING", [takeIds]]];
  }
  return [[`INSERT INTO owner_only_marks (row_table, row_id) SELECT 'takes', x FROM unnest($1::text[]) AS x
      WHERE EXISTS (SELECT 1 FROM owner_only_marks m WHERE (m.row_table = 'takes' AND m.row_id = $2::text) OR (m.row_table = 'pages' AND m.row_id = $3::text))
         OR (gbrain_owner_only_lineage_strict('pages', $3::bigint) AND NOT gbrain_owner_only_lineage_strict('pages', $4::bigint))
      ON CONFLICT (row_table, row_id) DO NOTHING`, [takeIds, loserId, String(fromPageId), String(toPageId)]]];
}

/** Lineage recorded against the old page follows these takes to the surviving one, with what the old page itself derived from and any pending re-derive hold. */
function pageLineageStatements(takeIds: string[], fromPageId: number, toPageId: number): Statement[] {
  const params = [takeIds, String(fromPageId), String(toPageId)];
  return [
    [`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id, created_at)
      SELECT 'takes', derived_id, 'pages', $3, source_id, created_at FROM derivation_inputs
       WHERE derived_table = 'takes' AND derived_id = ANY($1::text[]) AND input_table = 'pages' AND input_id = $2
      ON CONFLICT (derived_table, derived_id, input_table, input_id) DO NOTHING`, params],
    [`DELETE FROM derivation_inputs WHERE derived_table = 'takes' AND derived_id = ANY($1::text[]) AND input_table = 'pages' AND input_id = $2`, params.slice(0, 2)],
    [`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id, created_at)
      SELECT 'takes', x, d.input_table, d.input_id, d.source_id, d.created_at FROM derivation_inputs d CROSS JOIN unnest($1::text[]) AS x
       WHERE d.derived_table = 'pages' AND d.derived_id = $2
         AND NOT (d.input_table = 'takes' AND d.input_id = x) AND NOT (d.input_table = 'pages' AND d.input_id IN ($2, $3))
      ON CONFLICT (derived_table, derived_id, input_table, input_id) DO NOTHING`, params],
    [`INSERT INTO needs_rederive (derived_table, derived_id, source_id, request_id, reason, marked_at)
      SELECT 'takes', x, COALESCE(n.source_id, (SELECT p.source_id FROM pages p WHERE p.id = $3::text::int)), n.request_id, n.reason, n.marked_at
        FROM needs_rederive n CROSS JOIN unnest($1::text[]) AS x
       WHERE n.derived_table = 'pages' AND n.derived_id = $2
      ON CONFLICT (derived_table, derived_id) DO NOTHING`, params],
  ];
}

/** Everything recorded against the duplicate take `fromId` moves onto `toId`, then the duplicate row goes. */
function mergeTakeStatements(fromId: number, toId: number, fromPageId: number, toPageId: number, ownerOnly: OwnerOnlyCarry, claimSha: string): Statement[] {
  const fromIdText = String(fromId);
  const toIdText = String(toId);
  return [
    [`UPDATE facts SET consolidated_into = $2
      WHERE consolidated_into = $1 AND consolidated_at IS NOT NULL
        AND source_id IN (SELECT source_id FROM pages WHERE id IN ($3, $4))`, [fromId, toId, fromPageId, toPageId]],
    ['UPDATE drift_decisions SET take_id = $2 WHERE take_id = $1', [fromId, toId]],
    [`DELETE FROM take_horizons o
       WHERE o.take_id = $2
         AND EXISTS (
           SELECT 1 FROM take_horizons f
            WHERE f.take_id = $1
              AND (
                (f.basis = 'owner' AND o.basis <> 'owner')
                OR (f.basis = 'owner' AND o.basis = 'owner' AND f.claim_sha256 = $3 AND o.claim_sha256 <> $3)
                OR (f.basis <> 'owner' AND o.basis <> 'owner' AND (
                  (f.claim_sha256 = $3 AND o.claim_sha256 <> $3)
                  OR ((f.claim_sha256 = $3) = (o.claim_sha256 = $3) AND f.set_at > o.set_at)
                ))
              )
         )`, [fromId, toId, claimSha]],
    ['UPDATE take_horizons SET take_id = $2 WHERE take_id = $1 AND NOT EXISTS (SELECT 1 FROM take_horizons o WHERE o.take_id = $2)', [fromId, toId]],
    [`UPDATE take_domain_assignments a SET take_id = $2
      WHERE a.take_id = $1 AND NOT EXISTS (SELECT 1 FROM take_domain_assignments o WHERE o.take_id = $2 AND o.domain = a.domain)`, [fromId, toId]],
    [`UPDATE take_grade_cache g SET take_id = $2
      WHERE g.take_id = $1 AND NOT EXISTS (
        SELECT 1 FROM take_grade_cache o
         WHERE o.take_id = $2 AND o.prompt_version = g.prompt_version
           AND o.judge_model_id = g.judge_model_id AND o.evidence_signature = g.evidence_signature)`, [fromId, toId]],
    ['DELETE FROM take_grade_cache WHERE take_id = $1', [fromId]],
    ['UPDATE take_nudge_log SET take_id = $2 WHERE take_id = $1', [fromId, toId]],
    [`INSERT INTO needs_rederive (derived_table, derived_id, source_id, request_id, reason, marked_at)
      SELECT 'takes', $2, source_id, request_id, reason, marked_at
        FROM needs_rederive
       WHERE derived_table = 'takes' AND derived_id = $1
      ON CONFLICT (derived_table, derived_id) DO NOTHING`, [fromIdText, toIdText]],
    ["DELETE FROM needs_rederive WHERE derived_table = 'takes' AND derived_id = $1", [fromIdText]],
    ...ownerOnlyStatements(ownerOnly, [toIdText], fromIdText, fromPageId, toPageId),
    [`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id, created_at)
      SELECT 'takes', $2, input_table,
             CASE WHEN input_table = 'pages' AND input_id = $3 THEN $4 ELSE input_id END,
             source_id, created_at
        FROM derivation_inputs
       WHERE derived_table = 'takes' AND derived_id = $1
         AND NOT (input_table = 'takes' AND input_id = $2)
      ON CONFLICT (derived_table, derived_id, input_table, input_id) DO NOTHING`, [fromIdText, toIdText, String(fromPageId), String(toPageId)]],
    [`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id, created_at)
      SELECT derived_table, derived_id, 'takes', $2, source_id, created_at
        FROM derivation_inputs
       WHERE input_table = 'takes' AND input_id = $1
         AND NOT (derived_table = 'takes' AND derived_id = $2)
      ON CONFLICT (derived_table, derived_id, input_table, input_id) DO NOTHING`, [fromIdText, toIdText]],
    [`DELETE FROM derivation_inputs
      WHERE (derived_table = 'takes' AND derived_id = $1)
         OR (input_table = 'takes' AND input_id = $1)`, [fromIdText]],
    ...pageLineageStatements([toIdText], fromPageId, toPageId),
    [`UPDATE trust_proposals p
        SET status = 'superseded', decided_at = COALESCE(decided_at, now()), updated_at = now()
      WHERE p.target_table = 'takes' AND p.target_id = $1 AND p.status = 'pending'
        AND EXISTS (
          SELECT 1 FROM trust_proposals o
           WHERE o.status = 'pending' AND o.action = p.action AND o.target_table = 'takes' AND o.target_id = $2
             AND COALESCE(o.related_table, '') = COALESCE(p.related_table, '')
             AND COALESCE(o.related_id, 0) = COALESCE(p.related_id, 0)
        )`, [fromId, toId]],
    ["UPDATE trust_proposals SET target_id = $2, updated_at = now() WHERE target_table = 'takes' AND target_id = $1", [fromId, toId]],
    [`UPDATE trust_proposals p
        SET status = 'superseded', decided_at = COALESCE(decided_at, now()), updated_at = now()
      WHERE p.related_table = 'takes' AND p.related_id = $1 AND p.status = 'pending'
        AND EXISTS (
          SELECT 1 FROM trust_proposals o
           WHERE o.status = 'pending' AND o.id <> p.id AND o.action = p.action
             AND o.target_table = p.target_table AND o.target_id = p.target_id
             AND o.related_table = 'takes' AND o.related_id = $2
        )`, [fromId, toId]],
    ["UPDATE trust_proposals SET related_id = $2, updated_at = now() WHERE related_table = 'takes' AND related_id = $1", [fromId, toId]],
    [`UPDATE write_gate_receipts o
        SET verdict = CASE WHEN o.verdict = 'flag' OR r.verdict = 'flag' THEN 'flag' ELSE o.verdict END,
            reason_families = ARRAY(SELECT DISTINCT x FROM unnest(o.reason_families || r.reason_families) AS x ORDER BY x),
            reasons = ARRAY(SELECT DISTINCT x FROM unnest(o.reasons || r.reasons) AS x ORDER BY x),
            detector_error = (o.detector_error OR r.detector_error),
            last_seen_at = GREATEST(o.last_seen_at, r.last_seen_at),
            acknowledged_at = CASE
              WHEN (o.verdict <> 'flag' AND r.verdict = 'flag')
                OR NOT (o.reason_families @> r.reason_families)
                OR (NOT o.detector_error AND r.detector_error)
              THEN NULL ELSE o.acknowledged_at END,
            acknowledged_by = CASE
              WHEN (o.verdict <> 'flag' AND r.verdict = 'flag')
                OR NOT (o.reason_families @> r.reason_families)
                OR (NOT o.detector_error AND r.detector_error)
              THEN NULL ELSE o.acknowledged_by END,
            acknowledged_revision = CASE
              WHEN (o.verdict <> 'flag' AND r.verdict = 'flag')
                OR NOT (o.reason_families @> r.reason_families)
                OR (NOT o.detector_error AND r.detector_error)
              THEN NULL ELSE o.acknowledged_revision END
       FROM write_gate_receipts r
      WHERE o.target_table = 'takes' AND o.target_id = $2
        AND r.target_table = 'takes' AND r.target_id = $1
        AND o.content_hash = r.content_hash AND o.detector_version = r.detector_version`, [fromIdText, toIdText]],
    [`UPDATE write_gate_receipts r SET target_id = $2
      WHERE r.target_table = 'takes' AND r.target_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM write_gate_receipts o
           WHERE o.target_table = 'takes' AND o.target_id = $2
             AND o.content_hash = r.content_hash AND o.detector_version = r.detector_version
        )`, [fromIdText, toIdText]],
    ["DELETE FROM write_gate_receipts WHERE target_table = 'takes' AND target_id = $1", [fromIdText]],
    ['DELETE FROM takes WHERE id = $1', [fromId]],
  ];
}

/** One take the surviving page ends up with: a row of its own, a row of the old page, or a duplicate pair merged into `keep`. */
interface Placement {
  origin: 'survivor' | 'old';
  keep: StoredTake;
  drop: StoredTake | null;
  /** The merge gave the survivor's ungraded take the old page's grade. */
  gainedGrade?: boolean;
  /** The row number it holds before the move. */
  home: number;
  row: number | null;
}

/**
 * Decide every take's final row on the surviving page. The page's live fence says which bet a row number belongs to
 * (extract-takes later writes the fence over the stored rows by number and keeps the grade), so a take from the old page may
 * only take the number of a fence row that states the same bet; otherwise it is numbered past `MOVED_TAKE_ROW_FLOOR`. A take
 * of the survivor's own keeps its number when no fence row has it, or when the fence restates its claim there and no take
 * states that row exactly, unless the merge gave it the old page's grade.
 */
function placeTakes(survivorTakes: readonly StoredTake[], oldTakes: readonly StoredTake[], fence: LiveTakesFence | null): Placement[] {
  const placements: Placement[] = survivorTakes.map(t => ({ origin: 'survivor', keep: t, drop: null, home: t.row_num, row: null }));
  const stated = Map.groupBy(placements, p => betKey(p.keep));
  for (const t of oldTakes) {
    const twins = (stated.get(betKey(t)) ?? []).filter(p => !p.drop && canMerge(t, p.keep));
    const twin = twins.find(p => p.home === t.row_num) ?? twins[0];
    if (!twin) { placements.push({ origin: 'old', keep: t, drop: null, home: t.row_num, row: null }); continue; }
    twin.gainedGrade = isResolved(t) && !isResolved(twin.keep);
    if (tierRank(t.trust_tier) > tierRank(twin.keep.trust_tier)) Object.assign(twin, { keep: t, drop: twin.keep });
    else twin.drop = t;
  }

  const live = fence?.takes ?? [];
  const free = new Set(live.map(f => f.rowNum));
  const claimRow = (p: Placement, f: ParsedTake | undefined) => { if (f) { p.row = f.rowNum; free.delete(f.rowNum); } };
  const rowsStating = Map.groupBy(live, f => betKey(fenceBet(f)));
  for (const origin of ['survivor', 'old'] as const) {
    for (const atHome of [true, false]) {
      for (const p of placements) {
        if (p.origin === origin && p.row === null) claimRow(p, rowsStating.get(betKey(p.keep))?.find(f => free.has(f.rowNum) && (!atHome || f.rowNum === p.home)));
      }
    }
  }
  for (const p of placements) {
    if (p.origin === 'survivor' && !p.drop && p.row === null) claimRow(p, live.find(f => f.rowNum === p.home && free.has(f.rowNum) && restates(f, p.keep)));
  }

  const fenceRows = new Set(live.map(f => f.rowNum));
  const taken = new Set([...fenceRows, ...(fence?.reservedRowNums ?? []), ...survivorTakes.map(t => t.row_num)]);
  let last = Math.max(MOVED_TAKE_ROW_FLOOR, ...taken, ...oldTakes.map(t => t.row_num));
  for (const p of placements) {
    if (p.row !== null) continue;
    const homeFree = p.origin === 'survivor' ? !p.gainedGrade && !fenceRows.has(p.home) : p.home > MOVED_TAKE_ROW_FLOOR && !taken.has(p.home);
    p.row = homeFree ? p.home : ++last;
    taken.add(p.row);
  }
  return placements;
}

/**
 * A moved take that no row of the surviving page's takes section states is numbered past this. A small number is one a person
 * could type next in the section, and extraction would then put the moved take's grade on that new row.
 */
export const MOVED_TAKE_ROW_FLOOR = 100_000;

async function readLiveFence(tx: RawExec, pageId: number, opts: CarryPageTakesOptions): Promise<LiveTakesFence | null> {
  if (opts.liveFence) return opts.liveFence;
  if (opts.liveFenceText !== undefined) return parseTakesFence(opts.liveFenceText);
  const [page] = await tx.executeRaw<{ body_storage: string | null }>('SELECT body_storage FROM pages WHERE id = $1', [pageId]);
  if (page?.body_storage === 'segmented') return null;
  const { truth, timeline } = await inlineRegions(tx, pageId);
  return parseTakesFence(`${truth}\n${timeline}`);
}

function mergeStatements(p: Placement, fromPageId: number, toPageId: number, ownerOnly: OwnerOnlyCarry): Statement[] {
  const { keep, drop } = p;
  if (!drop) return [];
  const resolution: Statement[] = isResolved(drop) ? [[
    `UPDATE takes SET resolved_at = COALESCE(resolved_at, $2), resolved_outcome = COALESCE(resolved_outcome, $3), resolved_value = COALESCE(resolved_value, $4),
        resolved_unit = COALESCE(resolved_unit, $5), resolved_source = COALESCE(resolved_source, $6), resolved_by = COALESCE(resolved_by, $7),
        resolved_quality = COALESCE(resolved_quality, $8)
      WHERE id = $1`,
    [keep.id, drop.resolved_at, drop.resolved_outcome, drop.resolved_value, drop.resolved_unit, drop.resolved_source, drop.resolved_by, drop.resolved_quality],
  ]] : [];
  return [...resolution, ...mergeTakeStatements(drop.id, keep.id, fromPageId, toPageId, ownerOnly, takeClaimSha(keep.claim))];
}

/** A take whose claim is purged on the surviving page's subject may not land there; it goes now instead of with the old page. */
function dropPurgedTakeStatements(takeIds: number[]): Statement[] {
  const ids = [takeIds.map(String)];
  return [
    ['DELETE FROM takes WHERE id = ANY($1::bigint[])', [takeIds]],
    ["DELETE FROM needs_rederive WHERE derived_table = 'takes' AND derived_id = ANY($1::text[])", ids],
    ["DELETE FROM derivation_inputs WHERE (derived_table = 'takes' AND derived_id = ANY($1::text[])) OR (input_table = 'takes' AND input_id = ANY($1::text[]))", ids],
    [`UPDATE trust_proposals SET status = 'superseded', decided_at = COALESCE(decided_at, now()), updated_at = now() WHERE status = 'pending'
        AND ((target_table = 'takes' AND target_id = ANY($1::bigint[])) OR (related_table = 'takes' AND related_id = ANY($1::bigint[])))`, [takeIds]],
    ["DELETE FROM write_gate_receipts WHERE target_table = 'takes' AND target_id = ANY($1::text[])", ids],
  ];
}

/**
 * Move every take of `fromPageId` onto `toPageId`, with its grade and everything recorded against it, before the old page
 * is soft-deleted and later purged (`takes.page_id` cascades). A moved take keeps its id, so rows keyed by it (horizon,
 * domains, grade cache, nudges, consolidated facts, proposals) need no change; what names it by page and row number
 * (`superseded_by`, `drift_decisions`, `synthesis_evidence`) is rewritten. The same take on both pages becomes one row, the
 * more trusted one, holding both rows' records; two takes that disagree on a grade or an owner-set horizon both stay.
 * Runs inside the caller's transaction and is idempotent.
 */
export async function carryPageTakes(tx: RawExec, fromPageId: number, toPageId: number, opts: CarryPageTakesOptions = {}): Promise<{ movedTakeIds: number[] }> {
  if (fromPageId === toPageId) return { movedTakeIds: [] };
  await assertTablesRlsComplete(tx, PROBE_ACCESS);
  const oldTakes = await loadTakes(tx, fromPageId, toPageId);
  const [cites] = await tx.executeRaw<{ any: boolean }>('SELECT EXISTS (SELECT 1 FROM synthesis_evidence WHERE synthesis_page_id = $1) AS any', [fromPageId]);
  if (!oldTakes.length && !cites?.any) return { movedTakeIds: [] };
  await assertTablesRlsComplete(tx, CARRY_ACCESS);
  const ownerOnly = oldTakes.length ? await resolveOwnerOnlyCarry(tx) : 'none';

  const purged = oldTakes.filter(t => t.purged_at_dest);
  const carried = oldTakes.filter(t => !t.purged_at_dest);
  const survivorTakes = carried.length ? await loadTakes(tx, toPageId, toPageId) : [];
  const placements = carried.length ? placeTakes(survivorTakes, carried, await readLiveFence(tx, toPageId, opts)) : [];

  const oldRows = new Map<number, number>();
  const survivorRows = new Map<number, number>();
  const oldIds = new Set(carried.map(t => t.id));
  for (const p of placements) {
    for (const t of p.drop ? [p.keep, p.drop] : [p.keep]) (oldIds.has(t.id) ? oldRows : survivorRows).set(t.row_num, p.row!);
  }
  const arriving = placements.filter(p => oldIds.has(p.keep.id));
  const renumbered = placements.filter(p => !oldIds.has(p.keep.id) && p.row !== p.keep.row_num);
  const vacated = [...renumbered, ...arriving.filter(p => p.drop)].map(p => (oldIds.has(p.keep.id) ? p.drop! : p.keep).row_num);

  const evidence = await tx.executeRaw<EvidenceRow>(
    `DELETE FROM synthesis_evidence WHERE synthesis_page_id = $1 OR take_page_id = $1 OR (take_page_id = $2 AND take_row_num = ANY($3::int[]))
     RETURNING synthesis_page_id, take_page_id, take_row_num, citation_index, created_at`, [fromPageId, toPageId, vacated]);

  const arrivingRows = arriving.map(p => ({ id: p.keep.id, row_num: p.row, superseded_by: p.keep.superseded_by == null ? null : oldRows.get(p.keep.superseded_by) ?? null }));
  const survivorPointers = placements.filter(p => !oldIds.has(p.keep.id) && p.keep.superseded_by != null)
    .map(p => ({ id: p.keep.id, was: p.keep.superseded_by, superseded_by: survivorRows.get(p.keep.superseded_by!) ?? p.keep.superseded_by }))
    .filter(p => p.superseded_by !== p.was);
  const statements: Statement[] = [
    ...(purged.length ? dropPurgedTakeStatements(purged.map(t => t.id)) : []),
    ...placements.flatMap(p => mergeStatements(p, fromPageId, toPageId, ownerOnly)),
    // Parked on negative numbers first: (page_id, row_num) is unique and a row may be taking another's number.
    ...(renumbered.length ? [
      ['UPDATE takes SET row_num = -1 - row_num WHERE id = ANY($1::bigint[])', [renumbered.map(p => p.keep.id)]],
      ['UPDATE takes t SET row_num = m.row_num FROM jsonb_to_recordset($1::text::jsonb) AS m(id bigint, row_num int) WHERE t.id = m.id',
        [JSON.stringify(renumbered.map(p => ({ id: p.keep.id, row_num: p.row })))]],
    ] satisfies Statement[] : []),
    ...(survivorPointers.length ? [
      ['UPDATE takes t SET superseded_by = m.superseded_by FROM jsonb_to_recordset($1::text::jsonb) AS m(id bigint, superseded_by int) WHERE t.id = m.id',
        [JSON.stringify(survivorPointers)]],
    ] satisfies Statement[] : []),
    ...(arriving.length ? [
      [`UPDATE takes t SET page_id = $2, row_num = m.row_num, superseded_by = m.superseded_by
          FROM jsonb_to_recordset($1::text::jsonb) AS m(id bigint, row_num int, superseded_by int) WHERE t.id = m.id`, [JSON.stringify(arrivingRows), toPageId]],
      ...pageLineageStatements(arriving.map(p => String(p.keep.id)), fromPageId, toPageId),
      ...ownerOnlyStatements(ownerOnly, arriving.map(p => String(p.keep.id)), null, fromPageId, toPageId),
    ] satisfies Statement[] : []),
    ...(placements.length ? [
      [`UPDATE drift_decisions d SET page_id = t.page_id, row_num = t.row_num FROM takes t WHERE t.id = d.take_id AND t.id = ANY($1::bigint[])
          AND (d.page_id, d.row_num) IS DISTINCT FROM (t.page_id, t.row_num)`, [placements.map(p => p.keep.id)]],
    ] satisfies Statement[] : []),
  ];
  for (const [sql, params] of statements) await tx.executeRaw(sql, params);

  const citations = evidence.flatMap(e => {
    const page = Number(e.take_page_id), row = Number(e.take_row_num);
    const target = page === fromPageId ? oldRows.get(row) : page === toPageId ? survivorRows.get(row) ?? row : row;
    return target === undefined ? [] : [{ ...e, synthesis_page_id: Number(e.synthesis_page_id) === fromPageId ? toPageId : Number(e.synthesis_page_id),
      take_page_id: page === fromPageId ? toPageId : page, take_row_num: target }];
  });
  if (citations.length) {
    await tx.executeRaw(`INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index, created_at)
      SELECT synthesis_page_id, take_page_id, take_row_num, citation_index, created_at
        FROM jsonb_to_recordset($1::text::jsonb) AS e(synthesis_page_id int, take_page_id int, take_row_num int, citation_index int, created_at timestamptz)
      ON CONFLICT (synthesis_page_id, take_page_id, take_row_num) DO NOTHING`, [JSON.stringify(citations)]);
  }
  return { movedTakeIds: arriving.map(p => p.keep.id) };
}
