import type { BrainEngine } from '../engine.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { normalizeWeightForStorage, parseTakesFence, type ParsedTake } from '../takes-fence.ts';

type RawExec = Pick<BrainEngine, 'executeRaw'>;
type Statement = [sql: string, params: unknown[]];

interface StoredTake {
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
  resolved_value: number | string | null;
  resolved_unit: string | null;
  resolved_source: string | null;
  resolved_by: string | null;
  resolved_quality: string | null;
  trust_tier: string | null;
}

/** A take of the old page, with what decides whether it moves. */
interface OldTake extends StoredTake {
  /** The surviving page's subject has this claim purged, so the row may not land there. */
  purged_at_dest: boolean;
  /** Something a person or a job recorded names this row. */
  referenced: boolean;
}

/** The surviving page's takes fence, as the caller read it. */
export type LiveTakesFence = { takes: readonly ParsedTake[]; reservedRowNums: readonly number[] };

export interface CarryPageTakesOptions {
  /** Reads the surviving page's fence when its body is segmented (this module stays loadable without the segment readers, #6906); null when it can't be read. */
  liveFence?: () => Promise<LiveTakesFence | null>;
  /** The body the surviving page is about to import, when the stored one is an older copy of the same file. */
  liveFenceText?: string;
}

interface EvidenceRow { synthesis_page_id: number; take_page_id: number; take_row_num: number; citation_index: number; created_at: Date | string }

/** A moved take and the surviving page's own take that states the same bet. */
export interface RepeatedTake { row_num: number; own_row_num: number; graded: boolean; own_graded: boolean }

export interface CarriedTakes { movedTakeIds: number[]; repeated: RepeatedTake[] }

/** What a rename or merge says about the takes the page now holds twice, with the command that removes one of each pair without losing its only grade. */
export function repeatedTakesNote(sourceId: string, slug: string, repeated: readonly RepeatedTake[]): string | null {
  if (!repeated.length) return null;
  return [`${slug} now holds ${repeated.length} take(s) twice, because both pages had them. While both rows of a pair are graded, that take counts twice in the scorecard. To keep one row of each:`,
    ...repeated.map(r => `  #${r.own_row_num} and #${r.row_num} are the same take (${r.graded && r.own_graded ? 'both graded' : r.graded ? `only #${r.row_num} is graded` : r.own_graded ? `only #${r.own_row_num} is graded` : 'neither graded'}): `
      + `gbrain takes remove ${slug} --row ${r.graded && !r.own_graded ? r.own_row_num : r.row_num} --source-id ${sourceId}`)].join('\n');
}

const isResolved = (take: StoredTake): boolean => take.resolved_at != null || take.resolved_quality != null;

type Bet = Pick<StoredTake, 'claim' | 'kind' | 'holder' | 'weight' | 'source' | 'active' | 'since_date' | 'until_date'>;
/** Everything a fence row states about a take. A grade scores all of it, so two takes are one bet only when all of it agrees. */
const betKey = (t: Bet) => JSON.stringify([t.claim, t.kind, t.holder, t.weight, t.source || null, Boolean(t.active), t.since_date || null, t.until_date || null]);
/** What makes a stored take the section's row with its number (`takeRowIdentity`, generations/fence.ts). */
const takeIdentity = (t: Bet) => JSON.stringify([t.claim, t.kind, t.holder]);
/** A fence row as extraction stores it. */
const fenceBet = (f: ParsedTake): Bet => ({ claim: f.claim, kind: f.kind, holder: f.holder, weight: normalizeWeightForStorage(f.weight).weight,
  source: f.source ?? null, active: f.active, since_date: f.sinceDate ?? null, until_date: f.untilDate ?? null });

const DAY_MS = 86_400_000;
/** Writing the fence row over the stored take leaves its grade as it is. A fence shows the day of a grade, not its time. */
function keepsGrade(f: ParsedTake, t: StoredTake): boolean {
  if (!isResolved(t) || (f.resolvedAt === undefined && f.resolvedQuality === undefined)) return true;
  return f.resolvedAt !== undefined && t.resolved_at != null && Math.abs(Date.parse(f.resolvedAt) - new Date(t.resolved_at).getTime()) < DAY_MS
    && f.resolvedQuality === (t.resolved_quality ?? undefined) && (f.resolvedEvidence || null) === (t.resolved_source || null)
    && (f.resolvedValue ?? null) === (t.resolved_value == null ? null : Number(t.resolved_value))
    && (f.resolvedUnit || null) === (t.resolved_unit || null) && (f.resolvedBy || null) === (t.resolved_by || null);
}

const TAKE_COLUMNS = `t.id, t.row_num, t.claim, t.kind, t.holder, t.weight, t.source, t.active, t.since_date, t.until_date, t.superseded_by,
        t.resolved_at, t.resolved_value, t.resolved_unit, t.resolved_source, t.resolved_by, t.resolved_quality, t.trust_tier`;
const numbered = <T extends StoredTake>(r: T): T => ({ ...r, id: Number(r.id), row_num: Number(r.row_num), weight: Number(r.weight),
  superseded_by: r.superseded_by == null ? null : Number(r.superseded_by) });

const loadTakes = async (tx: RawExec, pageId: number) =>
  (await tx.executeRaw<StoredTake>(`SELECT ${TAKE_COLUMNS} FROM takes t WHERE t.page_id = $1 ORDER BY t.row_num`, [pageId])).map(numbered);

/** The old page's takes, locked, so a grade being saved to one is seen or waits. */
async function lockOldTakes(tx: RawExec, pageId: number, survivorId: number): Promise<OldTake[]> {
  await tx.executeRaw('SELECT id FROM takes WHERE page_id = $1 ORDER BY id FOR UPDATE', [pageId]);
  return (await tx.executeRaw<OldTake>(`SELECT ${TAKE_COLUMNS},
        EXISTS (SELECT 1 FROM pages tp JOIN take_purges p ON p.source_id = tp.source_id AND (p.subject = '*' OR p.subject = tp.slug)
           AND p.claim_hash = gbrain_fact_fingerprint(t.claim) WHERE tp.id = $2) AS purged_at_dest,
        EXISTS (SELECT 1 FROM take_horizons x WHERE x.take_id = t.id AND x.basis = 'owner')
          OR EXISTS (SELECT 1 FROM drift_decisions x WHERE x.take_id = t.id)
          OR EXISTS (SELECT 1 FROM take_domain_assignments x WHERE x.take_id = t.id)
          OR EXISTS (SELECT 1 FROM take_grade_cache x WHERE x.take_id = t.id)
          OR EXISTS (SELECT 1 FROM take_nudge_log x WHERE x.take_id = t.id)
          OR EXISTS (SELECT 1 FROM facts x WHERE x.consolidated_into = t.id)
          OR EXISTS (SELECT 1 FROM synthesis_evidence x WHERE x.take_page_id = t.page_id AND x.take_row_num = t.row_num)
          OR EXISTS (SELECT 1 FROM trust_proposals x WHERE (x.target_table = 'takes' AND x.target_id = t.id) OR (x.related_table = 'takes' AND x.related_id = t.id))
          OR EXISTS (SELECT 1 FROM write_gate_receipts x WHERE x.target_table = 'takes' AND x.target_id = t.id::text)
          OR EXISTS (SELECT 1 FROM derivation_inputs x WHERE x.input_table = 'takes' AND x.input_id = t.id::text) AS referenced
      FROM takes t WHERE t.page_id = $1 ORDER BY t.row_num`, [pageId, survivorId])).map(numbered);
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
  { table: 'takes', cmds: ['w'] },
  { table: 'take_horizons', cmds: ['r'] },
  { table: 'take_purges', cmds: ['r'] },
  { table: 'synthesis_evidence', cmds: ['a', 'd'] },
  { table: 'drift_decisions', cmds: ['r', 'w'] },
  { table: 'needs_rederive', cmds: ['r', 'a'] },
  { table: 'write_gate_receipts', cmds: ['r'] },
  { table: 'derivation_inputs', cmds: ['r', 'a', 'd'] },
  { table: 'facts', cmds: ['r'] },
  { table: 'take_domain_assignments', cmds: ['r'] },
  { table: 'take_grade_cache', cmds: ['r'] },
  { table: 'take_nudge_log', cmds: ['r'] },
  { table: 'trust_proposals', cmds: ['r'] },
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
  const [present] = await tx.executeRaw<{ held: boolean; hidden: boolean }>("SELECT gbrain_owner_only_lineage() AS held, gbrain_owner_only_marks_denied('r') AS hidden");
  // A restore can lose the note that this brain has held owner-only data; the marks themselves still say so.
  const marked = async () => (await tx.executeRaw('SELECT 1 FROM owner_only_marks LIMIT 1')).length > 0;
  if (!present?.held && (present?.hidden !== false || !await marked())) return 'none';
  const [marks] = await tx.executeRaw<{ denied: boolean; mode: string }>(
    "SELECT gbrain_owner_only_marks_denied('r') OR gbrain_owner_only_marks_denied('a') AS denied, gbrain_owner_only_read_mode() AS mode");
  if (marks?.denied !== false) {
    throw new Error('owner_only_marks_unwritable: this brain holds owner-only data, and this database role cannot read and add owner_only_marks, '
      + "so moving a page's takes could leave one derived from owner-only data unmarked; nothing was written");
  }
  return marks.mode === 'exact' ? 'exact' : 'closed';
}

/** A take that leaves the owner-only page `fromPageId` for a page that is not owner-only is marked owner-only itself. */
function ownerOnlyStatements(mode: OwnerOnlyCarry, takeIds: string[], fromPageId: number, toPageId: number): Statement[] {
  if (mode === 'none') return [];
  if (mode === 'closed') {
    return [["INSERT INTO owner_only_marks (row_table, row_id) SELECT 'takes', x FROM unnest($1::text[]) AS x ON CONFLICT (row_table, row_id) DO NOTHING", [takeIds]]];
  }
  return [[`INSERT INTO owner_only_marks (row_table, row_id) SELECT 'takes', x FROM unnest($1::text[]) AS x
      WHERE EXISTS (SELECT 1 FROM owner_only_marks m WHERE m.row_table = 'pages' AND m.row_id = $2::text)
         OR (gbrain_owner_only_lineage_strict('pages', $2::bigint) AND NOT gbrain_owner_only_lineage_strict('pages', $3::bigint))
      ON CONFLICT (row_table, row_id) DO NOTHING`, [takeIds, String(fromPageId), String(toPageId)]]];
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

/** Moved takes that no row of the surviving page's takes section states start above a multiple of this, at least half of it past every number on the page. */
export const MOVED_TAKE_ROW_BLOCK = 100_000;
/** Above any number a person would type, for a page whose takes section can't be read. */
const UNREAD_FENCE_ROW_FLOOR = 1_000_000_000;
const ROW_NUM_MAX = 2_147_483_647;

/** Numbers no row of either page has and nobody continuing a list by hand reaches: extraction would put a moved take's grade on such a row. */
function* freshRowNumbers(taken: ReadonlySet<number>): Generator<number> {
  const start = Math.ceil((Math.max(0, ...taken) + MOVED_TAKE_ROW_BLOCK / 2) / MOVED_TAKE_ROW_BLOCK) * MOVED_TAKE_ROW_BLOCK;
  for (let n = start + 1; n <= ROW_NUM_MAX; n++) yield n;
  for (let n = ROW_NUM_MAX; n > 0; n--) if (n <= start && !taken.has(n)) yield n;
}

/**
 * The takes that keep their number: the surviving page's section states exactly this take under it, no take of that page
 * is stored there yet, and extraction would leave the grade alone. This is the renamed file's own section, so the take
 * lands on its own row. A superseded take keeps its number only when the take that replaced it does.
 */
function statedInPlace(takes: readonly StoredTake[], survivorRows: ReadonlySet<number>, fence: LiveTakesFence | null): Set<number> {
  const rows = new Map((fence?.takes ?? []).map(f => [f.rowNum, f]));
  let kept = takes.filter(t => {
    const f = rows.get(t.row_num);
    return f && !survivorRows.has(t.row_num) && betKey(fenceBet(f)) === betKey(t) && keepsGrade(f, t);
  });
  for (let before = -1; before !== kept.length;) {
    before = kept.length;
    const numbers = new Set(kept.map(t => t.row_num));
    kept = kept.filter(t => t.superseded_by == null || numbers.has(t.superseded_by));
  }
  return new Set(kept.map(t => t.id));
}

interface OwnTake { row_num: number; graded: boolean; trust_tier: string | null }

/**
 * The surviving page's takes by what they state, as they will stand once its section is indexed: a stored take, or the
 * section's row where that is not stored yet or rates the same claim another way; such a row gets its file's trust level,
 * which the old page's stands for (`fileTier`). A stored take with another claim, kind or holder keeps its number, so the
 * section's row with that number may not be stored (#13283) and nothing is left to it, unless the section is the page's
 * own, edited (`edited`). `listed`: the section holds the take, or holds no takes.
 */
function survivorTakes(stored: readonly StoredTake[], fence: LiveTakesFence | null, inPlace: ReadonlySet<number>, fileTier: string, edited: boolean): Map<string, Array<OwnTake & { listed: boolean }>> {
  const rows = new Map(stored.map(t => [t.row_num, { bet: betKey(t), identity: takeIdentity(t), row_num: t.row_num, graded: isResolved(t), trust_tier: t.trust_tier, listed: !fence?.takes.length }]));
  for (const f of fence?.takes ?? []) {
    if (inPlace.has(f.rowNum)) continue;
    const stated = fenceBet(f), bet = betKey(stated), identity = takeIdentity(stated), own = rows.get(f.rowNum);
    if (own && own.identity !== identity && !edited) continue;
    rows.set(f.rowNum, own?.bet === bet ? { ...own, listed: true } : { bet, identity, row_num: f.rowNum, graded: f.resolvedQuality !== undefined, trust_tier: fileTier, listed: true });
  }
  return Map.groupBy(rows.values(), r => r.bet);
}

async function readLiveFence(tx: RawExec, pageId: number, segmented: boolean, opts: CarryPageTakesOptions): Promise<LiveTakesFence | null> {
  if (opts.liveFenceText !== undefined) return parseTakesFence(opts.liveFenceText);
  if (segmented) return await opts.liveFence?.() ?? null;
  const { truth, timeline } = await inlineRegions(tx, pageId);
  return parseTakesFence(`${truth}\n${timeline}`);
}

const SUPERSEDED_TEXT = /superseded by #(\d+)/gi;

/**
 * Move the takes of `fromPageId` onto `toPageId`, with their grades and everything recorded against them, before the old
 * page is soft-deleted and later purged (`takes.page_id` cascades). The surviving page's own takes are never changed,
 * deleted or combined with another: a take both pages hold stays twice, and `repeated` names both rows. A moved take keeps
 * its id, so rows keyed by it need no change; what names it by page and row number (`superseded_by` and its text,
 * `drift_decisions`, `synthesis_evidence`) is rewritten.
 *
 * Two kinds of take stay behind and go with the old page: one whose claim is purged on the surviving page's subject, and
 * an ungraded copy of a take the surviving page keeps under a number of its own that nothing recorded names. Runs inside the caller's
 * transaction and is idempotent.
 */
export async function carryPageTakes(tx: RawExec, fromPageId: number, toPageId: number, opts: CarryPageTakesOptions = {}): Promise<CarriedTakes> {
  if (fromPageId === toPageId) return { movedTakeIds: [], repeated: [] };
  await assertTablesRlsComplete(tx, PROBE_ACCESS);
  const [present] = await tx.executeRaw<{ takes: boolean; cites: boolean }>(`SELECT EXISTS (SELECT 1 FROM takes WHERE page_id = $1) AS takes,
    EXISTS (SELECT 1 FROM synthesis_evidence WHERE synthesis_page_id = $1) AS cites`, [fromPageId]);
  if (!present?.takes && !present?.cites) return { movedTakeIds: [], repeated: [] };
  await assertTablesRlsComplete(tx, CARRY_ACCESS);

  const oldTakes = present.takes ? await lockOldTakes(tx, fromPageId, toPageId) : [];
  const allowed = oldTakes.filter(t => !t.purged_at_dest);
  const stored = allowed.length ? await loadTakes(tx, toPageId) : [];
  const [page] = await tx.executeRaw<{ segmented: boolean; file_tier: string | null; versions: boolean }>(`SELECT p.body_storage = 'segmented' AS segmented, o.trust_tier AS file_tier,
      EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = $2) AS versions
    FROM pages p LEFT JOIN pages o ON o.id = $2 WHERE p.id = $1`, [toPageId, fromPageId]);
  const fence = allowed.length ? await readLiveFence(tx, toPageId, page?.segmented === true, opts) : null;
  const inPlace = statedInPlace(allowed, new Set(stored.map(t => t.row_num)), fence);
  const own = survivorTakes(stored, fence, new Set(allowed.filter(t => inPlace.has(t.id)).map(t => t.row_num)), page?.file_tier ?? 'unknown', opts.liveFenceText !== undefined && page?.versions !== true);
  const bareCopyOf = (t: OldTake) => inPlace.has(t.id) || isResolved(t) || t.referenced ? undefined : own.get(betKey(t))?.find(o => o.listed && o.trust_tier === t.trust_tier);
  const moving = allowed.filter(t => !bareCopyOf(t));

  // A number the section listed when it was last recorded would let the next write take the moved take for that row (highestTakeNumber).
  const [recorded] = moving.length ? await tx.executeRaw<{ highest: number | null }>(`SELECT max(split_part(i.item_key, ':', 2)::int) AS highest FROM pages p
      JOIN derived_generations g ON g.source_id = p.source_id AND g.kind = 'take_fence' AND g.owner_key = 'page:' || p.slug AND g.state = 'live'
      JOIN derived_generation_items i ON i.generation_id = g.id AND i.item_key LIKE 'row:%' WHERE p.id = $1`, [toPageId]) : [];
  const fresh = freshRowNumbers(new Set([...stored, ...oldTakes].map(t => t.row_num).concat(Number(recorded?.highest ?? 0), (fence?.takes ?? []).map(f => f.rowNum), fence?.reservedRowNums ?? [], fence ? [] : [UNREAD_FENCE_ROW_FLOOR])));
  const rowOf = new Map(moving.map(t => [t.row_num, inPlace.has(t.id) ? t.row_num : fresh.next().value!]));
  // `updated_at` is new, so no older version of the surviving page counts as proof that its section held a moved take (takesFenceHeld).
  // A take left behind as a copy is named through the surviving page's own row.
  const pointers = new Map(allowed.map(t => [t.row_num, rowOf.get(t.row_num) ?? bareCopyOf(t)!.row_num]));

  const evidence = await tx.executeRaw<EvidenceRow>(
    `DELETE FROM synthesis_evidence WHERE synthesis_page_id = $1 OR (take_page_id = $1 AND take_row_num = ANY($2::int[]))
     RETURNING synthesis_page_id, take_page_id, take_row_num, citation_index, created_at`, [fromPageId, [...rowOf.keys()]]);
  if (moving.length) {
    const ids = moving.map(t => String(t.id));
    const rows = moving.map(t => ({ id: t.id, row_num: rowOf.get(t.row_num), superseded_by: t.superseded_by == null ? null : pointers.get(t.superseded_by) ?? null,
      source: t.active ? t.source : t.source?.replace(SUPERSEDED_TEXT, (_, n: string) => pointers.has(Number(n)) ? `superseded by #${pointers.get(Number(n))}` : 'superseded') ?? null }));
    const statements: Statement[] = [
      [`UPDATE takes t SET page_id = $2, row_num = m.row_num, superseded_by = m.superseded_by, source = m.source, updated_at = clock_timestamp()
          FROM jsonb_to_recordset($1::text::jsonb) AS m(id bigint, row_num int, superseded_by int, source text) WHERE t.id = m.id`, [JSON.stringify(rows), toPageId]],
      ...pageLineageStatements(ids, fromPageId, toPageId),
      ...ownerOnlyStatements(await resolveOwnerOnlyCarry(tx), ids, fromPageId, toPageId),
      ['UPDATE drift_decisions d SET page_id = t.page_id, row_num = t.row_num FROM takes t WHERE t.id = d.take_id AND t.id = ANY($1::bigint[])', [moving.map(t => t.id)]],
    ];
    for (const [sql, params] of statements) await tx.executeRaw(sql, params);
  }

  if (evidence.length) {
    const citations = evidence.map(e => {
      const row = Number(e.take_page_id) === fromPageId ? rowOf.get(Number(e.take_row_num)) : undefined;
      return { ...e, synthesis_page_id: Number(e.synthesis_page_id) === fromPageId ? toPageId : Number(e.synthesis_page_id),
        ...(row === undefined ? {} : { take_page_id: toPageId, take_row_num: row }) };
    });
    await tx.executeRaw(`INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index, created_at)
      SELECT synthesis_page_id, take_page_id, take_row_num, citation_index, created_at
        FROM jsonb_to_recordset($1::text::jsonb) AS e(synthesis_page_id int, take_page_id int, take_row_num int, citation_index int, created_at timestamptz)
      ON CONFLICT (synthesis_page_id, take_page_id, take_row_num) DO NOTHING`, [JSON.stringify(citations)]);
  }
  return { movedTakeIds: moving.map(t => t.id), repeated: moving.flatMap(t => {
    const twins = inPlace.has(t.id) ? undefined : own.get(betKey(t));
    const twin = twins?.find(o => o.graded) ?? twins?.[0];
    return twin ? [{ row_num: rowOf.get(t.row_num)!, own_row_num: twin.row_num, graded: isResolved(t), own_graded: twin.graded }] : [];
  }) };
}
