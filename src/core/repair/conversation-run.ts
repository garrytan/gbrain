/**
 * `gbrain repair conversation-run --since <time>`: take back, as a group, what a run of
 * `gbrain extract-conversation-facts` saved, and `--undo <id>` to put it back. No model calls.
 *
 * Taken back: the active facts and page outcomes ("done" marks) the extractor saved in [since, until), optionally of one
 * source or one model (`write_origin.model`, recorded since this kind exists). A fact is expired, never deleted, and
 * carries `write_origin.taken_back` (the group's id and its slot), which is all an undo needs; it is no withdrawal, so a
 * later extraction may save the same claim again. With the marks go the page's saved progress and window records, so the
 * page is read again whole.
 *
 * Kept, and counted by reason (KEPT_DETAILS): what the owner confirmed, edited, corrected or built on.
 *
 * Given back: the page's facts that the run's publication replaced (expired at the instant it saved its own rows, or marked
 * `write_origin.replaced` in the window), with their slots.
 *
 * Entity pages: a take the consolidate phase made from a cluster with taken-back facts is struck through in the page's takes
 * table (its row is made inactive), unless a fact that stays says the same; the facts that stay are free to be promoted
 * again, and one that a taken-back fact had closed is open again (its recorded before-state, or the next fact that stays).
 * The take's `write_origin.taken_back` holds the before-state, so consolidate passes over it and an undo restores it.
 *
 * Order: conversation pages (phase 0, database only, in batches), then entity pages (phase 1). An entity page's takes, facts
 * and own lines change in one publication (its text keeps its tier: the edit authors nothing), so a stopped, pending or
 * refused step leaves it as it was, and the approved set stays until every entity page is done. Preview-bound and destructive
 * (`--apply --expect <hash> --yes`); a fact that changed since the preview stays and is counted. Never automatic.
 */
import type { GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
import { stagedOccurrenceIdForOrdinal, WHOLE_PAGE_OCCURRENCE_ID } from '../facts/conversation-page-progress.ts';
import { bumpConversationPublicationSeq } from '../facts/conversation-publication.ts';
import { factFingerprintsLateralSql, isWithdrawnFactSql } from '../facts/withdrawal-join-sql.ts';
import { normalizeClaimWhitespace, parseFactsFence, renderFactsTable, replaceOrInsertFactsFence } from '../facts-fence.ts';
import { fenceRewriteWarnings } from '../fence-shared.ts';
import { CONSOLIDATION_KIND } from '../generations/adapters/fact-rows.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import type { SegmentDerivationInput } from '../page-body/derivations.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { withTrustKeep } from '../persistence/context.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import type { ClaimPhaseClock } from '../persistence/claim-phase.ts';
import { digest } from '../persistence/digest.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { preparePageMutation } from '../persistence/page-prepare.ts';
import { consolidationCloses, fenceCloseInstant, maintenancePreflight, submitDatabaseMaintenanceIntent, submitMaintenanceIntent } from '../persistence/prepared-maintenance.ts';
import { clearApprovedSet, loadApprovedSet, previewChangedError, previewHash, saveApprovedSet } from '../persistence/preview-approval.ts';
import { wholeBodySnapshot } from '../persistence/segmented-apply.ts';
import { shellQuote } from '../shell-quote.ts';
import { parseTakesFence } from '../takes-fence.ts';
import { takesPreparation } from '../takes-write.ts';
import { afterCursor, REPAIR_ITEM_FAILURE_CODES, type RepairHandler, type RepairItem, type RepairItemOutcome, type RepairPlan, type RepairResult, type RepairScope } from './core.ts';

export const CONVERSATION_RUN_INTENT = 'managed_maintenance_conversation_run';
/** The request slug of a step that writes no page: a dot-led segment, which no page slug may have. */
export const RUN_ANCHOR_SLUG = '.maintenance/conversation-run';
const COMMAND = 'conversation-run';
const RUN_SOURCE = 'cli:extract-conversation-facts';
const BATCH_PAGES = 25;
const BATCH_FACTS = 400;
const EXAMPLES = 5;
const GROUP_ID_CHARS = 12;
const EXAMPLE_CHARS = 160;
const MARKS = [...AUDIT_ROW_SOURCES];

/** What the command line selects: the window of a run (`until` a concrete instant), or the taken-back group to undo. */
export interface ConversationRunSelection { since?: string; until?: string; model?: string; undo?: string }

/** Which rows a run saved: created in [since, until), of one configured extraction model when `model` is set. */
export interface RunWindow { since: string; until: string; model: string | null }

type KeptReason = 'owner_confirmed' | 'corrected' | 'replaces_a_fact' | 'open_loop' | 'page_built_on_it' | 'take_decided';
const KEPT_DETAILS: Record<KeptReason, string> = {
  owner_confirmed: 'you confirmed or edited it',
  corrected: 'a newer fact replaced it',
  replaces_a_fact: 'it replaced another fact',
  open_loop: 'an open loop points at it',
  page_built_on_it: 'a saved page was written from it',
  take_decided: 'you resolved or confirmed the take made from it',
};

/** One conversation page: the approved facts with the digest of what the preview read of each, the older facts to give back, and, for an undo, the group's rows. */
interface RunPage { slug: string; facts: Array<[id: number, hash: string]>; older?: number[]; rows?: number[] }
interface RunEntity { slug: string; takes: number[] }
type RunStep = { op: 'take' | 'undo'; id: string; window: RunWindow | null; pages?: RunPage[]; entity?: RunEntity };
interface ApprovedStep { source_id: string; step: RunStep; selection: string }
interface RunItem extends RepairItem { step: RunStep; hash: string }

/** What one database step changed. */
interface StepCounts { facts: number; changed: number; marks: number; given_back: number; read_again: number; takes: number; takes_left: number; reopened: number; close_left: number; page_lines: number }
const noCounts = (): StepCounts => ({ facts: 0, changed: 0, marks: 0, given_back: 0, read_again: 0, takes: 0, takes_left: 0, reopened: 0, close_left: 0, page_lines: 0 });

const inWindow = (f: string, since: string, until: string, model: string) => `(${f}.created_at >= ${since}::timestamptz AND ${f}.created_at < ${until}::timestamptz
  AND (${model}::text IS NULL OR ${f}.write_origin->>'model' = ${model}::text))`;
/** SQL: the reading record `d` was first written in the run and not touched since. A later run rewrites the records it only reuses, their model too, but keeps `created_at`. */
const readByRun = (d: string, since: string, until: string) => `(${d}.created_at >= ${since}::timestamptz AND ${d}.updated_at < ${until}::timestamptz)`;
/** One page's rows by its index, which holds numbered rows (every row of the extractor has a number); a whole table is read per page otherwise. */
const onPage = (f: string, slug: string) => `${f}.source_markdown_slug=${slug} AND ${f}.row_num IS NOT NULL`;
const ofPage = (f: string, slug: string | null) => slug === null ? 'AND $6::text IS NULL' : `AND ${onPage(f, '$6::text')}`;
const ownerTouched = (row: string) => `(COALESCE(${row}.trust_tier,'') IN ('operator_curated','user_confirmed') OR COALESCE(${row}.write_origin ? 'owner_decision', false))`;
const builtOn = (table: 'facts' | 'takes', id: string) => `EXISTS (SELECT 1 FROM derivation_inputs d JOIN pages dp ON dp.id::text=d.derived_id AND dp.deleted_at IS NULL
  WHERE d.derived_table='pages' AND d.input_table='${table}' AND d.input_id=${id}::text)`;
const withdrawn = (f: string, fp: string) => isWithdrawnFactSql({ factAlias: f, subjectSql: `(w.subject='*' OR w.subject=${f}.entity_slug)`, fpExpr: `${fp}.fp`, fpV1Expr: `${fp}.fp_v1` });
/** `write_origin` with the group's marker; `extra` adds its fields. A marker of an earlier group is kept under `prev`. */
const marked = (id: string, extra: string) => `COALESCE(write_origin,'{}'::jsonb) || jsonb_build_object('taken_back',
  jsonb_strip_nulls(jsonb_build_object('id',${id}::text,'prev',write_origin->'taken_back',${extra})))`;
const unmarked = `NULLIF(CASE WHEN write_origin->'taken_back'->'prev' IS NULL THEN write_origin - 'taken_back'
  ELSE jsonb_set(write_origin,'{taken_back}',write_origin->'taken_back'->'prev') END, '{}'::jsonb)`;
const SLOT = "CASE WHEN dimension IS NULL THEN NULL ELSE jsonb_build_object('dimension',dimension,'value',value,'value_hash',value_hash,'dim_status',dim_status) END";
const NO_SLOT = 'dimension=NULL,value=NULL,value_hash=NULL,dim_status=NULL';
const iso = (column: string) => `to_json(${column})#>>'{}'`;
const same = (a: string, b: string) => normalizeClaimWhitespace(a) === normalizeClaimWhitespace(b);

/** SQL columns: why the owner's use of fact `f` keeps it (`t`: the take made from it, joined by KEPT_TAKE). */
const KEPT_TAKE = 'LEFT JOIN takes t ON t.id=f.consolidated_into AND t.created_at >= f.created_at';
const KEPT_COLUMNS = `${ownerTouched('f')} AS owner_confirmed, f.superseded_by IS NOT NULL AS corrected,
           EXISTS (SELECT 1 FROM facts g WHERE g.superseded_by=f.id) AS replaces_a_fact,
           EXISTS (SELECT 1 FROM open_loops o WHERE o.fact_id=f.id) AS open_loop,
           ${builtOn('facts', 'f.id')} OR (t.id IS NOT NULL AND ${builtOn('takes', 't.id')}) AS page_built_on_it,
           t.id IS NOT NULL AND (t.resolved_at IS NOT NULL OR ${ownerTouched('t')}) AS take_decided`;
const keptBecause = (row: Record<KeptReason, boolean>) => (Object.keys(KEPT_DETAILS) as KeptReason[]).find(reason => row[reason]) ?? null;

interface FactRow { id: number; source_id: string; slug: string; fact: string; model: string | null; take_id: number | null; hash: string; kept: KeptReason | null }

/** The run's active facts (of one page with `slug`), each with why it stays, or null. Read-only. */
async function runFacts(db: BrainEngine, sourceIds: string[], window: RunWindow, slug: string | null = null): Promise<FactRow[]> {
  const rows = await db.executeRaw<Record<KeptReason, boolean> & { id: number | string; source_id: string; slug: string; fact: string; entity_slug: string | null; visibility: string;
    model: string | null; take_id: number | string | null }>(`
    SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact, f.entity_slug, f.visibility, f.write_origin->>'model' AS model, f.consolidated_into AS take_id,
           ${KEPT_COLUMNS}
      FROM facts f ${KEPT_TAKE}
     WHERE f.source_id=ANY($1::text[]) AND f.source=$2 AND f.expired_at IS NULL AND ${inWindow('f', '$3', '$4', '$5')}
       ${ofPage('f', slug)}
     ORDER BY f.source_id, f.source_markdown_slug, f.id`, [sourceIds, RUN_SOURCE, window.since, window.until, window.model, slug]);
  return rows.map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug, fact: row.fact, model: row.model, take_id: row.take_id === null ? null : Number(row.take_id),
    hash: digest([row.fact, row.entity_slug, row.visibility, row.take_id === null ? null : Number(row.take_id)]).slice(0, 16),
    kept: keptBecause(row) }));
}

interface ReplacedRow { id: number; source_id: string; slug: string; fact: string }

/**
 * The facts the run's publications replaced on their page and that are still gone: not the run's own, not corrected or
 * forgotten since, and not said by a fact still active on the page (`goes`: the active rows the take-back expires). Of one
 * page, only the ones its preview named (`older`, by id: a page deleted and put back since has no row numbers left on them).
 */
async function replacedFacts(db: BrainEngine, sourceIds: string[], window: RunWindow, page: RunPage | null, goes: ReadonlySet<number>): Promise<ReplacedRow[]> {
  const rows = await db.executeRaw<{ id: number | string; source_id: string; slug: string; fact: string; copies: Array<number | string> | null }>(`
    WITH run AS (SELECT DISTINCT r.source_id, r.source_markdown_slug, r.created_at FROM facts r
      WHERE r.source_id=ANY($1::text[]) AND (r.source=$2 OR r.source=ANY($7::text[])) AND ${inWindow('r', '$3', '$4', '$5')} ${ofPage('r', page?.slug ?? null)})
    SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact,
           ARRAY(SELECT a.id FROM facts a WHERE a.source_id=f.source_id AND ${onPage('a', 'f.source_markdown_slug')} AND a.source=$2 AND a.expired_at IS NULL
             AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug AND gbrain_fact_fingerprint(a.fact)=fp.fp) AS copies
      FROM facts f ${factFingerprintsLateralSql('f', 'fp')}
     WHERE f.source_id=ANY($1::text[]) AND f.source=$2 AND f.expired_at IS NOT NULL AND f.superseded_by IS NULL AND NOT COALESCE(${inWindow('f', '$3', '$4', '$5')}, false)
       ${page ? 'AND f.id=ANY($8::bigint[]) AND f.source_markdown_slug=$6::text' : ''}
       AND (f.write_origin->'taken_back' IS NULL OR f.write_origin->'taken_back' ? 'was')
       AND (EXISTS (SELECT 1 FROM run WHERE run.source_id=f.source_id AND run.source_markdown_slug=f.source_markdown_slug AND run.created_at=f.expired_at)
         OR ($5::text IS NULL AND (f.write_origin->'replaced'->>'at')::timestamptz=f.expired_at AND f.expired_at >= $3::timestamptz AND f.expired_at < $4::timestamptz))
       AND NOT ${withdrawn('f', 'fp')}
     ORDER BY f.source_id, f.source_markdown_slug, f.id`, [sourceIds, RUN_SOURCE, window.since, window.until, window.model, page?.slug ?? null, MARKS, ...(page ? [page.older ?? []] : [])]);
  return rows.filter(row => (row.copies ?? []).every(id => goes.has(Number(id)))).map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug, fact: row.fact }));
}

interface TakeRow { id: number; source_id: string; slug: string; page_id: number; row_num: number; claim: string; active: boolean; automatic: boolean; at: string; mark: TakeMark | null }
interface MemberRow { id: number; take_id: number; fact: string; value: number | string | null; at: string; dated: boolean; origin: unknown; expired: boolean; valid_until: string | null;
  consolidated_at: string; before: { valid_until?: string | null } | null }
/** A take's before-state: the taken-back facts in it, and what changed on the facts that stay (`by`: the taken-back fact that had closed it; `shown`: the page's own table had that end). */
interface TakeMark { id: string; retired?: boolean; back?: number[]; undone?: boolean; facts?: Array<{ id: number; consolidated_at?: string; by?: number; before?: string; after?: string; shown?: boolean }> }

const readTakes = async (db: BrainEngine, ids: number[]): Promise<TakeRow[]> => (await db.executeRaw<TakeRow>(`
  SELECT t.id, p.source_id, p.slug, p.id AS page_id, t.row_num, t.claim, t.active, ${iso('t.created_at')} AS at, t.write_origin->'taken_back' AS mark,
         t.kind='fact' AND t.holder='self' AND t.active AND t.resolved_at IS NULL AND NOT ${ownerTouched('t')} AS automatic
    FROM takes t JOIN pages p ON p.id=t.page_id AND p.deleted_at IS NULL WHERE t.id=ANY($1::bigint[]) ORDER BY t.id`, [ids]))
  .map(row => ({ ...row, id: Number(row.id), page_id: Number(row.page_id), row_num: Number(row.row_num) }));

/** What each take's facts say, and the recorded state of each before the consolidate phase closed it. */
async function readMembers(db: BrainEngine, takeIds: number[]): Promise<Map<number, MemberRow[]>> {
  const rows = await db.executeRaw<MemberRow>(`
    SELECT f.id, f.consolidated_into AS take_id, f.fact, f.claim_value AS value, ${iso('COALESCE(f.valid_from,f.created_at)')} AS at, f.valid_from IS NOT NULL AS dated, f.write_origin AS origin,
           f.expired_at IS NOT NULL AS expired, ${iso('f.valid_until')} AS valid_until, ${iso('f.consolidated_at')} AS consolidated_at,
           (SELECT i.preimage FROM derived_generation_items i JOIN derived_generations g ON g.id=i.generation_id
             WHERE i.item_key='fact:'||f.id AND g.kind=$2 AND g.source_id=f.source_id AND i.preimage IS NOT NULL ORDER BY i.generation_id DESC LIMIT 1) AS before
      FROM facts f WHERE f.consolidated_into=ANY($1::bigint[]) AND f.consolidated_at IS NOT NULL ORDER BY f.id`, [takeIds, CONSOLIDATION_KIND]);
  const members = new Map<number, MemberRow[]>();
  for (const row of rows) {
    const take = Number(row.take_id);
    if (!members.has(take)) members.set(take, []);
    members.get(take)!.push({ ...row, id: Number(row.id), take_id: take });
  }
  return members;
}

const ms = (at: string) => new Date(at).getTime();
const closes = (members: readonly MemberRow[]) => consolidationCloses(members, m => ({ text: m.fact, value: m.value, at: ms(m.at), dated: m.dated, origin: m.origin }));

/**
 * What happens to one take when `back` leave it. Retired only when it was made with one of them in its cluster and no active
 * fact that stays states it. A fact that stays and was closed at a taken-back fact's time closes at the next fact that
 * stays, never later than the close it had before; without that recorded before-state it is left (`closeLeft`).
 */
function decideTake(take: TakeRow, members: readonly MemberRow[], back: ReadonlySet<number>, active: (m: MemberRow) => boolean): { mark: Omit<TakeMark, 'id'>; closeLeft: number } | null {
  const gone = members.filter(m => back.has(m.id));
  if (!gone.length) return null;
  const staying = members.filter(m => !back.has(m.id) && active(m)).sort((a, b) => a.id - b.id);
  const retired = take.automatic && gone.some(m => Math.abs(ms(m.consolidated_at) - ms(take.at)) <= 1000) && !staying.some(m => same(m.fact, take.claim));
  let closeLeft = 0;
  const facts = staying.flatMap(m => {
    const by = m.valid_until === null ? undefined : gone.find(g => ms(g.at) === ms(m.valid_until!) && closes([m, g].sort((a, b) => a.id - b.id)).some(c => c.member === m));
    if (by && !m.before) closeLeft++;
    const next = by && closes(staying).find(c => c.member === m)?.next.at;
    const ends = [by && m.before?.valid_until, next].filter((at): at is string => typeof at === 'string').sort((a, b) => ms(a) - ms(b));
    const change = { id: m.id, ...(retired ? { consolidated_at: m.consolidated_at } : {}), ...(by && m.before ? { by: by.id, before: m.valid_until!, ...(ends.length ? { after: ends[0]! } : {}) } : {}) };
    return retired || change.by !== undefined ? [change] : [];
  });
  return { mark: { retired, back: gone.map(m => m.id), facts }, closeLeft };
}

/** The flags of a selection, in one order: the preview, the consent payload and the printed apply command agree on them. */
export function conversationRunArgs(run: ConversationRunSelection): string[] {
  return run.undo !== undefined ? ['--undo', run.undo]
    : [...(run.since ? ['--since', run.since] : []), ...(run.until ? ['--until', run.until] : []), ...(run.model ? ['--model', run.model] : [])];
}

/** The first whole millisecond after now on the database clock: the default `--until`, and a run's own bounds. */
export async function databaseInstant(engine: BrainEngine, opts: { floor?: boolean } = {}): Promise<string> {
  const [row] = await engine.executeRaw<{ at: string }>(`SELECT to_char((date_trunc('milliseconds', clock_timestamp())${opts.floor ? '' : " + interval '1 millisecond'"}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`);
  return row!.at;
}

const previewCommand = (scope: RepairScope, all: number, run: ConversationRunSelection) =>
  ['gbrain', 'repair', COMMAND, ...(scope.source_ids.length === 1 && all > 1 ? ['--source', scope.source_ids[0]!] : []), ...conversationRunArgs(run).map(arg => shellQuote(arg))].join(' ');

/** The approved steps as items: conversation pages first, then entity pages. */
const runItems = (approved: ApprovedStep[], hash: string): RunItem[] => approved.map(({ source_id, step }, i) => ({ cursor: { phase: step.entity ? 1 : 0, id: i }, source_id,
  slug: step.entity?.slug ?? step.pages![0]!.slug, chars: 0, step, hash,
  action: step.entity ? `${step.op === 'take' ? 'take back' : 'restore'} ${step.entity.takes.length} take(s) made from the run's facts`
    : `${step.op === 'take' ? `take back ${step.pages!.reduce((n, p) => n + p.facts.length, 0)} fact(s) of` : 'restore'} ${step.pages!.length} conversation(s)` }));

/** Pages of one source in batches of at most BATCH_PAGES pages and about BATCH_FACTS facts. */
function pageSteps(pages: Array<RunPage & { source_id: string }>, step: Pick<RunStep, 'op' | 'id' | 'window'>, selection: string): ApprovedStep[] {
  const steps: ApprovedStep[] = [];
  let facts = 0;
  for (const { source_id, ...page } of pages) {
    const open = steps.at(-1);
    if (open?.source_id === source_id && open.step.pages!.length < BATCH_PAGES && facts + page.facts.length <= BATCH_FACTS) { open.step.pages!.push(page); facts += page.facts.length; continue; }
    steps.push({ source_id, step: { ...step, pages: [page] }, selection });
    facts = page.facts.length;
  }
  return steps;
}

const entitySteps = (takes: Array<{ id: number; source_id: string; slug: string }>, step: Pick<RunStep, 'op' | 'id' | 'window'>, selection: string): ApprovedStep[] => {
  const pages = new Map<string, ApprovedStep>();
  for (const take of takes) {
    const key = `${take.source_id}\u0000${take.slug}`;
    const entry = pages.get(key) ?? { source_id: take.source_id, step: { ...step, entity: { slug: take.slug, takes: [] } }, selection };
    entry.step.entity!.takes.push(take.id);
    pages.set(key, entry);
  }
  return [...pages.values()];
};

const tally = <T extends string>(values: readonly T[]) => { const counts: Partial<Record<T, number>> = {}; for (const v of values) counts[v] = (counts[v] ?? 0) + 1; return counts; };

export const conversationRunRepair: RepairHandler = {
  kind: COMMAND,
  embeds: false,
  async plan(engine, scope, after, opts): Promise<RepairPlan> {
    const sources = await engine.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation::text AS incarnation FROM sources WHERE id=ANY($1::text[]) ORDER BY id', [scope.source_ids]);
    const [{ n }] = await engine.executeRaw<{ n: number | string }>('SELECT count(*)::int AS n FROM sources WHERE archived IS NOT TRUE');
    const run = opts?.conversationRun ?? {};
    const command = previewCommand(scope, Number(n), run);
    const selection = JSON.stringify([scope.source_ids, conversationRunArgs(run)]);
    const hashOf = (steps: ApprovedStep[], seen: unknown) => previewHash({ kind: 'conversation-run-v1', brain_id: scope.brain_id, sources, selection, seen, steps: steps.map(s => [s.source_id, s.step.pages ?? s.step.entity]) });
    if (opts?.apply) {
      if (!opts.expect) throw new OperationError('invalid_params', `gbrain repair ${COMMAND} --apply changes only what a preview printed.`,
        `Preview first: ${command} — then run the apply command it prints after the user agrees.`, `docs/guides/repair.md#${COMMAND}`);
      const approved = await loadApprovedSet<ApprovedStep>(engine, { command: COMMAND, hash: opts.expect, previewCommand: command, emptyHash: async () => hashOf([], []) });
      if (approved.items.some(item => item.selection !== selection)) throw previewChangedError(opts.expect, command);
      const items = runItems(approved.items, opts.expect).filter(item => afterCursor(item.cursor, after));
      return { items, preview_hash: opts.expect, residuals: { pending_steps: items.length } };
    }
    if (run.undo !== undefined) return planUndo(engine, scope, run.undo, selection, hashOf);
    if (!run.since) throw opError('invalid_params', `gbrain repair ${COMMAND} needs --since: when the run to take back started.`,
      'The extraction prints the exact command when it ends. --since takes an instant (2026-12-30T08:00:00Z) or an age (6h, 2d).');
    const now = await databaseInstant(engine);
    const window: RunWindow = { since: run.since, until: run.until && ms(run.until) < ms(now) ? run.until : now, model: run.model ?? null };
    return planTakeBack(engine, scope, window, selection, hashOf, opts?.remote === false);
  },
  async apply(ctx, entry, opts): Promise<RepairItemOutcome> {
    const item = entry as RunItem;
    const { step } = item;
    const counts = await (step.entity ? entityStep : pagesStep)(ctx.engine, item, opts?.runId ?? item.hash, opts?.embed === true);
    const detail = Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0));
    const did = counts.facts + counts.marks + counts.given_back + counts.takes + counts.reopened + counts.page_lines > 0;
    return did ? { applied: true, outcome: step.op === 'take' ? 'taken_back' : 'restored', detail }
      : { applied: false, outcome: counts.read_again ? 'read_again_since' : 'changed_since_preview', detail };
  },
  async report(ctx, scope, result, opts) {
    if (result.mode !== 'apply') return {};
    const left = result.complete ? await unfinished(ctx.engine, result, opts.expect!) : [];
    if (result.complete && !left.length) await clearApprovedSet(ctx.engine, { command: COMMAND, hash: opts.expect! });
    const undo = opts.conversationRun?.undo;
    const id = undo ?? opts.expect!.slice(0, GROUP_ID_CHARS);
    const [row] = await ctx.engine.executeRaw<Record<string, number>>(`SELECT count(*) FILTER (WHERE source=$3 AND NOT write_origin->'taken_back' ? 'was')::int AS facts,
        count(DISTINCT source_id||':'||source_markdown_slug)::int AS conversations, count(*) FILTER (WHERE source=ANY($4::text[]))::int AS done_marks,
        count(*) FILTER (WHERE write_origin->'taken_back' ? 'was')::int AS given_back,
        (SELECT count(*)::int FROM takes t JOIN pages p ON p.id=t.page_id WHERE p.source_id=ANY($1::text[]) AND t.write_origin->'taken_back'->>'id'=$2 AND t.write_origin->'taken_back'->>'retired'='true') AS takes
      FROM facts WHERE source_id=ANY($1::text[]) AND source=ANY($4::text[] || $3::text) AND write_origin->'taken_back'->>'id'=$2`, [scope.source_ids, id, RUN_SOURCE, MARKS]);
    return { ...(left.length ? { stopped: { reason: 'steps_left', message: `${left.length} page(s) could not be changed and are as they were: ${left.slice(0, EXAMPLES).join(', ')}${left.length > EXAMPLES ? ', …' : ''}. `
      + `The rest is done. Clear what \`failed\` names, then rerun \`${result.apply_command}\`; it does only what is left.` } } : {}),
    details: undo === undefined ? { id, taken_back: row, undo_command: `gbrain repair ${COMMAND} --undo ${id}` } : { id, left_taken_back: row } };
  },
  render(details) {
    const lines: string[] = [];
    const list = (title: string, counts: unknown) => { const entries = Object.entries((counts ?? {}) as Record<string, number>); if (entries.length) lines.push(`  ${title}: ${entries.map(([key, count]) => `${key} ${count}`).join(', ')}`); };
    if (details.since) lines.push(`  Saved from ${details.since} until ${details.until}${details.model ? ` with ${details.model}` : ''}`);
    list('Models', details.models);
    list('Taken back', details.taken_back);
    list('Still taken back (the conversation was read or taken back again since)', details.left_taken_back);
    for (const { title, examples } of (details.examples ?? []) as Array<{ title: string; examples: string[] }>) lines.push(`  ${title}:`, ...examples.map(example => `    ${example}`));
    if (details.undo_command) lines.push(`  To undo this: ${details.undo_command}`);
    return lines;
  },
};

async function planTakeBack(engine: BrainEngine, scope: RepairScope, window: RunWindow, selection: string, hashOf: (steps: ApprovedStep[], seen: unknown) => string, showText: boolean): Promise<RepairPlan> {
  const facts = await runFacts(engine, scope.source_ids, window);
  const goes = facts.filter(f => !f.kept);
  const goesIds = new Set(goes.map(f => f.id));
  const givenBack = await replacedFacts(engine, scope.source_ids, window, null, goesIds);
  const marks = await engine.executeRaw<{ source_id: string; slug: string; n: number }>(`SELECT source_id, source_markdown_slug AS slug, count(*)::int AS n FROM facts f
    WHERE f.source_id=ANY($1::text[]) AND f.source=ANY($2::text[]) AND f.expired_at IS NULL
      AND (${inWindow('f', '$3', '$4', '$5')} OR (f.source_id, f.source_markdown_slug) IN (SELECT * FROM unnest($6::text[], $7::text[]))) GROUP BY 1,2 ORDER BY 1,2`,
  [scope.source_ids, MARKS, window.since, window.until, window.model, goes.map(f => f.source_id), goes.map(f => f.slug)]);
  // A page the run stopped in has only progress: its paid windows would be published by the next run.
  const unfinished = window.model ? [] : await engine.executeRaw<{ source_id: string; slug: string }>(`SELECT DISTINCT p.source_id, p.slug FROM page_segment_derivations d JOIN pages p ON p.id=d.page_id
    WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND d.pipeline='conversation_facts' AND ${readByRun('d', '$2', '$3')}`, [scope.source_ids, window.since, window.until]);
  const pages = new Map<string, RunPage & { source_id: string }>();
  const pageOf = ({ source_id, slug }: { source_id: string; slug: string }) => {
    const key = `${source_id}\u0000${slug}`;
    if (!pages.has(key)) pages.set(key, { source_id, slug, facts: [] });
    return pages.get(key)!;
  };
  for (const row of [...marks, ...unfinished]) pageOf(row);
  for (const row of givenBack) (pageOf(row).older ??= []).push(row.id);
  for (const fact of goes) pageOf(fact).facts.push([fact.id, fact.hash]);
  const takeIds = [...new Set(goes.flatMap(f => f.take_id ?? []))];
  const takes = await readTakes(engine, takeIds);
  const members = await readMembers(engine, takeIds);
  const backAgain = new Set(givenBack.map(f => f.id));
  const decided = takes.flatMap(take => { const decision = decideTake(take, members.get(take.id) ?? [], goesIds, m => !m.expired || backAgain.has(m.id)); return decision ? [{ take, ...decision }] : []; });
  const seen = [facts.map(f => [f.id, f.hash, f.kept]), givenBack.map(f => f.id), decided.map(d => [d.take.id, d.mark])];
  const sorted = [...pages.values()].sort((a, b) => a.source_id.localeCompare(b.source_id) || a.slug.localeCompare(b.slug));
  const changing = decided.filter(d => d.mark.retired || d.mark.facts!.length);
  const build = (id: string) => [...pageSteps(sorted, { op: 'take', id, window }, selection), ...entitySteps(changing.map(d => d.take), { op: 'take', id, window }, selection)];
  const hash = hashOf(build(''), sorted.length ? seen : []);
  const steps = build(hash.slice(0, GROUP_ID_CHARS));
  if (steps.length) await saveApprovedSet(engine, { command: COMMAND, hash }, steps);
  const kept = facts.filter(f => f.kept);
  const example = (rows: ReadonlyArray<{ source_id: string; slug: string; id: number; fact: string }>, why?: (row: never) => string) => rows.slice(0, EXAMPLES).map(row =>
    `${row.source_id}:${row.slug}#${row.id}${showText ? ` ${row.fact.replace(/\s+/g, ' ').slice(0, EXAMPLE_CHARS)}` : ''}${why ? ` (${why(row as never)})` : ''}`);
  const examples = [{ title: 'Facts to take back', examples: example(goes) }, { title: 'Facts that stay', examples: example(kept, (row: FactRow) => KEPT_DETAILS[row.kept!]) },
    { title: 'Older facts the run had replaced, to give back', examples: example(givenBack) },
    { title: 'Takes to strike through', examples: example(changing.filter(d => d.mark.retired).map(d => ({ ...d.take, fact: d.take.claim }))) }].filter(e => e.examples.length);
  const unnamed = facts.filter(f => f.model === null).length;
  const closeLeft = decided.reduce((n, d) => n + d.closeLeft, 0);
  const others = window.model ? Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM facts f WHERE f.source_id=ANY($1::text[]) AND f.source=$2 AND f.expired_at IS NULL
    AND ${inWindow('f', '$3', '$4', 'NULL')} AND f.write_origin->>'model' IS NULL`, [scope.source_ids, RUN_SOURCE, window.since, window.until]))[0]!.n) : 0;
  return { items: runItems(steps, hash), preview_hash: hash,
    residuals: { facts: goes.length, conversations: sorted.length, done_marks: marks.reduce((n, m) => n + m.n, 0), kept: kept.length,
      ...Object.fromEntries(Object.entries(tally(kept.map(f => f.kept!))).map(([reason, count]) => [`kept_${reason}`, count!])),
      given_back: givenBack.length, takes_struck: decided.filter(d => d.mark.retired).length, facts_reopened: decided.reduce((n, d) => n + d.mark.facts!.filter(f => f.by !== undefined).length, 0),
      ...(closeLeft ? { closed_facts_left: closeLeft } : {}) },
    warnings: ['This command makes no model calls. The conversations it takes back are read again, and paid for again, by the next extraction.',
      'A take made only from these facts is struck through in its page, not cut out; your own text is not changed.',
      ...(others ? [`${others} fact(s) of this time name no model (saved before gbrain recorded it), so --model leaves them.`] : []),
      ...(closeLeft ? [`${closeLeft} older fact(s) that a taken-back fact had ended have no recorded earlier state, so they stay ended.`] : [])],
    details: { since: window.since, until: window.until, ...(window.model ? { model: window.model } : {}), models: { ...tally(facts.flatMap(f => f.model ?? [])), ...(unnamed ? { 'not recorded': unnamed } : {}) }, examples } };
}

async function planUndo(engine: BrainEngine, scope: RepairScope, id: string, selection: string, hashOf: (steps: ApprovedStep[], seen: unknown) => string): Promise<RepairPlan> {
  const rows = await engine.executeRaw<{ source_id: string; slug: string; ids: Array<number | string>; facts: number; marks: number; given_back: number; again: boolean; later: boolean }>(`
    SELECT g.*, EXISTS (${readAgainSql('g.source_id', 'g.slug', 'g.at')}) AS again, EXISTS (${laterGroupSql('g.source_id', 'g.slug', '$2')}) AS later FROM (
      SELECT source_id, source_markdown_slug AS slug, array_agg(id ORDER BY id) AS ids, count(*) FILTER (WHERE source=$3 AND NOT write_origin->'taken_back' ? 'was')::int AS facts, count(*) FILTER (WHERE source<>$3)::int AS marks,
             count(*) FILTER (WHERE write_origin->'taken_back' ? 'was')::int AS given_back, min(expired_at) AS at
        FROM facts WHERE source_id=ANY($1::text[]) AND source LIKE '${RUN_SOURCE}%' AND write_origin->'taken_back'->>'id'=$2 GROUP BY 1,2) g ORDER BY 1,2`, [scope.source_ids, id, RUN_SOURCE]);
  const takes = (await engine.executeRaw<{ id: number | string; source_id: string; slug: string }>(`SELECT t.id, p.source_id, p.slug FROM takes t JOIN pages p ON p.id=t.page_id AND p.deleted_at IS NULL
    WHERE p.source_id=ANY($1::text[]) AND t.write_origin->'taken_back'->>'id'=$2 AND NOT COALESCE(t.write_origin->'taken_back' ? 'undone', false) ORDER BY p.source_id, p.slug, t.id`, [scope.source_ids, id]))
    .map(row => ({ ...row, id: Number(row.id) }));
  if (!rows.length && !takes.length) {
    const known = await engine.executeRaw<{ id: string; at: string; facts: number }>(`SELECT write_origin->'taken_back'->>'id' AS id, min(${iso('expired_at')}) AS at, count(*)::int AS facts FROM facts
      WHERE source_id=ANY($1::text[]) AND source LIKE '${RUN_SOURCE}%' AND write_origin ? 'taken_back' AND expired_at IS NOT NULL GROUP BY 1 ORDER BY 2 DESC NULLS LAST LIMIT 10`, [scope.source_ids]);
    throw opError('invalid_params', `Nothing is left to undo under "${id}".`, known.length ? `Known: ${known.map(k => `${k.id} (${k.facts} facts, ${k.at})`).join('; ')}.` : 'No taken-back run is recorded here.');
  }
  const waiting = rows.filter(row => !row.again && !row.later);
  const later = rows.filter(row => row.later).length;
  const steps = [...pageSteps(waiting.map(({ source_id, slug, ids }) => ({ source_id, slug, facts: [], rows: ids.map(Number) })), { op: 'undo', id, window: null }, selection), ...entitySteps(takes, { op: 'undo', id, window: null }, selection)];
  const hash = hashOf(steps, [rows, takes]);
  if (steps.length) await saveApprovedSet(engine, { command: COMMAND, hash }, steps);
  const sum = (key: 'facts' | 'marks' | 'given_back') => waiting.reduce((total, row) => total + row[key], 0);
  return { items: runItems(steps, hash), preview_hash: hash,
    residuals: { facts: sum('facts'), conversations: waiting.length, done_marks: sum('marks'), older_facts_replaced_again: sum('given_back'), takes: takes.length, conversations_read_again: rows.length - waiting.length - later, ...(later ? { conversations_taken_back_again: later } : {}) },
    warnings: ['A conversation that was read again since keeps its new facts. A fact forgotten since stays forgotten.',
      ...(later ? [`${later} conversation(s) were taken back again by a later run of this command. Undo that one first, then this one.`] : [])], details: { id } };
}

/** SQL: the page has extractor rows saved after `at`, so a later extraction already read it again. */
const readAgainSql = (source: string, slug: string, at: string) => `SELECT 1 FROM facts n WHERE n.source_id=${source} AND ${onPage('n', slug)} AND n.source LIKE '${RUN_SOURCE}%'
  AND n.expired_at IS NULL AND n.created_at > ${at}`;

/** SQL: a later take-back of the page took back facts that group `id` had given back, so that one is undone first. */
const laterGroupSql = (source: string, slug: string, id: string) => `SELECT 1 FROM facts n WHERE n.source_id=${source} AND ${onPage('n', slug)} AND n.source LIKE '${RUN_SOURCE}%'
  AND jsonb_path_exists(n.write_origin->'taken_back'->'prev', '$.**.id ? (@ == $id)', jsonb_build_object('id',${id}::text))`;

const stepSlugs = (step: RunStep) => step.entity ? [step.entity.slug] : step.pages!.map(page => page.slug);
const moved = (what: string) => opError('revision_conflict', `${what} changed while its step was prepared; nothing was written.`, 'The run reads the page again; rerun the same apply command if it still says so.');

/**
 * One receipted maintenance request for a step: on the entity page at `revision` when its text changes, database-only
 * otherwise. The id holds the run, so a resumed run replays its own request and a later run of the same set never does.
 */
async function submitStep(engine: BrainEngine, item: RunItem, step: RunStep, runId: string, revision: string | null): Promise<StepCounts> {
  const authority = (await maintenancePreflight(engine, item.source_id))!;
  const intent = { kind: CONVERSATION_RUN_INTENT, expected_revision: revision, step };
  for (let attempt = 0; ; attempt++) {
    const h = digest(['conversation-run-v1', runId, item.source_id, step, revision, attempt]);
    const requestId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
    const prior = await getWriteRequest(engine, authority.writer.principal, requestId);
    if (prior && isTerminal(prior) && prior.state !== 'committed') continue;
    const receipt = revision === null ? await submitDatabaseMaintenanceIntent(engine, authority, RUN_ANCHOR_SLUG, intent, requestId)
      : await submitMaintenanceIntent(engine, authority, step.entity!.slug, intent, requestId);
    return { ...noCounts(), ...receipt.counts as StepCounts };
  }
}

/** Conversation pages: a receipted request on a managed brain, one transaction under the page locks otherwise. */
async function pagesStep(engine: BrainEngine, item: RunItem, runId: string): Promise<StepCounts> {
  if (await managedPersistenceEnabled(engine)) return submitStep(engine, item, item.step, runId, null);
  return maintenanceTransaction(engine, async tx => {
    await tx.lockPageKeys(stepSlugs(item.step).map(slug => ({ sourceId: item.source_id, slug })));
    return applyPages(tx, item.source_id, item.step);
  });
}

/** One entity page: its takes, facts and own lines change together or not at all. A page saved meanwhile is read again, up to three times. */
async function entityStep(engine: BrainEngine, item: RunItem, runId: string, embed: boolean, tries = 3): Promise<StepCounts> {
  const [page] = await readTakes(engine, item.step.entity!.takes);
  const step: RunStep = page ? { ...item.step, entity: { ...item.step.entity!, slug: page.slug } } : item.step;
  if (!await managedPersistenceEnabled(engine)) return writeEntityHere(engine, item.source_id, step, embed);
  try {
    const plan = await planEntity(engine, item.source_id, step);
    return await submitStep(engine, item, step, runId, plan.content === null ? null : plan.revision);
  } catch (error) {
    if (tries > 1 && error instanceof OperationError && error.code === 'revision_conflict') return entityStep(engine, item, runId, embed, tries - 1);
    throw error;
  }
}

/** An unmanaged brain: the rows, the page and its file in the source's checkout, in one transaction under the page lock. */
async function writeEntityHere(engine: BrainEngine, sourceId: string, step: RunStep, embed: boolean): Promise<StepCounts> {
  const { slug } = step.entity!;
  const { ownerRepairFile, restoreOwnerRepairFile } = await import('../trust/page-handlers.ts');
  const { importFromContent } = await import('../import-file.ts');
  const { writePageThrough } = await import('../write-through.ts');
  const refused = (why: string) => opError('source_changed', `${sourceId}:${slug} was not changed: ${why}.`, `Run gbrain sync --source ${sourceId}, then rerun the same apply command.`);
  const file = await ownerRepairFile(engine, sourceId, slug);
  const target = file.ok ? file.target : null;
  let written: Awaited<ReturnType<typeof writePageThrough>> | null = null, revision = '';
  try {
    return await maintenanceTransaction(engine, async tx => {
      await tx.lockPageKeys([{ sourceId, slug }]);
      const counts = noCounts();
      const plan = await planEntity(tx, sourceId, step, true);
      revision = plan.revision ?? '';
      await withTrustKeep(tx, ['pages', 'facts', 'takes'], async () => {
        await writeEntityRows(tx, step, plan, counts);
        if (plan.content === null) return;
        // A checkout gbrain only reads (a mirror, a clone it pulls) never held the page's takes: those are the database's alone.
        if (!file.ok && !['mirror_read_only', 'url_clone'].includes(file.reason)) throw refused(file.reason === 'file_database_drift' ? 'its file holds an edit the database lacks' : `its file can't be written (${file.reason})`);
        const result = await importFromContent(tx, slug, plan.content, { sourceId, noEmbed: !embed, preserveGateMarkers: true });
        if (result.status === 'error') throw opError('invalid_params', `${sourceId}:${slug} was not changed: ${result.error ?? 'the import refused it'}.`, 'Fix the page, then rerun the same apply command.');
        if (!target) return;
        written = await writePageThrough(tx, slug, { sourceId, expectedFileBytes: target.expectedFileBytes });
        if (!written.written) throw refused(`its file can't be written (${written.skipped ?? written.error})`);
      });
      return counts;
    });
  } catch (error) {
    const done = written as Awaited<ReturnType<typeof writePageThrough>> | null;
    if (done?.path && target) await restoreOwnerRepairFile(engine, { slug, sourceId, expectedRevision: revision }, target, done);
    throw error;
  }
}

/** Preparer for `managed_maintenance_conversation_run`: a database-only publication holding every key of its pages, or the entity page with its rows. */
export async function prepareConversationRunStep(engine: BrainEngine, row: WriteRequest, config: GBrainConfig, clock?: ClaimPhaseClock): Promise<PreparedMutation> {
  const step = row.intent?.step as RunStep | undefined;
  const slugs = step && (step.entity || Array.isArray(step.pages)) ? stepSlugs(step) : [];
  const revision = row.intent?.expected_revision;
  if (!step || (step.op !== 'take' && step.op !== 'undo') || typeof step.id !== 'string' || !slugs.length || slugs.some(slug => typeof slug !== 'string') || (step.op === 'take' && !step.window)
    || (row.slug === RUN_ANCHOR_SLUG ? revision !== null : !step.entity || row.slug !== step.entity.slug || typeof revision !== 'string')) {
    throw opError('invalid_params', `The ${COMMAND} intent does not name its pages.`,
      `Request ${row.request_id} in source ${row.source_id} does not name what it takes back, so nothing changed. Preview the repair again and apply the new preview after the user approves.`,
      { fix: readFix('Lists the repair kinds; changes nothing.', { argv: ['gbrain', 'repair', '--source', row.source_id, '--json'] }) });
  }
  const authorize = async (db: BrainEngine) => { for (const slug of new Set([row.slug, ...slugs])) await authorizeWrite(db, row.authority, 'submit_job', slug); };
  await authorize(engine);
  if (!step.entity) {
    return { observedRevision: null, noop: true, additionalPageKeys: slugs.map(slug => ({ sourceId: row.source_id, slug })), validate: authorize,
      apply: async tx => ({ status: 'completed', counts: await applyPages(tx, row.source_id, step) }) };
  }
  const plan = await planEntity(engine, row.source_id, step);
  if (plan.content !== null ? plan.revision !== revision : revision !== null) throw moved(`Page ${slugs[0]}`);
  const written = plan.content === null ? null : await preparePageMutation(engine, { ...row, intent: { kind: 'managed_maintenance_page', content: plan.content, expected_revision: revision } }, config, undefined, undefined, { clock });
  const page: PreparedMutation = written ? { ...written }
    : { observedRevision: null, noop: true, additionalPageKeys: [{ sourceId: row.source_id, slug: slugs[0]! }], apply: async () => ({ status: 'completed' }) };
  const seen = (p: EntityPlan) => digest([p.content, p.taken.map(t => [t.take.id, t.mark]), p.restored.map(t => [t.take.id, t.active, t.twin])]);
  const current = async (tx: BrainEngine) => {
    const now = await planEntity(tx, row.source_id, step, true);
    if (seen(now) !== seen(plan)) throw moved(`What ${slugs[0]} says of these facts`);
    return now;
  };
  return { ...page, validate: async tx => { await authorize(tx); await page.validate?.(tx); await current(tx); },
    apply: (tx, preimage) => withTrustKeep(tx, ['pages', 'facts', 'takes'], async () => {
      const counts = noCounts();
      await writeEntityRows(tx, step, await current(tx), counts);
      return { ...await page.apply(tx, preimage), counts };
    }) };
}

/** The caller holds every page key of the step. Tiers stay as stored: taking a row back and restoring it writes no content. */
async function applyPages(tx: BrainEngine, sourceId: string, step: RunStep): Promise<StepCounts> {
  const counts = noCounts();
  await withTrustKeep(tx, ['facts', 'takes'], async () => {
    for (const page of step.pages!) await (step.op === 'take' ? takeBackPage(tx, sourceId, step.id, step.window!, page, counts) : restorePage(tx, sourceId, step.id, page, counts));
  });
  return counts;
}

/** The pages a finished pass left as they were: what failed or moved in this one, and every entity page of the approved set that still has something to change. */
async function unfinished(engine: BrainEngine, result: RepairResult, hash: string): Promise<string[]> {
  const left = new Set(result.failed.map(failed => failed.item));
  const { items } = await loadApprovedSet<ApprovedStep>(engine, { command: COMMAND, hash, previewCommand: '', emptyHash: async () => hash });
  for (const { source_id, step } of items) {
    if (!step.entity) continue;
    const plan = await planEntity(engine, source_id, step).catch(error => {
      if (error instanceof OperationError && REPAIR_ITEM_FAILURE_CODES.has(error.code)) return null;
      throw error;
    });
    if (!plan || plan.taken.length || plan.restored.length) left.add(`${source_id}:${step.entity.slug}`);
  }
  const named = (result.outcomes?.read_again_since ?? 0) + (result.outcomes?.changed_since_preview ?? 0);
  return !left.size && result.skipped > named ? [`${result.skipped - named} batch(es) of conversations`] : [...left];
}

async function takeBackPage(tx: BrainEngine, sourceId: string, id: string, window: RunWindow, page: RunPage, counts: StepCounts): Promise<void> {
  const approved = new Map(page.facts);
  const rows = await tx.executeRaw<{ done: boolean }>(`SELECT COALESCE(f.write_origin->'taken_back'->>'id'=$3, false) AS done FROM facts f WHERE f.source_id=$1 AND ${onPage('f', '$2')} ORDER BY f.id FOR UPDATE`, [sourceId, page.slug, id]);
  // An earlier pass of this apply already did the whole page; what was read since stays.
  if (rows.some(row => row.done)) return;
  const live = await runFacts(tx, [sourceId], window, page.slug);
  const goes = live.filter(f => !f.kept && approved.get(f.id) === f.hash).map(f => f.id);
  const expired = goes.length ? await tx.executeRaw(`UPDATE facts SET expired_at=now(), write_origin=${marked('$2', `'slot',${SLOT}`)}, ${NO_SLOT} WHERE id=ANY($1::bigint[]) RETURNING id`, [goes, id]) : [];
  // The mark of a later run or another model would hide the text of a taken-back fact from every next run.
  const marks = await tx.executeRaw(`UPDATE facts f SET expired_at=now(), write_origin=${marked('$6', "'mark',true")}
    WHERE f.source_id=$1 AND ${onPage('f', '$2')} AND f.source=ANY($7::text[]) AND f.expired_at IS NULL AND ($8::boolean OR ${inWindow('f', '$3', '$4', '$5')}) RETURNING f.id`,
  [sourceId, page.slug, window.since, window.until, window.model, id, MARKS, goes.length > 0]);
  const older = await replacedFacts(tx, [sourceId], window, page, new Set());
  for (const row of older) {
    await tx.executeRaw(`UPDATE facts SET write_origin=${marked('$2', `'was',${iso('expired_at')}`)}, expired_at=NULL WHERE id=$1`, [row.id, id]);
    await restoreSlot(tx, row.id, 'replaced');
  }
  counts.facts += expired.length;
  counts.changed += page.facts.length - goes.length;
  counts.marks += marks.length;
  counts.given_back += older.length;
  const [current] = await tx.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [sourceId, page.slug]);
  if (!current) return;
  await readWindowsAgain(tx, Number(current.id), sourceId, page.slug, window, goes);
  await bumpConversationPublicationSeq(tx, sourceId, page.slug);
}

/**
 * Makes the page's saved reading forget what the run read, window by window, and keeps every other window as paid for:
 * a window goes when one of its facts was just taken back, and from a record only the run wrote, unless a fact that stays
 * was found in it (an earlier run's window moves into the record of the section that grew). A replacement still being
 * read holds its facts beside its progress (ids below 0), so there the run's own ids say what it read.
 */
async function readWindowsAgain(tx: BrainEngine, pageId: number, sourceId: string, slug: string, window: RunWindow, goes: number[]): Promise<void> {
  const own = new Set(window.model ? [] : (await tx.executeRaw<{ id: number | string }>(`SELECT d.occurrence_id AS id FROM page_segment_derivations d
    WHERE d.page_id=$1 AND d.pipeline='conversation_facts' AND ${readByRun('d', '$2', '$3')}`, [pageId, window.since, window.until])).map(row => Number(row.id)));
  const found = await tx.executeRaw<{ at: string; gone: boolean }>(`SELECT DISTINCT (f.source_window->>'occurrence_id')||':'||(f.source_window->>'window_text_sha') AS at, f.id=ANY($3::bigint[]) AS gone
    FROM facts f WHERE f.source_id=$1 AND ${onPage('f', '$2')} AND f.source=$4 AND f.source_window IS NOT NULL AND (f.expired_at IS NULL OR f.id=ANY($3::bigint[]))`, [sourceId, slug, goes, RUN_SOURCE]);
  const gone = new Set(found.filter(row => row.gone).map(row => row.at)), stays = new Set(found.filter(row => !row.gone).map(row => row.at));
  if (!own.size && !gone.size) return;
  const rows = await tx.readSegmentDerivations(pageId, { kind: 'conversation_facts' });
  const retired = new Set<number>(), trimmed: SegmentDerivationInput[] = [];
  for (const row of rows) {
    const id = row.occurrenceId, mine = own.has(id), list = id === WHOLE_PAGE_OCCURRENCE_ID ? 'completed' : 'windows';
    if (id < WHOLE_PAGE_OCCURRENCE_ID) { if (mine) retired.add(id); continue; }
    const output = (row.output ?? {}) as { staged?: boolean } & Partial<Record<typeof list, Array<{ ordinal: number; sha: string }>>>;
    const read = output[list] ?? [];
    const left = read.filter(w => output.staged ? !mine && !own.has(stagedOccurrenceIdForOrdinal(w.ordinal)) : !gone.has(`${id}:${w.sha}`) && (!mine || stays.has(`${id}:${w.sha}`)));
    if (left.length < read.length && left.length) trimmed.push({ ...row, state: 'partial', output: { ...output, [list]: left } });
    else if (left.length < read.length || (mine && !read.length)) retired.add(id);
  }
  if (retired.size) await tx.retireSegmentDerivations(pageId, rows.map(row => row.occurrenceId).filter(id => !retired.has(id)), { kind: 'conversation_facts' });
  if (trimmed.length) await tx.upsertSegmentDerivations(trimmed);
}

/** Puts a fact's slot back from its marker, unless another row of the page took the slot's key meanwhile. */
async function restoreSlot(tx: BrainEngine, factId: number, field: 'replaced' | 'slot'): Promise<void> {
  const slot = field === 'replaced' ? "f.write_origin->'replaced'" : "f.write_origin->'taken_back'->'slot'";
  await tx.executeRaw(`UPDATE facts f SET dimension=${slot}->>'dimension', value=${slot}->>'value', value_hash=${slot}->>'value_hash', dim_status=${slot}->>'dim_status'
    WHERE f.id=$1 AND ${slot} ? 'dimension' AND f.dimension IS NULL AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.id<>f.id AND o.source_id=f.source_id AND o.entity_slug=f.entity_slug
      AND o.source_markdown_slug=f.source_markdown_slug AND o.dimension=${slot}->>'dimension' AND o.value_hash=${slot}->>'value_hash' AND o.valid_from=f.valid_from)`, [factId]);
}

async function restorePage(tx: BrainEngine, sourceId: string, id: string, page: RunPage, counts: StepCounts): Promise<void> {
  const { slug } = page;
  const rows = await tx.executeRaw<Record<KeptReason, boolean> & { id: number | string; source: string; expired: boolean; given_back: boolean; stays_gone: boolean }>(`SELECT f.id, f.source, f.expired_at IS NOT NULL AS expired,
      f.write_origin->'taken_back' ? 'was' AS given_back, f.superseded_by IS NOT NULL OR ${withdrawn('f', 'fp')} AS stays_gone, ${KEPT_COLUMNS}
    FROM facts f ${KEPT_TAKE} ${factFingerprintsLateralSql('f', 'fp')} WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.id=ANY($4::bigint[]) AND f.write_origin->'taken_back'->>'id'=$3
    ORDER BY f.id FOR UPDATE OF f`, [sourceId, slug, id, page.rows ?? []]);
  if (!rows.length) return;
  const [again] = await tx.executeRaw(`SELECT 1 FROM (SELECT min(f.expired_at) AS at FROM facts f WHERE f.id=ANY($4::bigint[]) AND f.write_origin->'taken_back'->>'id'=$3) g
    WHERE EXISTS (${readAgainSql('$1', '$2', 'g.at')}) OR EXISTS (${laterGroupSql('$1', '$2', '$3')})`, [sourceId, slug, id, page.rows ?? []]);
  if (again) { counts.read_again++; return; }
  // A given-back fact the owner has confirmed, corrected or built on since is his: it stays, and only leaves the group.
  const leaves = (row: typeof rows[number]) => row.given_back ? !row.expired && keptBecause(row) !== null : row.stays_gone;
  for (const row of rows.filter(r => r.given_back && !leaves(r))) {
    await tx.executeRaw(`UPDATE facts SET expired_at=COALESCE(expired_at,(write_origin->'taken_back'->>'was')::timestamptz), write_origin=${unmarked}, ${NO_SLOT} WHERE id=$1`, [row.id]);
    counts.given_back++;
  }
  for (const row of rows.filter(r => !r.given_back && !r.stays_gone && r.expired)) {
    await tx.executeRaw('UPDATE facts SET expired_at=NULL WHERE id=$1', [row.id]);
    await restoreSlot(tx, Number(row.id), 'slot');
    await tx.executeRaw(`UPDATE facts SET write_origin=${unmarked} WHERE id=$1`, [row.id]);
    if (row.source === RUN_SOURCE) counts.facts++; else counts.marks++;
  }
  // A forgotten or corrected fact stays gone; it only leaves the group, so an earlier take-back can still be undone.
  for (const row of rows.filter(leaves)) await tx.executeRaw(`UPDATE facts SET write_origin=${unmarked} WHERE id=$1`, [row.id]);
  await bumpConversationPublicationSeq(tx, sourceId, slug);
}

const seconds = (at: string | null | undefined) => at ? Math.floor(ms(at) / 1000) : null;

/** The rows of a page's facts table that hold these facts, by row number; none when the table can't be rewritten safely. */
async function tableRows(db: BrainEngine, slug: string, body: string, ids: number[]): Promise<{ cells: ReturnType<typeof parseFactsFence>['facts']; factOf: Map<number, number> }> {
  const facts = ids.length ? await db.executeRaw<{ id: number | string; row_num: number; fact: string }>(
    'SELECT id, row_num, fact FROM facts WHERE id=ANY($1::bigint[]) AND source_markdown_slug=$2 AND row_num IS NOT NULL AND expired_at IS NULL', [ids, slug]) : [];
  const fence = parseFactsFence(body), factOf = new Map<number, number>();
  if (facts.length && !fenceRewriteWarnings(fence).length) for (const cell of fence.facts) {
    const fact = cell.active && facts.find(f => Number(f.row_num) === cell.rowNum && same(f.fact, cell.claim));
    if (fact) factOf.set(cell.rowNum, Number(fact.id));
  }
  return { cells: fence.facts, factOf };
}

/** What an undo can put back of one take now: the taken-back facts that are active again, and an active take that says the same. */
async function restorable(db: BrainEngine, take: TakeRow): Promise<{ active: number[]; twin: number | null }> {
  const active = (await db.executeRaw<{ id: number | string }>('SELECT id FROM facts WHERE id=ANY($1::bigint[]) AND expired_at IS NULL ORDER BY id', [take.mark?.back ?? []])).map(row => Number(row.id));
  const [twin] = await db.executeRaw<{ id: number | string }>("SELECT id FROM takes WHERE page_id=$1 AND claim=$2 AND kind='fact' AND holder='self' AND active AND id<>$3 ORDER BY id LIMIT 1", [take.page_id, take.claim, take.id]);
  return { active, twin: twin ? Number(twin.id) : null };
}

/** What one entity step changes now: the takes to take back or restore, and the page's new text (null when no line of it changes). */
interface EntityPlan {
  taken: Array<{ take: TakeRow; mark: Omit<TakeMark, 'id'> }>;
  restored: Array<{ take: TakeRow; active: number[]; twin: number | null }>;
  left: number; close_left: number;
  revision: string | null; content: string | null; lines: number;
}

/**
 * Read-only; the caller that writes from it holds the page key and passes `lock`. The page's own lines: a retired take's row
 * struck (or, on an undo, active again), and the `valid_until` cell of a fact in this page's facts table. Rows are matched by
 * number and words, so a line the owner changed is left alone.
 */
async function planEntity(db: BrainEngine, sourceId: string, step: RunStep, lock = false): Promise<EntityPlan> {
  const { op, id, entity } = step;
  const plan: EntityPlan = { taken: [], restored: [], left: 0, close_left: 0, revision: null, content: null, lines: 0 };
  if (lock) await db.executeRaw('SELECT id FROM takes WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [entity!.takes]);
  const takes = await readTakes(db, entity!.takes);
  const active = new Map<number, boolean>();
  const ends = new Map<number, { from: string | null; to: string | null; found: () => void }>();
  const members = op === 'take' ? await readMembers(db, entity!.takes) : new Map<number, MemberRow[]>();
  for (const take of takes) {
    if (op === 'take') {
      if (take.mark?.id === id) continue;
      const rows = members.get(take.id) ?? [];
      const back = new Set(rows.filter(m => (m.origin as { taken_back?: { id?: string } } | null)?.taken_back?.id === id && m.expired).map(m => m.id));
      const decision = decideTake(take, rows, back, m => !m.expired);
      plan.close_left += decision?.closeLeft ?? 0;
      if (!decision || (!decision.mark.retired && !decision.mark.facts!.length)) { plan.left++; continue; }
      const { mark } = decision;
      plan.taken.push({ take, mark });
      if (mark.retired) active.set(take.id, false);
      for (const fact of mark.facts!) if (fact.by !== undefined) ends.set(fact.id, { from: fact.before!, to: fact.after ?? null, found: () => { fact.shown = true; } });
      continue;
    }
    const { mark } = take;
    if (mark?.id !== id || mark.undone) continue;
    const now = await restorable(db, take);
    if (!now.active.length) { plan.left++; continue; }
    plan.restored.push({ take, ...now });
    if (mark.retired && now.twin === null) active.set(take.id, true);
    for (const fact of mark.facts ?? []) if (fact.shown && now.active.includes(fact.by!)) ends.set(fact.id, { from: fact.after ?? null, to: fact.before!, found: () => {} });
  }
  if (!active.size && !ends.size) return plan;
  const snapshot = await wholeBodySnapshot(db, await db.readPageSnapshot(entity!.slug, { sourceId }), `repair ${COMMAND}`);
  if (!snapshot) return plan;
  plan.revision = snapshot.revision;
  let body = snapshot.page.compiled_truth ?? '';
  if (ends.size) {
    const { cells, factOf } = await tableRows(db, entity!.slug, body, [...ends.keys()]);
    const rows = cells.map(cell => {
      const end = ends.get(factOf.get(cell.rowNum) ?? 0);
      if (!end || seconds(cell.validUntil) !== seconds(end.from)) return cell;
      end.found();
      if (end.from === end.to) return cell;
      plan.lines++;
      return { ...cell, validUntil: end.to === null ? undefined : fenceCloseInstant(end.to) };
    });
    if (plan.lines) body = replaceOrInsertFactsFence(body, renderFactsTable(rows));
  }
  let content = serializePageToMarkdown({ ...snapshot.page, compiled_truth: body }, snapshot.tags);
  const fence = parseTakesFence(content);
  if (!fenceRewriteWarnings(fence).length) {
    const rows = fence.takes.map(row => {
      const take = takes.find(t => t.row_num === row.rowNum && same(t.claim, row.claim));
      const wanted = take && active.get(take.id);
      if (wanted === undefined || row.active === wanted) return row;
      plan.lines++;
      return { ...row, active: wanted };
    });
    if (rows.some((row, i) => row !== fence.takes[i])) content = takesPreparation.replaceFence(content, rows);
  }
  if (plan.lines) plan.content = content;
  return plan;
}

/** The rows of a plan: the takes with their marker and the facts that were in them. */
async function writeEntityRows(tx: BrainEngine, { id }: RunStep, plan: EntityPlan, counts: StepCounts): Promise<void> {
  counts.takes_left += plan.left;
  counts.close_left += plan.close_left;
  counts.page_lines += plan.lines;
  for (const { take, mark } of plan.taken) {
    await tx.executeRaw(`UPDATE takes SET write_origin=${marked('$2', "'mark',true")} || '{}'::jsonb, active=active AND NOT $3::boolean, updated_at=now() WHERE id=$1`, [take.id, id, mark.retired]);
    await tx.executeRaw(`UPDATE takes SET write_origin=jsonb_set(write_origin,'{taken_back}',(write_origin->'taken_back') || $2::text::jsonb) WHERE id=$1`, [take.id, JSON.stringify(mark)]);
    for (const fact of mark.facts!) {
      await tx.executeRaw(`UPDATE facts SET consolidated_at=CASE WHEN $2::boolean THEN NULL ELSE consolidated_at END, consolidated_into=CASE WHEN $2::boolean THEN NULL ELSE consolidated_into END,
        valid_until=CASE WHEN $3::boolean THEN $4::text::timestamptz ELSE valid_until END WHERE id=$1`, [fact.id, mark.retired, fact.by !== undefined, fact.after ?? null]);
      if (fact.by !== undefined) counts.reopened++;
    }
    if (mark.retired) counts.takes++;
  }
  for (const { take, active, twin } of plan.restored) {
    const mark = take.mark!;
    for (const fact of mark.facts ?? []) {
      if (fact.by !== undefined && active.includes(fact.by)) {
        counts.reopened += (await tx.executeRaw('UPDATE facts SET valid_until=$2::text::timestamptz WHERE id=$1 AND valid_until IS NOT DISTINCT FROM $3::text::timestamptz RETURNING id', [fact.id, fact.before, fact.after ?? null])).length;
      }
      if (mark.retired && twin === null) await tx.executeRaw('UPDATE facts SET consolidated_at=$2::text::timestamptz, consolidated_into=$3 WHERE id=$1 AND consolidated_into IS NULL AND expired_at IS NULL', [fact.id, fact.consolidated_at, take.id]);
    }
    if (mark.retired && twin !== null) {
      await tx.executeRaw('UPDATE facts SET consolidated_into=$2 WHERE id=ANY($1::bigint[])', [active, twin]);
      await tx.executeRaw(`UPDATE takes SET write_origin=jsonb_set(write_origin,'{taken_back,undone}','true'::jsonb) WHERE id=$1`, [take.id]);
      counts.takes_left++;
      continue;
    }
    await tx.executeRaw(`UPDATE takes SET write_origin=${unmarked}, active=active OR $2::boolean, updated_at=now() WHERE id=$1`, [take.id, mark.retired === true]);
    if (mark.retired) counts.takes++;
  }
}
