/**
 * `gbrain repair conversation-run --since <time>`: take back, as a group, what a run of
 * `gbrain extract-conversation-facts` saved, and `--undo <id>` to put it back. No model calls.
 *
 * Taken back: the active facts and page outcomes ("done" marks) the extractor saved in [since, until), optionally of one
 * source or one model (`write_origin.model`, recorded since this kind exists). A fact is expired, never deleted, and
 * carries `write_origin.taken_back` (the group's id and its slot), which is all an undo needs; it is no withdrawal, so a
 * later extraction may save the same claim again. With the marks goes what the run read in the page's saved progress and window
 * records (readWindowsAgain), so that text is read again and what other runs paid for is not; an undo puts the records back.
 *
 * Kept, and counted by reason (KEPT_DETAILS): what the owner confirmed, edited, corrected or built on.
 *
 * Given back: the page's facts that the run's publication replaced (expired at the instant it saved its own rows, or marked
 * `write_origin.replaced` in the window), with their slots, and `world` where the run made one private
 * (`write_origin.narrowed`) and nothing else keeps it so. A sentence that was forgotten or corrected since never comes back
 * by itself, whatever subject or private mark the older fact has; the preview names each one.
 *
 * A fact an older gbrain made a take from stays with its take: gbrain no longer makes takes from facts, so no later run has one.
 *
 * Database only, in batches of pages; a stopped run goes on, and the approved set stays until every batch is done. Preview-bound
 * and destructive (`--apply --expect <hash> --yes`); a fact that changed since the preview stays and is counted. Never automatic.
 */
import type { BrainEngine } from '../engine.ts';
import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
import { stagedOccurrenceIdForOrdinal, WHOLE_PAGE_OCCURRENCE_ID } from '../facts/conversation-page-progress.ts';
import { bumpConversationPublicationSeq } from '../facts/conversation-publication.ts';
import { factFingerprintsLateralSql, isWithdrawnFactSql } from '../facts/withdrawal-join-sql.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import type { SegmentDerivationInput } from '../page-body/derivations.ts';
import { claimMarks } from '../facts-fence.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { withTrustKeep } from '../persistence/context.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { digest } from '../persistence/digest.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { maintenancePreflight, submitDatabaseMaintenanceIntent } from '../persistence/prepared-maintenance.ts';
import { clearApprovedSet, loadApprovedSet, previewChangedError, previewHash, saveApprovedSet } from '../persistence/preview-approval.ts';
import { shellQuote } from '../shell-quote.ts';
import { lockNamedPages, openFactsReasonSql } from './open-facts.ts';
import { afterCursor, type RepairHandler, type RepairItem, type RepairItemOutcome, type RepairPlan, type RepairResult, type RepairScope } from './core.ts';

export const CONVERSATION_RUN_INTENT = 'managed_maintenance_conversation_run';
/** The request slug of a step that writes no page: a dot-led segment, which no page slug may have. */
export const RUN_ANCHOR_SLUG = '.maintenance/conversation-run';
const COMMAND = 'conversation-run';
const RUN_SOURCE = 'cli:extract-conversation-facts';
const BATCH_PAGES = 25;
const BATCH_FACTS = 400;
const EXAMPLES = 5;
const STAYS_GONE_SHOWN = 500;
const GROUP_ID_CHARS = 12;
const EXAMPLE_CHARS = 160;
const MARKS = [...AUDIT_ROW_SOURCES];
/** A page's reading records as they were before a take-back lie together in one record of the page below this id: no reader of the pipeline uses it, a purge finds its text, and finishing the page clears it. */
const SAVED_READING = -(2 ** 40);

/** What the command line selects: the window of a run (`until` a concrete instant), or the taken-back group to undo. */
export interface ConversationRunSelection { since?: string; until?: string; model?: string; undo?: string }

/** Which rows a run saved: created in [since, until), of one configured extraction model when `model` is set. */
export interface RunWindow { since: string; until: string; model: string | null }

type KeptReason = 'owner_confirmed' | 'corrected' | 'replaces_a_fact' | 'open_loop' | 'page_built_on_it' | 'made_into_a_take';
const KEPT_DETAILS: Record<KeptReason, string> = {
  owner_confirmed: 'you confirmed or edited it',
  corrected: 'a newer fact replaced it',
  replaces_a_fact: 'it replaced another fact',
  open_loop: 'an open loop points at it',
  page_built_on_it: 'a saved page was written from it',
  made_into_a_take: 'an older gbrain made a take from it',
};

/** One conversation page: the approved facts with the digest of what the preview read of each, the older facts to give back, those of its facts to make `world` again, and, for an undo, the group's rows. */
interface RunPage { slug: string; facts: Array<[id: number, hash: string]>; older?: number[]; open?: number[]; rows?: number[] }
type RunStep = { op: 'take' | 'undo'; id: string; window: RunWindow | null; pages: RunPage[] };
interface ApprovedStep { source_id: string; step: RunStep; selection: string }
interface RunItem extends RepairItem { step: RunStep; hash: string }

/** What one database step changed. */
interface StepCounts { facts: number; changed: number; marks: number; given_back: number; world_again: number; reading: number; read_again: number }
const noCounts = (): StepCounts => ({ facts: 0, changed: 0, marks: 0, given_back: 0, world_again: 0, reading: 0, read_again: 0 });

const inWindow = (f: string, since: string, until: string, model: string) => `(${f}.created_at >= ${since}::timestamptz AND ${f}.created_at < ${until}::timestamptz
  AND (${model}::text IS NULL OR ${f}.write_origin->>'model' = ${model}::text))`;
/** SQL: the reading record `d` was first written in the run and not touched since. A later run rewrites the records it only reuses, their model too, but keeps `created_at`. */
const readByRun = (d: string, since: string, until: string) => `(${d}.occurrence_id > ${SAVED_READING} AND ${d}.created_at >= ${since}::timestamptz AND ${d}.updated_at < ${until}::timestamptz)`;
/** SQL: record `d` holds the reading of its page as it was before a take-back. */
const savedReading = (d: string) => `${d}.pipeline='conversation_facts' AND ${d}.occurrence_id < ${SAVED_READING}`;
/** One page's rows by its index, which holds numbered rows (every row of the extractor has a number); a whole table is read per page otherwise. */
const onPage = (f: string, slug: string) => `${f}.source_markdown_slug=${slug} AND ${f}.row_num IS NOT NULL`;
const ofPage = (f: string, slug: string | null) => slug === null ? 'AND $6::text IS NULL' : `AND ${onPage(f, '$6::text')}`;
/** SQL: the conversation of fact `f` still has its row, deleted or not. An erased one leaves its facts behind, ended, on an unmanaged brain; those stay gone. */
const hasPage = (f: string) => `EXISTS (SELECT 1 FROM pages own WHERE own.source_id=${f}.source_id AND own.slug=${f}.source_markdown_slug)`;
const withdrawn = (f: string, fp: string) => isWithdrawnFactSql({ factAlias: f, subjectSql: `(w.subject='*' OR w.subject=${f}.entity_slug)`, fpExpr: `${fp}.fp`, fpV1Expr: `${fp}.fp_v1` });
/** SQL: when a facts table's row ended. It keeps only the day, which counts until it is over. */
const endOf = (o: string) => `(${o}.expired_at + CASE WHEN date_trunc('day',${o}.expired_at,'UTC')=${o}.expired_at THEN interval '1 day' ELSE interval '0' END)`;
const correctedAt = `GREATEST(n.created_at, ${endOf('o')})`;
/** A row struck out in a facts table names no withdrawal and no successor's id, so it counts from when it was struck (last written). */
const struckAt = `COALESCE(o.last_written_at, ${endOf('o')})`;
/** SQL: what was forgotten, purged or corrected in `sources` from `since` on, by the sentence alone. */
const goneSince = (sources: string, since: string) => `forgotten AS MATERIALIZED (
      SELECT w.source_id, w.fact_hash, w.withdrawn_at AS at FROM fact_withdrawals w WHERE w.source_id=ANY(${sources}) AND w.withdrawn_at >= ${since}
      UNION ALL SELECT x.source_id, x.fact_hash, x.purged_at FROM fact_purges x WHERE x.source_id=ANY(${sources}) AND x.purged_at >= ${since}),
    corrected AS MATERIALIZED (SELECT o.source_id, gbrain_fact_fingerprint(o.fact) AS fp, ${correctedAt} AS at, o.fact, n.fact AS now_fact, gbrain_fact_fingerprint(n.fact)=gbrain_fact_fingerprint(o.fact) AS same_fp, false AS struck
      FROM facts o JOIN facts n ON n.id=o.superseded_by WHERE o.source_id=ANY(${sources}) AND ${correctedAt} >= ${since}
      UNION ALL SELECT o.source_id, gbrain_fact_fingerprint(o.fact), ${struckAt}, o.fact, NULL, false, COALESCE(o.context,'') !~* 'superseded by #'
      FROM facts o WHERE o.source_id=ANY(${sources}) AND o.superseded_by IS NULL AND o.expired_at IS NOT NULL AND o.row_num IS NOT NULL AND COALESCE(o.source,'') NOT LIKE '${RUN_SOURCE}%'
        AND date_trunc('day',o.expired_at,'UTC')=o.expired_at AND ${struckAt} >= ${since})`;
/** SQL columns over goneSince: whether the sentence of fact `f` was forgotten, and where it was corrected or struck out, from `at` on. */
const goneColumns = (f: string, fp: string, at: string) => `(${withdrawn(f, fp)} OR EXISTS (SELECT 1 FROM forgotten w WHERE w.source_id=${f}.source_id AND w.at >= ${at} AND w.fact_hash IN (${fp}.fp, ${fp}.fp_v1))) AS forgotten,
           (SELECT json_agg(json_build_object('fact',c.fact,'now',c.now_fact,'same_fp',c.same_fp,'struck',c.struck)) FROM corrected c WHERE c.source_id=${f}.source_id AND c.fp=${fp}.fp AND c.at >= ${at}) AS corrections`;
interface GoneRow { forgotten: boolean; corrections: Array<{ fact: string; now: string | null; same_fp: boolean; struck: boolean }> | null }
/** Why the sentence `fact` may not come back. One replaced by the same sentence (a copy with another mark or subject) was not corrected. */
function goneBecause(fact: string, row: GoneRow): 'forgotten' | 'corrected' | null {
  if (row.forgotten) return 'forgotten';
  const marks = claimMarks(fact);
  const said = (row.corrections ?? []).filter(c => claimMarks(c.fact) === marks && !(c.same_fp && claimMarks(c.now!) === marks));
  return !said.length ? null : said.every(c => c.struck) ? 'forgotten' : 'corrected';
}
/** `write_origin` with the group's marker; `extra` adds its fields. A marker of an earlier group is kept under `prev`. */
const marked = (id: string, extra: string) => `COALESCE(write_origin,'{}'::jsonb) || jsonb_build_object('taken_back',
  jsonb_strip_nulls(jsonb_build_object('id',${id}::text,'prev',write_origin->'taken_back',${extra})))`;
const unmarked = `NULLIF(CASE WHEN write_origin->'taken_back'->'prev' IS NULL THEN write_origin - 'taken_back'
  ELSE jsonb_set(write_origin,'{taken_back}',write_origin->'taken_back'->'prev') END, '{}'::jsonb)`;
/** SQL: when a fact of a group was taken back. One that was only opened is still active, so its marker says when. */
const takenAt = (f: string) => `COALESCE((${f}.write_origin->'taken_back'->>'at')::timestamptz,${f}.expired_at)`;
const SLOT = "CASE WHEN dimension IS NULL THEN NULL ELSE jsonb_build_object('dimension',dimension,'value',value,'value_hash',value_hash,'dim_status',dim_status) END";
const NO_SLOT = 'dimension=NULL,value=NULL,value_hash=NULL,dim_status=NULL';
const iso = (column: string) => `to_json(${column})#>>'{}'`;

/** SQL columns: why fact `f` stays. */
const KEPT_COLUMNS = `(COALESCE(f.trust_tier,'') IN ('operator_curated','user_confirmed') OR COALESCE(f.write_origin ? 'owner_decision', false)) AS owner_confirmed, f.superseded_by IS NOT NULL AS corrected,
           EXISTS (SELECT 1 FROM facts g WHERE g.superseded_by=f.id) AS replaces_a_fact,
           EXISTS (SELECT 1 FROM open_loops o WHERE o.fact_id=f.id) AS open_loop,
           EXISTS (SELECT 1 FROM derivation_inputs d JOIN pages dp ON dp.id::text=d.derived_id AND dp.deleted_at IS NULL
             WHERE d.derived_table='pages' AND d.input_table='facts' AND d.input_id=f.id::text) AS page_built_on_it,
           f.consolidated_into IS NOT NULL AS made_into_a_take`;
const keptBecause = (row: Record<KeptReason, boolean>) => (Object.keys(KEPT_DETAILS) as KeptReason[]).find(reason => row[reason]) ?? null;

interface FactRow { id: number; source_id: string; slug: string; fact: string; model: string | null; hash: string; kept: KeptReason | null }

/** The run's active facts (of one page with `slug`), each with why it stays, or null. Read-only. */
async function runFacts(db: BrainEngine, sourceIds: string[], window: RunWindow, slug: string | null = null): Promise<FactRow[]> {
  const rows = await db.executeRaw<Record<KeptReason, boolean> & { id: number | string; source_id: string; slug: string; fact: string; entity_slug: string | null; visibility: string;
    model: string | null }>(`
    SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact, f.entity_slug, f.visibility, f.write_origin->>'model' AS model,
           ${KEPT_COLUMNS}
      FROM facts f
     WHERE f.source_id=ANY($1::text[]) AND f.source=$2 AND f.expired_at IS NULL AND ${inWindow('f', '$3', '$4', '$5')}
       ${ofPage('f', slug)}
     ORDER BY f.source_id, f.source_markdown_slug, f.id`, [sourceIds, RUN_SOURCE, window.since, window.until, window.model, slug]);
  return rows.map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug, fact: row.fact, model: row.model,
    hash: digest([row.fact, row.entity_slug, row.visibility]).slice(0, 16),
    kept: keptBecause(row) }));
}

interface PageFact { id: number; source_id: string; slug: string; fact: string }
interface ReplacedRow extends PageFact { gone: 'forgotten' | 'corrected' | null }

/**
 * The facts the run's publications replaced on their page and that are still ended: not the run's own, and not said by a
 * fact still active on the page (`goes`: the active rows the take-back expires). `gone`: the sentence was forgotten or
 * corrected since, so this one stays ended. Of one
 * page, only the ones its preview named (`older`, by id: a page deleted and put back since has no row numbers left on them).
 */
async function replacedFacts(db: BrainEngine, sourceIds: string[], window: RunWindow, page: RunPage | null, goes: ReadonlySet<number>): Promise<ReplacedRow[]> {
  const rows = await db.executeRaw<GoneRow & { id: number | string; source_id: string; slug: string; fact: string; copies: Array<{ id: number | string; fact: string }> | null }>(`
    WITH run AS (SELECT DISTINCT r.source_id, r.source_markdown_slug, r.created_at FROM facts r
      WHERE r.source_id=ANY($1::text[]) AND (r.source=$2 OR r.source=ANY($7::text[])) AND ${inWindow('r', '$3', '$4', '$5')} ${ofPage('r', page?.slug ?? null)}),
    ${goneSince('$1::text[]', '$3::timestamptz')}
    SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact, ${goneColumns('f', 'fp', '$3::timestamptz')},
           (SELECT json_agg(json_build_object('id',a.id,'fact',a.fact)) FROM facts a WHERE a.source_id=f.source_id AND ${onPage('a', 'f.source_markdown_slug')} AND a.source=$2 AND a.expired_at IS NULL
             AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug AND gbrain_fact_fingerprint(a.fact)=fp.fp) AS copies
      FROM facts f ${factFingerprintsLateralSql('f', 'fp')}
     WHERE f.source_id=ANY($1::text[]) AND f.source=$2 AND f.expired_at IS NOT NULL AND f.superseded_by IS NULL AND NOT COALESCE(${inWindow('f', '$3', '$4', '$5')}, false)
       ${page ? 'AND f.id=ANY($8::bigint[]) AND f.source_markdown_slug=$6::text' : ''}
       AND (f.write_origin->'taken_back' IS NULL OR f.write_origin->'taken_back' ?| ARRAY['was','narrowed'])
       AND (EXISTS (SELECT 1 FROM run WHERE run.source_id=f.source_id AND run.source_markdown_slug=f.source_markdown_slug AND run.created_at=f.expired_at)
         OR ($5::text IS NULL AND (f.write_origin->'replaced'->>'at')::timestamptz=f.expired_at AND f.expired_at >= $3::timestamptz AND f.expired_at < $4::timestamptz))
       AND ${hasPage('f')}
     ORDER BY f.source_id, f.source_markdown_slug, f.id`, [sourceIds, RUN_SOURCE, window.since, window.until, window.model, page?.slug ?? null, MARKS, ...(page ? [page.older ?? []] : [])]);
  return rows.filter(row => (row.copies ?? []).every(copy => goes.has(Number(copy.id)) || claimMarks(copy.fact) !== claimMarks(row.fact)))
    .map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug, fact: row.fact, gone: goneBecause(row.fact, row) }));
}

/**
 * The facts the run made private (`write_origin.narrowed`, and no other run since) that are active, or in `back`, and may
 * be `world` again: nothing else keeps them private (openFactsReasonSql, a purge), and no fact that stays private says the same.
 */
async function narrowedFacts(db: BrainEngine, sourceIds: string[], window: RunWindow, page: RunPage | null, back: number[], goes: number[]): Promise<PageFact[]> {
  if (window.model !== null) return [];
  const rows = await db.executeRaw<PageFact>(`WITH able AS MATERIALIZED (SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact, gbrain_fact_fingerprint(f.fact) AS fp
      FROM facts f CROSS JOIN LATERAL jsonb_populate_record(f, '{"expired_at":null,"valid_until":null}'::jsonb) r
     WHERE f.source_id=ANY($1::text[]) AND f.source=$2 AND f.visibility='private' AND (f.expired_at IS NULL OR f.id=ANY($5::bigint[])) AND NOT f.id=ANY($6::bigint[])
       AND (f.write_origin->'narrowed'->>'at')::timestamptz >= $3::timestamptz AND (f.write_origin->'narrowed'->>'last')::timestamptz < $4::timestamptz
       ${page ? 'AND f.source_markdown_slug=$7 AND f.id=ANY($8::bigint[])' : ''} AND ${openFactsReasonSql('r')} IS NULL
       AND NOT EXISTS (SELECT 1 FROM fact_purges x WHERE x.source_id=f.source_id AND x.fact_hash=gbrain_fact_fingerprint(f.fact)))
    SELECT t.id, t.source_id, t.slug, t.fact FROM able t
     WHERE NOT EXISTS (SELECT 1 FROM facts a WHERE a.source_id=t.source_id AND ${onPage('a', 't.slug')} AND a.source=$2 AND (a.expired_at IS NULL OR a.id=ANY($5::bigint[])) AND a.visibility='private'
         AND NOT a.id=ANY($6::bigint[]) AND a.id NOT IN (SELECT id FROM able) AND gbrain_fact_fingerprint(a.fact)=t.fp)
     ORDER BY 2, 3, 1`, [sourceIds, RUN_SOURCE, window.since, window.until, back, goes, ...(page ? [page.slug, page.open ?? []] : [])]);
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

const ms = (at: string) => new Date(at).getTime();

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

/** The approved steps as items. */
const runItems = (approved: ApprovedStep[], hash: string): RunItem[] => approved.map(({ source_id, step }, i) => ({ cursor: { phase: 0, id: i }, source_id, slug: step.pages[0]!.slug, chars: 0, step, hash,
  action: `${step.op === 'take' ? `take back ${step.pages.reduce((n, p) => n + p.facts.length, 0)} fact(s) of` : 'restore'} ${step.pages.length} conversation(s)` }));

/** Pages of one source in batches of at most BATCH_PAGES pages and about BATCH_FACTS facts. */
function pageSteps(pages: Array<RunPage & { source_id: string }>, step: Pick<RunStep, 'op' | 'id' | 'window'>, selection: string): ApprovedStep[] {
  const steps: ApprovedStep[] = [];
  let facts = 0;
  for (const { source_id, ...page } of pages) {
    const open = steps.at(-1);
    if (open?.source_id === source_id && open.step.pages.length < BATCH_PAGES && facts + page.facts.length <= BATCH_FACTS) { open.step.pages.push(page); facts += page.facts.length; continue; }
    steps.push({ source_id, step: { ...step, pages: [page] }, selection });
    facts = page.facts.length;
  }
  return steps;
}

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
    const hashOf = (steps: ApprovedStep[], seen: unknown) => previewHash({ kind: 'conversation-run-v1', brain_id: scope.brain_id, sources, selection, seen, steps: steps.map(s => [s.source_id, s.step.pages]) });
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
    const counts = await pagesStep(ctx.engine, item, opts?.runId ?? item.hash);
    const detail = Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0));
    const did = counts.facts + counts.marks + counts.given_back + counts.world_again + counts.reading > 0;
    return did ? { applied: true, outcome: step.op === 'take' ? 'taken_back' : 'restored', detail }
      : { applied: false, outcome: counts.read_again ? 'read_again_since' : 'changed_since_preview', detail };
  },
  async report(ctx, scope, result, opts) {
    if (result.mode !== 'apply') return {};
    const left = result.complete ? unfinished(result) : [];
    if (result.complete && !left.length) await clearApprovedSet(ctx.engine, { command: COMMAND, hash: opts.expect! });
    const undo = opts.conversationRun?.undo;
    const id = undo ?? opts.expect!.slice(0, GROUP_ID_CHARS);
    const [row] = await ctx.engine.executeRaw<Record<string, number>>(`SELECT count(*) FILTER (WHERE source=$3 AND NOT write_origin->'taken_back' ?| ARRAY['was','narrowed'])::int AS facts,
        count(DISTINCT source_id||':'||source_markdown_slug)::int AS conversations, count(*) FILTER (WHERE source=ANY($4::text[]))::int AS done_marks,
        count(*) FILTER (WHERE write_origin->'taken_back' ? 'was')::int AS given_back
      FROM facts WHERE source_id=ANY($1::text[]) AND source=ANY($4::text[] || $3::text) AND write_origin->'taken_back'->>'id'=$2 AND ${hasPage('facts')}`, [scope.source_ids, id, RUN_SOURCE, MARKS]);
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
  const replaced = await replacedFacts(engine, scope.source_ids, window, null, goesIds);
  const givenBack = replaced.filter(f => !f.gone), staysGone = replaced.filter(f => f.gone);
  const opened = await narrowedFacts(engine, scope.source_ids, window, null, givenBack.map(f => f.id), [...goesIds]);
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
  for (const row of opened) (pageOf(row).open ??= []).push(row.id);
  for (const fact of goes) pageOf(fact).facts.push([fact.id, fact.hash]);
  const seen = [facts.map(f => [f.id, f.hash, f.kept]), givenBack.map(f => f.id), staysGone.map(f => [f.id, f.gone]), opened.map(f => f.id)];
  const sorted = [...pages.values()].sort((a, b) => a.source_id.localeCompare(b.source_id) || a.slug.localeCompare(b.slug));
  const build = (id: string) => pageSteps(sorted, { op: 'take', id, window }, selection);
  const hash = hashOf(build(''), sorted.length ? seen : []);
  const steps = build(hash.slice(0, GROUP_ID_CHARS));
  if (steps.length) await saveApprovedSet(engine, { command: COMMAND, hash }, steps);
  const kept = facts.filter(f => f.kept);
  const example = (rows: ReadonlyArray<{ source_id: string; slug: string; id: number; fact: string }>, why?: (row: never) => string, limit = EXAMPLES) => rows.slice(0, limit).map(row =>
    `${row.source_id}:${row.slug}#${row.id}${showText ? ` ${row.fact.replace(/\s+/g, ' ').slice(0, EXAMPLE_CHARS)}` : ''}${why ? ` (${why(row as never)})` : ''}`);
  const examples = [{ title: 'Facts to take back', examples: example(goes) }, { title: 'Facts that stay', examples: example(kept, (row: FactRow) => KEPT_DETAILS[row.kept!]) },
    { title: 'Older facts the run had replaced, to give back', examples: example(givenBack) },
    { title: 'Older facts that stay gone, because their sentence was forgotten or corrected since', examples: example(staysGone, (row: ReplacedRow) => row.gone!, STAYS_GONE_SHOWN) }].filter(e => e.examples.length);
  const unnamed = facts.filter(f => f.model === null).length;
  const others = window.model ? Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM facts f WHERE f.source_id=ANY($1::text[]) AND f.source=$2 AND f.expired_at IS NULL
    AND ${inWindow('f', '$3', '$4', 'NULL')} AND f.write_origin->>'model' IS NULL`, [scope.source_ids, RUN_SOURCE, window.since, window.until]))[0]!.n) : 0;
  return { items: runItems(steps, hash), preview_hash: hash,
    residuals: { facts: goes.length, conversations: sorted.length, done_marks: marks.reduce((n, m) => n + m.n, 0), kept: kept.length,
      ...Object.fromEntries(Object.entries(tally(kept.map(f => f.kept!))).map(([reason, count]) => [`kept_${reason}`, count!])),
      given_back: givenBack.length, not_given_back: staysGone.length, ...(opened.length ? { world_again: opened.length } : {}) },
    warnings: ['This command makes no model calls. The conversations it takes back are read again, and paid for again, by the next extraction.',
      'It takes what every extraction saved in this time, also one that ran beside the one you mean, such as the nightly one.',
      ...(others ? [`${others} fact(s) of this time name no model (saved before the model was recorded), so --model leaves them.`] : [])],
    details: { since: window.since, until: window.until, ...(window.model ? { model: window.model } : {}), models: { ...tally(facts.flatMap(f => f.model ?? [])), ...(unnamed ? { 'not recorded': unnamed } : {}) }, examples } };
}

async function planUndo(engine: BrainEngine, scope: RepairScope, id: string, selection: string, hashOf: (steps: ApprovedStep[], seen: unknown) => string): Promise<RepairPlan> {
  const rows = await engine.executeRaw<{ source_id: string; slug: string; ids: Array<number | string>; facts: number; marks: number; given_back: number; again: boolean; later: boolean }>(`
    SELECT g.*, EXISTS (${readAgainSql('g.source_id', 'g.slug', 'g.at')}) AS again, EXISTS (${laterGroupSql('g.source_id', 'g.slug', '$2')}) AS later FROM (
      SELECT source_id, source_markdown_slug AS slug, array_agg(id ORDER BY id) AS ids, count(*) FILTER (WHERE source=$3 AND NOT write_origin->'taken_back' ?| ARRAY['was','narrowed'])::int AS facts, count(*) FILTER (WHERE source<>$3)::int AS marks,
             count(*) FILTER (WHERE write_origin->'taken_back' ? 'was')::int AS given_back, min(${takenAt('facts')}) AS at
        FROM facts WHERE source_id=ANY($1::text[]) AND source LIKE '${RUN_SOURCE}%' AND write_origin->'taken_back'->>'id'=$2 AND ${hasPage('facts')} GROUP BY 1,2) g ORDER BY 1,2`, [scope.source_ids, id, RUN_SOURCE]);
  // Of a conversation with no fact and no mark yet, only the reading was taken back.
  for (const page of await engine.executeRaw<{ source_id: string; slug: string; later: boolean }>(`SELECT p.source_id, p.slug, EXISTS (${laterReadingSql('d')}) AS later FROM page_segment_derivations d JOIN pages p ON p.id=d.page_id
    WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND ${savedReading('d')} AND d.output->>'taken_back'=$2 ORDER BY 1,2`, [scope.source_ids, id])) {
    const row = rows.find(r => r.source_id === page.source_id && r.slug === page.slug);
    if (row) row.later ||= page.later;
    else rows.push({ ...page, ids: [], facts: 0, marks: 0, given_back: 0, again: false });
  }
  if (!rows.length) {
    const known = await engine.executeRaw<{ id: string; at: string; facts: number }>(`SELECT write_origin->'taken_back'->>'id' AS id, min(${iso('expired_at')}) AS at, count(*)::int AS facts FROM facts
      WHERE source_id=ANY($1::text[]) AND source LIKE '${RUN_SOURCE}%' AND write_origin ? 'taken_back' AND expired_at IS NOT NULL AND ${hasPage('facts')} GROUP BY 1 ORDER BY 2 DESC NULLS LAST LIMIT 10`, [scope.source_ids]);
    throw opError('invalid_params', `Nothing is left to undo under "${id}".`, known.length ? `Known: ${known.map(k => `${k.id} (${k.facts} facts, ${k.at})`).join('; ')}.` : 'No taken-back run is recorded here.');
  }
  const waiting = rows.filter(row => !row.again && !row.later);
  const later = rows.filter(row => row.later).length;
  const steps = pageSteps(waiting.map(({ source_id, slug, ids }) => ({ source_id, slug, facts: [], rows: ids.map(Number) })), { op: 'undo', id, window: null }, selection);
  const hash = hashOf(steps, rows);
  if (steps.length) await saveApprovedSet(engine, { command: COMMAND, hash }, steps);
  const sum = (key: 'facts' | 'marks' | 'given_back') => waiting.reduce((total, row) => total + row[key], 0);
  return { items: runItems(steps, hash), preview_hash: hash,
    residuals: { facts: sum('facts'), conversations: waiting.length, done_marks: sum('marks'), older_facts_replaced_again: sum('given_back'), conversations_read_again: rows.length - waiting.length - later, ...(later ? { conversations_taken_back_again: later } : {}) },
    warnings: ['A conversation that was read again since keeps its new facts. A fact forgotten or corrected since stays gone.',
      ...(later ? [`${later} conversation(s) were taken back again by a later run of this command. Undo that one first, then this one.`] : [])], details: { id } };
}

/** SQL: the page has extractor rows saved after `at`, so a later extraction already read it again. */
const readAgainSql = (source: string, slug: string, at: string) => `SELECT 1 FROM facts n WHERE n.source_id=${source} AND ${onPage('n', slug)} AND n.source LIKE '${RUN_SOURCE}%'
  AND n.expired_at IS NULL AND n.created_at > ${at}`;

/** SQL: a later take-back of the page took back facts that group `id` had given back, so that one is undone first. */
const laterGroupSql = (source: string, slug: string, id: string) => `SELECT 1 FROM facts n WHERE n.source_id=${source} AND ${onPage('n', slug)} AND n.source LIKE '${RUN_SOURCE}%'
  AND jsonb_path_exists(n.write_origin->'taken_back'->'prev', '$.**.id ? (@ == $id)', jsonb_build_object('id',${id}::text))`;

/** SQL: a later take-back changed the reading of the same page, so that one is undone first. */
const laterReadingSql = (d: string) => `SELECT 1 FROM page_segment_derivations l WHERE l.page_id=${d}.page_id AND ${savedReading('l')} AND l.occurrence_id < ${d}.occurrence_id`;

const stepKeys = (sourceId: string, step: RunStep) => step.pages.map(({ slug }) => ({ sourceId, slug }));

/** One batch: a receipted request on a managed brain, whose id holds the run, so a resumed run replays its own request and a later run of the same set never does; one transaction under the page locks otherwise. */
async function pagesStep(engine: BrainEngine, item: RunItem, runId: string): Promise<StepCounts> {
  if (!await managedPersistenceEnabled(engine)) return maintenanceTransaction(engine, async tx => {
    await tx.lockPageKeys(stepKeys(item.source_id, item.step));
    return applyPages(tx, item.source_id, item.step);
  });
  const authority = (await maintenancePreflight(engine, item.source_id))!;
  for (let attempt = 0; ; attempt++) {
    const h = digest(['conversation-run-v1', runId, item.source_id, item.step, attempt]);
    const requestId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
    const prior = await getWriteRequest(engine, authority.writer.principal, requestId);
    if (prior && isTerminal(prior) && prior.state !== 'committed') continue;
    const receipt = await submitDatabaseMaintenanceIntent(engine, authority, RUN_ANCHOR_SLUG, { kind: CONVERSATION_RUN_INTENT, expected_revision: null, step: item.step }, requestId);
    return { ...noCounts(), ...receipt.counts as StepCounts };
  }
}

/** Preparer for `managed_maintenance_conversation_run`: a database-only publication holding every key of its pages. */
export async function prepareConversationRunStep(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  const step = row.intent?.step as RunStep | undefined;
  if (!step || (step.op !== 'take' && step.op !== 'undo') || typeof step.id !== 'string' || !Array.isArray(step.pages) || !step.pages.length || step.pages.some(page => typeof page.slug !== 'string') || (step.op === 'take' && !step.window)) {
    throw opError('invalid_params', `The ${COMMAND} intent does not name its pages.`,
      `Request ${row.request_id} in source ${row.source_id} does not name what it takes back, so nothing changed. Preview the repair again and apply the new preview after the user approves.`,
      { fix: readFix('Lists the repair kinds; changes nothing.', { argv: ['gbrain', 'repair', '--source', row.source_id, '--json'] }) });
  }
  const keys = stepKeys(row.source_id, step);
  const authorize = async (db: BrainEngine) => { for (const slug of new Set([row.slug, ...keys.map(key => key.slug)])) await authorizeWrite(db, row.authority, 'submit_job', slug); };
  await authorize(engine);
  return { observedRevision: null, noop: true, additionalPageKeys: keys, validate: authorize,
    apply: async tx => ({ status: 'completed', counts: await applyPages(tx, row.source_id, step) }) };
}

/** The caller holds every page key of the step. Tiers stay as stored: taking a row back and restoring it writes no content. */
async function applyPages(tx: BrainEngine, sourceId: string, step: RunStep): Promise<StepCounts> {
  const counts = noCounts();
  await withTrustKeep(tx, ['facts'], async () => {
    for (const page of step.pages) await (step.op === 'take' ? takeBackPage(tx, sourceId, step.id, step.window!, page, counts) : restorePage(tx, sourceId, step.id, page, counts));
  });
  return counts;
}

/** What a finished pass left as it was: the steps that failed, and those skipped without a reason. */
function unfinished(result: RepairResult): string[] {
  const named = (result.outcomes?.read_again_since ?? 0) + (result.outcomes?.changed_since_preview ?? 0);
  return result.failed.length ? result.failed.map(failed => failed.item) : result.skipped > named ? [`${result.skipped - named} batch(es) of conversations`] : [];
}

async function takeBackPage(tx: BrainEngine, sourceId: string, id: string, window: RunWindow, page: RunPage, counts: StepCounts): Promise<void> {
  const approved = new Map(page.facts);
  if (page.open?.length) await lockNamedPages(tx, sourceId, page.open);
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
  const older = (await replacedFacts(tx, [sourceId], window, page, new Set())).filter(f => !f.gone);
  for (const row of older) {
    await tx.executeRaw(`UPDATE facts SET write_origin=${marked('$2', `'was',${iso('expired_at')}`)}, expired_at=NULL WHERE id=$1`, [row.id, id]);
    await restoreSlot(tx, row.id, 'replaced');
  }
  const opened = page.open?.length ? await narrowedFacts(tx, [sourceId], window, page, [], []) : [];
  for (const row of opened) await tx.executeRaw(`UPDATE facts SET visibility='world', write_origin=(CASE WHEN write_origin->'taken_back'->>'id'=$2::text
    THEN jsonb_set(write_origin,'{taken_back,narrowed}',write_origin->'narrowed') ELSE ${marked('$2', "'narrowed',write_origin->'narrowed','at',now()")} END) - 'narrowed' WHERE id=$1`, [row.id, id]);
  counts.facts += expired.length;
  counts.changed += page.facts.length - goes.length;
  counts.marks += marks.length;
  counts.given_back += older.length;
  counts.world_again += opened.length;
  const [current] = await tx.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [sourceId, page.slug]);
  if (!current) return;
  counts.reading += await readWindowsAgain(tx, Number(current.id), sourceId, page.slug, id, window, goes);
  await bumpConversationPublicationSeq(tx, sourceId, page.slug);
}

/**
 * Makes the page's saved reading forget what the run read, window by window, and keeps every other window as paid for:
 * a window goes when one of its facts was just taken back, and from a record only the run wrote, unless a fact that stays
 * was found in it (an earlier run's window moves into the record of the section that grew). A replacement still being
 * read holds its facts beside its progress (ids below 0), so there the run's own ids say what it read. The records it
 * changes are saved for the undo first. Returns how many it changed.
 */
async function readWindowsAgain(tx: BrainEngine, pageId: number, sourceId: string, slug: string, id: string, window: RunWindow, goes: number[]): Promise<number> {
  const own = new Set(window.model ? [] : (await tx.executeRaw<{ id: number | string }>(`SELECT d.occurrence_id AS id FROM page_segment_derivations d
    WHERE d.page_id=$1 AND d.pipeline='conversation_facts' AND ${readByRun('d', '$2', '$3')}`, [pageId, window.since, window.until])).map(row => Number(row.id)));
  const found = await tx.executeRaw<{ at: string; gone: boolean }>(`SELECT DISTINCT (f.source_window->>'occurrence_id')||':'||(f.source_window->>'window_text_sha') AS at, f.id=ANY($3::bigint[]) AS gone
    FROM facts f WHERE f.source_id=$1 AND ${onPage('f', '$2')} AND f.source=$4 AND f.source_window IS NOT NULL AND (f.expired_at IS NULL OR f.id=ANY($3::bigint[]))`, [sourceId, slug, goes, RUN_SOURCE]);
  const gone = new Set(found.filter(row => row.gone).map(row => row.at)), stays = new Set(found.filter(row => !row.gone).map(row => row.at));
  if (!own.size && !gone.size) return 0;
  const all = await tx.readSegmentDerivations(pageId, { kind: 'conversation_facts' });
  const retired = new Set<number>(), trimmed: SegmentDerivationInput[] = [];
  for (const row of all) {
    const at = row.occurrenceId, mine = own.has(at), list = at === WHOLE_PAGE_OCCURRENCE_ID ? 'completed' : 'windows';
    if (at < WHOLE_PAGE_OCCURRENCE_ID) { if (mine) retired.add(at); continue; }
    const output = (row.output ?? {}) as { staged?: boolean } & Partial<Record<typeof list, Array<{ ordinal: number; sha: string }>>>;
    const read = output[list] ?? [];
    const left = read.filter(w => output.staged ? !mine && !own.has(stagedOccurrenceIdForOrdinal(w.ordinal)) : !gone.has(`${at}:${w.sha}`) && (!mine || stays.has(`${at}:${w.sha}`)));
    if (left.length < read.length && left.length) trimmed.push({ ...row, state: 'partial', output: { ...output, [list]: left } });
    else if (left.length < read.length || (mine && !read.length)) retired.add(at);
  }
  const changed = [...retired, ...trimmed.map(row => row.occurrenceId)], ids = all.map(row => row.occurrenceId), savedAt = Math.min(SAVED_READING, ...ids) - 1;
  if (!changed.length) return 0;
  await tx.executeRaw(`INSERT INTO page_segment_derivations (page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, output)
    SELECT d.page_id, 'conversation_facts', $3::bigint, 0, decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex'), 'skipped', jsonb_build_object('taken_back',$4::text,'rows',jsonb_agg(to_jsonb(d)))
      FROM page_segment_derivations d WHERE d.page_id=$1 AND d.pipeline='conversation_facts' AND d.occurrence_id=ANY($2::bigint[]) GROUP BY d.page_id`,
  [pageId, changed, savedAt, id]);
  if (retired.size) await tx.retireSegmentDerivations(pageId, [savedAt, ...ids.filter(at => !retired.has(at))], { kind: 'conversation_facts' });
  if (trimmed.length) await tx.upsertSegmentDerivations(trimmed);
  return changed.length;
}

/** Puts the page's reading records back as they were, unless something read the page since: then what is there stays. */
async function restoreReading(tx: BrainEngine, sourceId: string, slug: string, id: string): Promise<number> {
  const [saved] = await tx.executeRaw<{ page_id: number; at: number | string; untouched: boolean }>(`SELECT d.page_id, d.occurrence_id AS at, NOT EXISTS (SELECT 1 FROM page_segment_derivations n
      WHERE n.page_id=d.page_id AND n.pipeline=d.pipeline AND n.occurrence_id > ${SAVED_READING} AND n.updated_at > d.created_at) AS untouched
    FROM page_segment_derivations d JOIN pages p ON p.id=d.page_id WHERE p.source_id=$1 AND p.slug=$2 AND p.deleted_at IS NULL AND ${savedReading('d')} AND d.output->>'taken_back'=$3`, [sourceId, slug, id]);
  if (!saved) return 0;
  const one = [saved.page_id, saved.at], rows = `SELECT r.* FROM page_segment_derivations s, jsonb_populate_recordset(NULL::page_segment_derivations, s.output->'rows') r WHERE s.page_id=$1 AND s.pipeline='conversation_facts' AND s.occurrence_id=$2::bigint`;
  if (saved.untouched) {
    await tx.executeRaw(`DELETE FROM page_segment_derivations d WHERE d.page_id=$1 AND d.pipeline='conversation_facts' AND d.occurrence_id IN (SELECT occurrence_id FROM (${rows}) r)`, one);
    await tx.executeRaw(`INSERT INTO page_segment_derivations ${rows}`, one);
  }
  await tx.executeRaw("DELETE FROM page_segment_derivations WHERE page_id=$1 AND pipeline='conversation_facts' AND occurrence_id=$2::bigint", one);
  return saved.untouched ? 1 : 0;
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
  const rows = await tx.executeRaw<Record<KeptReason, boolean> & GoneRow & { id: number | string; fact: string; source: string; expired: boolean; given_back: boolean; opened: boolean; purged: boolean }>(`WITH ${goneSince('ARRAY[$1::text]', "(SELECT min(g.expired_at) FROM facts g WHERE g.id=ANY($4::bigint[]) AND g.write_origin->'taken_back'->>'id'=$3)")}
    SELECT f.id, f.fact, f.source, f.expired_at IS NOT NULL AS expired,
      f.write_origin->'taken_back' ? 'was' AS given_back, f.write_origin->'taken_back' ? 'narrowed' AS opened, EXISTS (SELECT 1 FROM fact_purges x WHERE x.source_id=f.source_id AND x.visibility='private' AND x.fact_hash=fp.fp) AS purged, ${goneColumns('f', 'fp', 'f.expired_at')}, ${KEPT_COLUMNS}
    FROM facts f ${factFingerprintsLateralSql('f', 'fp')} WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.id=ANY($4::bigint[]) AND f.write_origin->'taken_back'->>'id'=$3 AND ${hasPage('f')}
    ORDER BY f.id FOR UPDATE OF f`, [sourceId, slug, id, page.rows ?? []]);
  const [again] = await tx.executeRaw(`SELECT 1 FROM (SELECT min(${takenAt('f')}) AS at FROM facts f WHERE f.id=ANY($4::bigint[]) AND f.write_origin->'taken_back'->>'id'=$3) g
    WHERE EXISTS (${readAgainSql('$1', '$2', 'g.at')}) OR EXISTS (${laterGroupSql('$1', '$2', '$3')})
      OR EXISTS (SELECT 1 FROM page_segment_derivations d JOIN pages p ON p.id=d.page_id WHERE p.source_id=$1 AND p.slug=$2 AND p.deleted_at IS NULL AND ${savedReading('d')} AND d.output->>'taken_back'=$3 AND EXISTS (${laterReadingSql('d')}))`, [sourceId, slug, id, page.rows ?? []]);
  if (again) { counts.read_again++; return; }
  // What the run had made private is private again, whoever holds the fact now, unless a purge of a private copy refuses that sentence.
  for (const row of rows.filter(r => r.opened && !r.purged)) {
    await tx.executeRaw("UPDATE facts SET visibility='private', write_origin=jsonb_set(write_origin,'{narrowed}',write_origin->'taken_back'->'narrowed') WHERE id=$1", [row.id]);
    counts.world_again++;
  }
  const back = (row: typeof rows[number]) => !row.given_back && !row.opened && !row.corrected && goneBecause(row.fact, row) === null;
  // A given-back fact the owner has confirmed, corrected or built on since is his: it stays, and only leaves the group.
  const leaves = (row: typeof rows[number]) => row.given_back ? !row.expired && keptBecause({ ...row, made_into_a_take: false }) !== null : !back(row);
  for (const row of rows.filter(r => r.given_back && !leaves(r))) {
    await tx.executeRaw(`UPDATE facts SET expired_at=COALESCE(expired_at,(write_origin->'taken_back'->>'was')::timestamptz), write_origin=${unmarked}, ${NO_SLOT} WHERE id=$1`, [row.id]);
    counts.given_back++;
  }
  for (const row of rows.filter(r => back(r) && r.expired)) {
    await tx.executeRaw('UPDATE facts SET expired_at=NULL WHERE id=$1', [row.id]);
    await restoreSlot(tx, Number(row.id), 'slot');
    await tx.executeRaw(`UPDATE facts SET write_origin=${unmarked} WHERE id=$1`, [row.id]);
    if (row.source === RUN_SOURCE) counts.facts++; else counts.marks++;
  }
  // A forgotten or corrected fact stays gone; it only leaves the group, so an earlier take-back can still be undone.
  for (const row of rows.filter(leaves)) await tx.executeRaw(`UPDATE facts SET write_origin=${unmarked} WHERE id=$1`, [row.id]);
  const reading = await restoreReading(tx, sourceId, slug, id);
  counts.reading += reading;
  if (!rows.length && !reading) { counts.read_again++; return; }
  await bumpConversationPublicationSeq(tx, sourceId, slug);
}
