#!/usr/bin/env bun
/**
 * Live recall phase 2: does gbrain retrieval change answers? The task runner, run on the box that holds the brain. Only
 * an aggregate scorecard leaves that box.
 *
 *   bun eval/runner/live-recall/tasks.ts check (--fixture | --tasks <private.jsonl>)
 *   bun eval/runner/live-recall/tasks.ts freeze (--fixture | --tasks <private.jsonl> --gbrain <checkout>@<commit>
 *     [--database-url-env LIVE_RECALL_DATABASE_URL]) --out <freeze.json>
 *   bun eval/runner/live-recall/tasks.ts estimate --tasks <private.jsonl> --freeze <freeze.json> --smoke <smoke run dir>
 *     --smoke-check <smoke judge-check dir> --gbrain <checkout>@<commit> [--arms A,B,C,D,grep] [--models <ids>] [--database-url-env ...] [--out <estimate.json>]
 *   bun eval/runner/live-recall/tasks.ts judge-check (--fixture | --tasks <private.jsonl> --freeze <freeze.json> --gbrain ...)
 *     --budget-usd <dollars> --budget-ledger <ledger> [--limit 20] [--out <judge-check dir>] [--count-keyword-timeouts]
 *     [--resume [--window-note <id>]] [--truncation-waiver <GBEV-3 note>]
 *   bun eval/runner/live-recall/tasks.ts export-dry-run (--fixture | --gbrain <checkout>@<commit> [--database-url-env ...])
 *     [--export-root /data/tmp] [--max-export-bytes 20GiB] [--max-disk-usage-pct 80] [--out <dry-run.json>]
 *   bun eval/runner/live-recall/tasks.ts run (--fixture | --tasks <private.jsonl> --freeze <freeze.json> --gbrain ...
 *     --judge-check <judge-check.json> [--judge-check-waiver <GBEV-3 note>]) --budget-usd <dollars> --budget-ledger <ledger>
 *     [--forms paraphrase,exact] [--arms A,B,C,D,grep] [--models <ids>] [--limit <tasks>] [--concurrency 4] [--out <run dir>]
 *     [--count-keyword-timeouts] [--export-root /data/tmp] [--max-export-bytes 20GiB] [--max-disk-usage-pct 80] [--dry-run-export]
 *     [--resume [--window-note <id>] [--truncation-waiver <GBEV-3 note>]]
 *   bun eval/runner/live-recall/tasks.ts judge <run dir> [--window-note <extension id> --budget-usd <new cap>]
 *     [--truncation-waiver <GBEV-3 note>]
 *   bun eval/runner/live-recall/tasks.ts audit <run dir> [--n 30]
 *   bun eval/runner/live-recall/tasks.ts score <run dir> [--audit-grades <grades.jsonl>]
 *
 * --fixture runs the public fixture (eval/data/live-recall-v1: thirty invented pages, one more flagged private, and
 * tasks.jsonl) in an in-memory brain with hash embeddings: the paid smoke, on crew keys, whose numbers say nothing about
 * Garry's brain. A counted run opens the Postgres brain only after brain.ts proves a server-side read-only barrier, reads
 * it as gbrain's untrusted remote caller, and refuses a brain that shows private pages to remote callers. Every model
 * call, and every embedding and rerank call gbrain makes, goes through the budget ledger's paid-request guard; a refused
 * reservation is a cap stop that pauses the run, incomplete, at its cap until GBEV-3 extends it and a --resume (or judge)
 * with --window-note <extension id> and a higher --budget-usd continues it. Each run directory has its own ledger run, so
 * its cost sums count only its own spend; the session that leaves the directory owing no paid call finishes that run, and
 * `judge` on such a directory makes no call and finishes it. The protocol is docs/benchmarks/live-recall/PHASE2-PREREGISTRATION.md;
 * the steps, abort codes and recovery are in RUN-KIT.md, "Phase 2". Exit status: 0 complete, 1 incomplete, 2 usage error,
 * 3 abort, 4 unexpected error, 5 a freeze under 60 kept tasks, 6 cap stop, 7 a judge check that did not pass (R78).
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { budgetOptionsFrom, closeRun, readLedger, setRunBudget, type BudgetRun, type PaidRequestGuard } from '../budget-ledger.ts';
import { priceUsage, provider, type Usage } from '../cat40/loop.ts';
import { gbrainSpecFrom, importGbrain, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';
import { gbrainPin } from '../gbrain-version.ts';
import { isCapStop, openBudgetItem } from '../refresh-barrier/ledger.ts';
import { ABORT_CODES, LiveRecallAbort, checkSchema, installGuards, openPostgresBrain, verifyReadOnly, type GuardCounters } from './brain.ts';
import { GREP_TOOLS, indexConfinedFiles, resolveRipgrepBin } from './grep-arm.ts';
import { DEFAULT_MAX_DISK_USAGE_PCT, DEFAULT_MAX_EXPORT_BYTES, EXPORT_DIR_PREFIX, defaultExportRoot, deleteAndVerifyExportDir, exportRemoteAccessiblePages, openExportedBrain, parseByteLimit, type DiskSpaceInfo, type ExportHandle } from './grep-export.ts';
import { FAILURE_STAGES, FIXTURE_DIR, GOLD_MISSING_CAP, PREFLIGHT_PROBE, buildFixtureBrain, captureOutput } from './run.ts';
import { GOLD_FOUND_BY } from './scorecard.ts';
import {
  ALL_ARMS, ARMS, EFFORT, FORMS, KEYWORD_TIMEOUT_STAGE, MAX_ATTEMPTS, MAX_OUTPUT_TOKENS, MAX_TURNS, PASTE_CHARS, PASTE_PAGES, SECOND_JUDGE_ARMS, TOOL_RESULT_CHARS, episodeKey, judgeEpisode, openReader, runEpisode,
  type AnswerRecord, type EpisodeContext, type GbrainReader, type JudgeRecord, type Task, type TaskArm, type TaskForm,
} from './task-arms.ts';
import { JUDGE_PAGE_CHARS, JUDGE_PROFILES, LABELLERS, LABEL_EFFORT, MODELS, SUPPORTED_MODELS, defaultModelsFor, judgeFor, normalizeModelId, secondJudgeFor, type JudgeProfile } from './task-judge.ts';
import { JUDGE_CHECK_KAPPA, JUDGE_CHECK_MIN_LABELS, JUDGE_CHECK_SCHEMA, SEED, TRUNCATION_CAP, TYPES, buildTaskScorecard, checkOutbound, goldClusterSummary, judgeCheck, primaryMdd, renderTaskMarkdown, taskNeedles } from './task-scorecard.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
export const FIXTURE_TASKS = join(FIXTURE_DIR, 'tasks.jsonl');
export const PHASE2_PAGES = join(FIXTURE_DIR, 'phase2-pages');
export const FREEZE_SCHEMA = 'live-recall-task-freeze/v1';
/** Fewer kept tasks than this goes to GBEV-3 before the freeze is committed. */
export const MIN_TASKS = 60;
/** Fewer kept tasks than this prints a notice: replacement tasks and a new freeze come before accepting lower power. */
export const TARGET_TASKS = 100;
/** The counted run's starting cap; a higher cap comes only from a --resume that extends a cap stop (extendCap). */
export const COUNTED_CAP_USD = 700;
export const SMOKE_CAP_USD = 10;
/** The judge check (R78): paraphrase answers on this many frozen tasks, spread over the types, labelled before the run. */
export const JUDGE_CHECK_TASKS = 20;
/** The label floor: under JUDGE_CHECK_MIN_LABELS labels, the check adds this many tasks at a time, up to the maximum. */
export const JUDGE_CHECK_STEP = 10;
export const JUDGE_CHECK_MAX_TASKS = 40;
/** A judge whose truncated calls pass TRUNCATION_CAP of its rows, counted over at least this many rows, stops the check or run. */
export const TRUNCATION_FLOOR = 100;
/** The judge check's starting cap, a runaway stop like the counted run's. */
export const JUDGE_CHECK_CAP_USD = 200;
/** The cost gate: the projected paraphrase pass may use at most this share of the cap, and the total at most the cap. */
export const COST_GATE_SHARE = 0.75;
export const TASK_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 8;
export const PROVIDER_CONCURRENCY = 4;
export { SECOND_JUDGE_ARMS };
/**
 * Run identity a --resume must share with the session that started the run directory: the harness, gbrain, the barrier
 * kind, the reader's source (run.json's local source_id, which the scorecard never carries), the brain's configured
 * retrieval settings (result_cache is gbrain's own availability flag, never a health probe) and the task set.
 */
const RESUME_IDENTITY = [
  'harness_digest', 'gbrain_loaded_version', 'gbrain_loaded_commit', 'schema_version', 'barrier', 'source_id', 'search_mode', 'reranker_enabled', 'reranker_model', 'embedding_model',
  'crag_escalation', 'crag_think', 'result_cache', 'tool_defs_digest', 'export_sha256', 'models', 'arms', 'forms', 'kept_ids', 'judges', 'labellers', 'label_effort', 'count_keyword_timeouts',
] as const;
const AUDIT_ROWS = 30;
const KEY_ENV = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', particle: 'PARTICLE_API_KEY', gemini: 'GEMINI_API_KEY' } as const;
export const HARNESS_FILES = [
  'eval/runner/live-recall/tasks.ts', 'eval/runner/live-recall/task-arms.ts', 'eval/runner/live-recall/task-judge.ts', 'eval/runner/live-recall/task-scorecard.ts',
  'eval/runner/live-recall/grep-export.ts', 'eval/runner/live-recall/grep-arm.ts',
  'eval/runner/live-recall/brain.ts', 'eval/runner/live-recall/run.ts', 'eval/runner/live-recall/scorecard.ts', 'eval/runner/cat40/loop.ts',
  'eval/runner/budget-ledger.ts', 'eval/runner/refresh-barrier/ledger.ts', 'eval/runner/providers/openai-compatible.ts', 'eval/runner/stats/paired.ts', 'eval/runner/q2/stats.ts',
  'eval/runner/q1/usage.ts', 'eval/runner/usage-receipt.ts', 'eval/runner/metering-proxy.ts', 'eval/runner/metrics.ts',
  'eval/runner/suspended-models.ts', 'eval/runner/model-defaults.ts',
  'node_modules/gbrain/src/core/embedding-pricing.ts', 'node_modules/gbrain/src/core/model-pricing.ts', 'node_modules/gbrain/src/core/model-id.ts',
];

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * sha256 over the runner's own source files, the cost path it prices with (the usage parser, receipts, the metering
 * deadline and gbrain's model and embedding prices) and the shared metrics its scorecard uses, recorded in run identity
 * so a counted run names the exact harness.
 */
export function harnessDigest(): string {
  const h = createHash('sha256');
  for (const f of HARNESS_FILES) h.update(f + '\0').update(readFileSync(join(REPO_ROOT, f))).update('\0');
  return h.digest('hex');
}

// ─── Task file ─────────────────────────────────────────────────────────────────────────────────────────────────────

const ID = /^[A-Za-z0-9_.-]{1,64}$/;
const FACT_ID = /^[A-Za-z0-9_-]{1,32}$/;
const SLUG = /^(?!\d+$)[A-Za-z0-9][A-Za-z0-9._\/-]{0,299}$/;
const DATE = /^\d{4}-\d{2}-\d{2}(T[0-9:.]+Z?)?$/;
const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0;

/** Parse the private task file. A refusal names the line and the field, never the content. */
export function parseTasks(source: string): Array<{ line: number; task: Task }> {
  const out: Array<{ line: number; task: Task }> = [];
  const ids = new Set<string>();
  source.split('\n').forEach((raw, i) => {
    if (!raw.trim()) return;
    const bad = (field: string) => new LiveRecallAbort('LR_TASKS_INVALID', 'line ' + (i + 1) + ' field ' + field);
    let t: any;
    try { t = JSON.parse(raw); } catch { throw bad('json'); }
    if (typeof t?.id !== 'string' || !ID.test(t.id) || ids.has(t.id)) throw bad('id');
    if (!(TYPES as readonly unknown[]).includes(t.type)) throw bad('type');
    if (t.source_question !== null && (typeof t.source_question !== 'string' || !ID.test(t.source_question))) throw bad('source_question');
    for (const f of FORMS) if (!text(t.forms?.[f])) throw bad('forms.' + f);
    if (!Array.isArray(t.gold_pages) || t.gold_pages.length === 0 || !t.gold_pages.every((s: unknown) => typeof s === 'string' && SLUG.test(s))) throw bad('gold_pages');
    const g = t.gold_answer;
    if (!text(g?.text)) throw bad('gold_answer.text');
    const facts = g.required_facts;
    if (!Array.isArray(facts) || facts.length < 1 || facts.length > 4) throw bad('gold_answer.required_facts');
    const factIds = new Set<string>();
    facts.forEach((f: any, k: number) => {
      if (typeof f?.id !== 'string' || !FACT_ID.test(f.id) || factIds.has(f.id)) throw bad('gold_answer.required_facts[' + k + '].id');
      if (!text(f.fact)) throw bad('gold_answer.required_facts[' + k + '].fact');
      factIds.add(f.id);
    });
    if (g.acceptable_variants !== undefined && (!Array.isArray(g.acceptable_variants) || !g.acceptable_variants.every(text))) throw bad('gold_answer.acceptable_variants');
    if (t.window !== undefined && !(typeof t.window?.since === 'string' && DATE.test(t.window.since) && typeof t.window?.until === 'string' && DATE.test(t.window.until))) throw bad('window');
    if (!(GOLD_FOUND_BY as readonly unknown[]).includes(t.gold_found_by)) throw bad('gold_found_by');
    if (t.replacement !== undefined && typeof t.replacement !== 'boolean') throw bad('replacement');
    ids.add(t.id);
    out.push({
      line: i + 1,
      task: {
        id: t.id, type: t.type, source_question: t.source_question, forms: { paraphrase: t.forms.paraphrase, exact: t.forms.exact }, gold_pages: t.gold_pages,
        gold_answer: { text: g.text, required_facts: facts.map((f: any) => ({ id: f.id, fact: f.fact })), ...(g.acceptable_variants ? { acceptable_variants: g.acceptable_variants } : {}) },
        ...(t.window ? { window: { since: t.window.since, until: t.window.until } } : {}), gold_found_by: t.gold_found_by,
        ...(t.replacement ? { replacement: true } : {}),
      },
    });
  });
  return out;
}

const byType = (tasks: Task[]) => Object.fromEntries(TYPES.map(t => [t, tasks.filter(x => x.type === t).length]));

/**
 * Every distinct gold page of every task, checked for a remote caller in the reader's source: the tasks kept and dropped,
 * by line, and how many gold pages the reader reaches. A page in the reader's source that a remote caller cannot open
 * (private, or no safe chunk) drops its task, counted; a page that lives only in another source aborts with
 * LR_GOLD_OUT_OF_SOURCE, so no task is dropped for the reader's source scope.
 */
export async function goldCheck(reader: GbrainReader, tasks: Array<{ line: number; task: Task }>) {
  const slugs = [...new Set(tasks.flatMap(t => t.task.gold_pages))];
  const reachable = new Set<string>();
  let outside = 0;
  for (const slug of slugs) {
    if (await reader.reachable(slug)) reachable.add(slug);
    else if (await reader.outOfSource(slug)) outside++;
  }
  if (outside) throw new LiveRecallAbort('LR_GOLD_OUT_OF_SOURCE', outside + ' of ' + slugs.length + ' gold pages live only in a source other than the reader\'s');
  const kept = tasks.filter(t => t.task.gold_pages.every(s => reachable.has(s)));
  return { kept, dropped: tasks.length - kept.length, reachable: reachable.size, gold: slugs.length };
}

/** freeze.json: numbers only. */
export function freezeSummary(source: string, parsed: Array<{ line: number; task: Task }>, kept: Array<{ line: number; task: Task }>, gut: GbrainUnderTest) {
  const clusters = goldClusterSummary(kept.map(k => k.task));
  return {
    schema: FREEZE_SCHEMA,
    tasks_sha256: sha256(source),
    frozen_at: new Date().toISOString(),
    gbrain_loaded_version: gut.version,
    n_submitted: parsed.length,
    n_kept: kept.length,
    dropped_unreachable: parsed.length - kept.length,
    kept_lines: kept.map(k => k.line).sort((a, b) => a - b),
    by_type: byType(kept.map(k => k.task)),
    gold_clusters: clusters,
    mdd_primaries: primaryMdd(clusters.n),
  };
}

/** The freeze command: every gold page checked, then freeze.json written. An abort in the check writes nothing. */
export async function writeFreeze(reader: GbrainReader, source: string, parsed: Array<{ line: number; task: Task }>, gut: GbrainUnderTest, out: string, say: (line: string) => void) {
  const gold = await goldCheck(reader, parsed);
  say('gold pages reachable from the reader\'s source: ' + gold.reachable + ' of ' + gold.gold);
  const summary = freezeSummary(source, parsed, gold.kept, gut);
  writeJson(out, summary);
  say('freeze ' + out + ': ' + summary.n_submitted + ' submitted, ' + summary.n_kept + ' kept, ' + summary.dropped_unreachable + ' dropped as unreachable to a remote caller; ' + summary.gold_clusters.n + ' gold clusters' + (summary.gold_clusters.shared.length ? ' (' + summary.gold_clusters.shared.length + ' shared, sizes ' + summary.gold_clusters.shared.join(', ') + ')' : '') + '; MDD at alpha 0.05 with 20% discordant pairs over ' + summary.gold_clusters.n + ' clusters ' + (100 * (summary.mdd_primaries.pd20.alpha_05 ?? 0)).toFixed(1) + ' points (' + (100 * (summary.mdd_primaries.pd20.holm_0125 ?? 0)).toFixed(1) + ' at Holm\'s tightest)');
  return summary;
}

// ─── The brain ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface Brain {
  engine: any; barrier: string; connection: string; schemaVersion: number; counters: GuardCounters; reader: GbrainReader;
  knobs: { resolved_mode: unknown; reranker_enabled: boolean; reranker_model: unknown }; embeddingModel: string;
  crag: { escalation: boolean; think: boolean }; resultCache: boolean | null; close: () => Promise<void>;
}

/**
 * Refuse a brain that would show the runner a page gbrain hides from an unbound remote caller. Each check fails closed:
 * - the operator opt-out (search.remote_private_pages), read fresh, and privacy aliases turned off (visibility.honor_aliases);
 * - a stdio session bound to a member (config mcp.stdio_member, set at all), or the caller access gbrain's dispatcher
 *   would give the runner's own calls showing an identity, a granted source or the brain owner's relaxed view
 *   (garrytan/gbrain#8917, 0.60.623.0 and later);
 * - with a reader, any response it saw under a wider view (_meta.access), and a get_page of one page gbrain hides from an
 *   unbound remote caller that comes back readable.
 */
export async function assertPrivate(gut: GbrainUnderTest, engine: any, reader?: GbrainReader): Promise<void> {
  const visibility = await importGbrain<any>(gut, 'src/core/search/private-visibility.ts');
  const relaxed = typeof visibility.readRemotePolicyNow === 'function' ? (await visibility.readRemotePolicyNow(engine)).privacyRelaxed : await visibility.remotePrivacyRelaxed(engine);
  if (relaxed !== false) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'search.remote_private_pages relaxes remote private-page visibility');
  const aliases = await engine.getConfig(visibility.HONOR_ALIASES_KEY ?? 'visibility.honor_aliases').then((v: unknown) => String(v ?? '').trim().toLowerCase(), () => 'unreadable');
  if (['false', '0', 'off', 'no', 'unreadable'].includes(aliases)) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'visibility.honor_aliases is off or unreadable, so gbrain may show access: private pages to remote callers');
  const caller = await importGbrain<any>(gut, 'src/core/access/caller.ts').catch(() => null);
  const bound = String((await engine.getConfig(caller?.STDIO_MEMBER_KEY ?? 'mcp.stdio_member').catch(() => 'unreadable')) ?? '').trim();
  const access = typeof caller?.remoteCallerAccess === 'function' ? await caller.remoteCallerAccess(engine, undefined, undefined, 'stdio') : null;
  const wider = access && (('owner' in access && access.owner !== false) || access.hidePrivate !== true || [access.identity, access.audienceIdentities, access.privateReadableSources].some(l => !Array.isArray(l) || l.length > 0));
  if (bound || wider) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'the runner\'s stdio session is bound to a member or reads as the brain owner');
  if (!reader) return;
  const breach = reader.breach();
  if (breach) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'gbrain answered the runner under ' + breach);
  if (await reader.privateProbe() === 'readable') throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'a page gbrain hides from an unbound remote caller came back readable');
}

/**
 * Open the fixture or the counted brain behind phase 1's barrier and guards, and refuse a brain that relaxes remote
 * private-page visibility. The env escape hatch is deleted from this process first, so only the brain's config could
 * relax it; runTaskSet checks again before every task and after every episode.
 */
async function openBrain(o: { fixture: boolean; gut: GbrainUnderTest; databaseUrlEnv: string; countKeywordTimeouts?: boolean; openPostgres?: typeof openPostgresBrain }, capped: () => boolean): Promise<Brain> {
  delete process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
  const counters: GuardCounters = { refusals: {} };
  let engine: any, barrier: string, connection: string, schemaVersion: number, close: () => Promise<void>;
  if (o.fixture) {
    const brain = await buildFixtureBrain(o.gut, PHASE2_PAGES);
    engine = brain.engine;
    barrier = 'copy';
    connection = 'in_process';
    close = brain.close;
    installGuards(engine, counters);
    await verifyReadOnly(engine);
    schemaVersion = (await checkSchema(engine, o.gut)).schema_version;
  } else {
    const brain = await (o.openPostgres ?? openPostgresBrain)(o.gut, o.databaseUrlEnv, counters);
    ({ engine, barrier, connection, close } = brain);
    schemaVersion = brain.schema_version;
  }
  try {
    await assertPrivate(o.gut, engine);
    const { loadSearchModeConfig, resolveSearchMode } = await importGbrain<any>(o.gut, 'src/core/search/mode.ts');
    const knobs = resolveSearchMode(await loadSearchModeConfig(engine));
    if (knobs.reranker_enabled && String(knobs.reranker_model).startsWith('typesafe:')) throw new LiveRecallAbort('LR_RERANK_NEEDS_TYPESAFE', 'configured reranker is a TypeSafe recipe');
    const { getEmbeddingModelProvenance } = await importGbrain<any>(o.gut, 'src/core/ai/gateway.ts');
    const embeddingModel: string | null = getEmbeddingModelProvenance();
    if (!embeddingModel) throw new LiveRecallAbort('LR_EMBEDDING_UNVERIFIED', 'no explicit embedding_model in the loaded gbrain config');
    const config = async (key: string) => (await engine.getConfig(key).catch(() => null)) === 'true';
    const cache = await importGbrain<any>(o.gut, 'src/core/search/query-cache.ts').catch(() => null);
    const reader = await openReader(o.gut, engine, Boolean(knobs.reranker_enabled), capped, { countKeywordTimeouts: o.countKeywordTimeouts === true });
    await assertPrivate(o.gut, engine, reader);
    return {
      engine, barrier, connection, schemaVersion, counters, reader, knobs, embeddingModel,
      crag: { escalation: await config('search.crag_escalation'), think: await config('search.crag_think') },
      resultCache: typeof cache?.semanticResultCacheAvailable === 'function' ? Boolean(cache.semanticResultCacheAvailable()) : null, close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}

/**
 * The public probe query through D's search and B's query tool: a broken embedding or rerank path stops the run before
 * any task. runTaskSet sends it again after an episode degrades, so a failure that persists stops the run with that
 * episode unwritten, and only a failure the probe no longer sees leaves the episode degraded.
 */
const isPreflightFailure = (s: string) => FAILURE_STAGES.has(s) || s === KEYWORD_TIMEOUT_STAGE;

export async function preflight(reader: GbrainReader): Promise<void> {
  const top = await reader.top(PREFLIGHT_PROBE, { countKeywordTimeouts: false });
  const failed = top.degraded.filter(isPreflightFailure);
  if (top.metaMissing || failed.length) throw new LiveRecallAbort(failed.some(s => s.startsWith('embed')) ? 'LR_EMBEDDING_UNAVAILABLE' : 'LR_ARM_PREFLIGHT', 'phase 2 search on the public probe query reported ' + (top.metaMissing ? 'missing or malformed retrieval meta' : failed.join(',')));
  const q = await reader.call('query', { query: PREFLIGHT_PROBE }, { countKeywordTimeouts: false });
  const qFailed = q.degraded.filter(isPreflightFailure);
  if (q.isError || q.metaMissing || qFailed.length) throw new LiveRecallAbort('LR_ARM_PREFLIGHT', 'the query tool on the public probe query: ' + (q.isError ? 'error' : q.metaMissing ? 'no retrieval meta' : qFailed.join(',')));
}

/** Mean characters of a gold page as gbrain's get_page returns it to a remote caller. */
async function goldPageChars(reader: GbrainReader, tasks: Task[]): Promise<number> {
  const slugs = [...new Set(tasks.flatMap(t => t.gold_pages))];
  let total = 0, n = 0;
  for (const slug of slugs) {
    const page = await reader.page(slug);
    if (page !== null) { total += page.length; n++; }
  }
  return n ? Math.round(total / n) : 0;
}

// ─── Records ───────────────────────────────────────────────────────────────────────────────────────────────────────

export type RunRecord = AnswerRecord | JudgeRecord;

/** The run's records, oldest first. A line torn by a crash is skipped and counted. */
export function loadRecords(path: string): { records: RunRecord[]; torn: number } {
  if (!existsSync(path)) return { records: [], torn: 0 };
  const records: RunRecord[] = [];
  let torn = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { torn++; }
  }
  return { records, torn };
}

/** The run's records by key. Opening ends an unterminated last line, torn or whole, so the next record starts its own line. */
/** One judge, second-judge or label call as the truncation rule counts it. */
export interface JudgeCall { judge: string; effort?: string; kind?: string; truncated?: boolean }

export class RecordStore {
  readonly answers = new Map<string, AnswerRecord>();
  readonly judges = new Map<string, JudgeRecord>();
  /** Judge-check labels by episode key and labeller. */
  readonly labels = new Map<string, JudgeRecord>();
  readonly judges2 = new Map<string, JudgeRecord>();
  /** Every judge, second-judge and label call ever recorded, superseded ones included, for the truncation stop. */
  readonly calls: JudgeCall[] = [];
  readonly torn: number;
  constructor(private readonly path: string) {
    const { records, torn } = loadRecords(path);
    this.torn = torn;
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (text && !text.endsWith('\n')) appendFileSync(path, '\n');
    for (const r of records) this.index(r);
  }
  get size() { return this.answers.size; }
  private index(r: RunRecord) {
    if (r.kind === 'answer') { this.answers.set(r.key, r); return; }
    this.calls.push({ judge: r.judge, effort: r.effort, kind: r.kind, truncated: r.truncated === true });
    if (r.kind === 'label') this.labels.set(r.key + '|' + r.judge, r);
    else (r.kind === 'judge' ? this.judges : this.judges2).set(r.key, r);
  }
  /** One record, appended synchronously, so concurrent episodes never interleave a line. */
  write(r: RunRecord) {
    appendFileSync(this.path, JSON.stringify(r) + '\n', { mode: 0o600 });
    this.index(r);
  }
}

// ─── Scheduling ────────────────────────────────────────────────────────────────────────────────────────────────────

/** At most n calls in flight; a released slot passes straight to the next waiter. */
function semaphore(n: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (active < n) active++;
    else await new Promise<void>(resolve => queue.push(resolve));
    try { return await run(); } finally { const next = queue.shift(); if (next) next(); else active--; }
  };
}

async function pool<T>(items: T[], n: number, work: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await work(items[i++]!); }));
}

/** A task's arm-model cells in an order seeded from its id. */
export function cellOrder(taskId: string, arms: readonly TaskArm[], models: readonly string[]): Array<[TaskArm, string]> {
  const cells = arms.flatMap(a => models.map(m => [a, m] as [TaskArm, string]));
  let seed = parseInt(sha256(SEED + ':' + taskId).slice(0, 8), 16) | 0;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = cells.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [cells[i], cells[j]] = [cells[j]!, cells[i]!];
  }
  return cells;
}

/** n tasks spread over the five types in turn, for the smoke. */
export function spread(tasks: Task[], n: number): Task[] {
  const queues = TYPES.map(t => tasks.filter(x => x.type === t));
  const out: Task[] = [];
  while (out.length < Math.min(n, tasks.length)) for (const q of queues) if (q.length && out.length < n) out.push(q.shift()!);
  return out;
}

/**
 * Note every refusal of the budget guard that reaches a fetch caller. gbrain catches a refused embedding or rerank call
 * and degrades its search instead of failing, so the episode checks this after every call and turns the guard's own
 * error into the run's stop.
 */
export function watchRefusals() {
  const inner = globalThis.fetch;
  let refusal: Error | null = null;
  const watching = (async (input: RequestInfo | URL, init?: RequestInit) => {
    try { return await inner(input, init); } catch (e) {
      if ((e as Error)?.name === 'BudgetExceededError') refusal ??= e as Error;
      throw e;
    }
  }) as typeof fetch;
  globalThis.fetch = watching;
  return {
    capped: () => refusal !== null,
    check: () => { if (refusal) throw refusal; },
    restore: () => { if (globalThis.fetch === watching) globalThis.fetch = inner; },
  };
}

function limiter() {
  const limits = new Map<string, ReturnType<typeof semaphore>>();
  return <T>(model: string, run: () => Promise<T>) => {
    const p = provider(model);
    if (!limits.has(p)) limits.set(p, semaphore(PROVIDER_CONCURRENCY));
    return limits.get(p)!(run);
  };
}

const judgedAfter = (a: AnswerRecord, j: JudgeRecord | undefined) => j !== undefined && j.at >= a.at;
const profileOf = (run: RunFile): JudgeProfile => (run.identity.judge_profile === 'r138' ? 'r138' : 'legacy');
const judgeForRun = (run: RunFile, model: string): string => {
  const map = run.identity.judges as Record<string, string> | undefined;
  if (map && typeof map[model] === 'string') return map[model]!;
  return judgeFor(model, profileOf(run));
};
const secondJudgeForRun = (run: RunFile, model: string): string | null => {
  if (run.identity.second_judge_model === null) return null;
  return secondJudgeFor(model, profileOf(run));
};
const needsSecondJudge = (a: AnswerRecord, profile: JudgeProfile = 'legacy') => a.form === 'paraphrase' && SECOND_JUDGE_ARMS.includes(a.arm) && secondJudgeFor(a.model, profile) !== null;
/** The labellers for a model's answer, its counted judge first, so that judge's prompt is still in the provider's cache. */
const labelOrder = (model: string, profile: JudgeProfile = 'legacy') => {
  const j = judgeFor(model, profile);
  return (LABELLERS as readonly string[]).includes(j) ? [j, ...LABELLERS.filter(l => l !== j)] : [...LABELLERS];
};

/**
 * The judge calls `tasks.ts judge` still owes one answered episode, in order: its judge, then every labeller on a judge
 * check, otherwise its second judge where one reads it. A call is owed when its record is missing, older than the answer,
 * or a judge error that did not hit the output-token cap (a truncated call stays a judge error, as the preregistration says).
 */
function judgeCallsDue(run: RunFile, store: RecordStore, a: AnswerRecord): Array<{ judge: string; kind: JudgeRecord['kind'] }> {
  const due = (x: JudgeRecord | undefined) => !judgedAfter(a, x) || (x!.status === 'judge_error' && !x!.truncated);
  const calls = due(store.judges.get(a.key)) ? [{ judge: judgeForRun(run, a.model), kind: 'judge' as const }] : [];
  if (run.identity.labellers) return [...calls, ...labelOrder(a.model, profileOf(run)).filter(l => due(store.labels.get(a.key + '|' + l))).map(l => ({ judge: l, kind: 'label' as const }))];
  const j2 = secondJudgeForRun(run, a.model);
  return a.form === 'paraphrase' && SECOND_JUDGE_ARMS.includes(a.arm) && j2 !== null && due(store.judges2.get(a.key)) ? [...calls, { judge: j2, kind: 'judge2' as const }] : calls;
}

/**
 * Whether a run directory owes no paid call: it has a run.json, no cap stop or truncation stop is outstanding, every
 * planned episode is answered or out of attempts, and `tasks.ts judge` would make no call. Only then is its ledger run
 * finished; until then the run stays open for the next session (a resume, an extension or a judge pass) to join.
 */
export function owesNoCalls(dir: string): boolean {
  const p = paths(dir);
  if (!existsSync(p.run) || existsSync(p.capStop)) return false;
  const run = readRun(dir), store = new RecordStore(p.records), kept = new Set(run.kept_ids);
  if (truncationStopped(store.calls, waivedOf(run.truncation_waivers ?? []))) return false;
  const answered = run.kept_ids.every(task => run.forms.every(form => run.arms.every(arm => run.models.every(model => {
    const a = store.answers.get(episodeKey(form, task, arm, model));
    return a !== undefined && !(a.status === 'harness_error' && a.attempt < MAX_ATTEMPTS);
  }))));
  return answered && [...store.answers.values()].every(a => a.status !== 'answered' || !kept.has(a.task) || judgeCallsDue(run, store, a).length === 0);
}

/**
 * Stop the check or run once a judge model's truncated counted-judge calls (judge and second judge, split by model and
 * effort; labels only fail the judge check) pass TRUNCATION_CAP of all its calls in that split, earlier attempts at a
 * re-judged answer included, so judging again never clears a stop. While judging, the share is taken of at least
 * `floor` calls, so one truncation among a judge's first calls does not stop a run whose rate cannot be read yet; a
 * finished counted run is checked with floor 1, the plain rate. Only GBEV-3's waiver lifts a stop: `waived` holds the
 * truncations it covered, per model and effort, and the stop re-arms on the next ones past the share.
 */
export function checkTruncation(rows: Iterable<JudgeCall>, floor = TRUNCATION_FLOOR, waived: Waived = {}): void {
  const by = new Map<string, { judge: string; effort: string; rows: number; truncated: number }>();
  for (const r of rows) {
    if (r.kind === 'label') continue;
    const effort = r.effort ?? EFFORT, key = r.judge + '|' + effort;
    const c = by.get(key) ?? { judge: r.judge, effort, rows: 0, truncated: 0 };
    c.rows++;
    if (r.truncated) c.truncated++;
    by.set(key, c);
  }
  for (const c of by.values()) if (c.truncated - (waived[c.judge]?.[c.effort] ?? 0) > TRUNCATION_CAP * Math.max(floor, c.rows)) {
    throw new LiveRecallAbort('LR_JUDGE_TRUNCATED', c.judge + ' at effort ' + c.effort + ' hit its ' + MAX_OUTPUT_TOKENS + '-token output cap on ' + c.truncated + ' of ' + c.rows + ' judge calls' + (waived[c.judge]?.[c.effort] ? ' (' + waived[c.judge]![c.effort] + ' waived by GBEV-3)' : '') + ', above ' + 100 * TRUNCATION_CAP + '%');
  }
}

/** Truncations per judge model and effort, by model then effort. */
export type Waived = Record<string, Record<string, number>>;
/** GBEV-3's written note lifting a truncation stop: the truncated counted-judge calls it covers, per model and effort. */
export interface TruncationWaiver { note: string; by: 'agent:GBEV-3'; at: string; waived: Waived }

/**
 * The waivers so far, plus a new one from --truncation-waiver covering every truncated counted-judge call recorded now.
 * Each note is used once, and only while a stop is outstanding, so a note never lifts a later stop.
 */
export function truncationWaivers(previous: TruncationWaiver[] | null | undefined, note: string | null | undefined, calls: JudgeCall[]): TruncationWaiver[] {
  const out = [...(previous ?? [])];
  if (note === null || note === undefined) return out;
  if (!NOTE.test(note)) throw new LiveRecallAbort('LR_JUDGE_TRUNCATED', '--truncation-waiver takes GBEV-3\'s note id');
  if (out.some(w => w.note === note)) throw new LiveRecallAbort('LR_JUDGE_TRUNCATED', 'truncation waiver ' + note + ' was already used; drop the flag, and a new stop needs a new note from GBEV-3');
  if (!truncationStopped(calls, waivedOf(out))) throw new LiveRecallAbort('LR_JUDGE_TRUNCATED', '--truncation-waiver given with no truncation stop outstanding; run without it');
  const waived: Waived = {};
  for (const c of calls) if (c.kind !== 'label' && c.truncated) (waived[c.judge] ??= {})[c.effort ?? EFFORT] = (waived[c.judge]?.[c.effort ?? EFFORT] ?? 0) + 1;
  return [...out, { note, by: 'agent:GBEV-3', at: new Date().toISOString(), waived }];
}
const waivedOf = (w: TruncationWaiver[]): Waived => w[w.length - 1]?.waived ?? {};
/** Whether a truncation stop is outstanding at the plain rate after the waivers so far. */
function truncationStopped(calls: JudgeCall[], waived: Waived): boolean {
  try { checkTruncation(calls, 1, waived); return false; } catch (e) { if (e instanceof LiveRecallAbort && e.code === 'LR_JUDGE_TRUNCATED') return true; throw e; }
}

// ─── run ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The session's ledger run and guard. capUsd is this session's --budget-usd: the new cap when it extends a cap stop. */
export interface Paid { run: BudgetRun; guard: PaidRequestGuard; runner: string; capUsd: number; ledgerPath: string }

export interface RunOptions {
  out: string; gut: GbrainUnderTest; fixture: boolean;
  tasksPath: string; freezePath: string | null; databaseUrlEnv: string;
  forms: TaskForm[]; arms: TaskArm[]; models: string[];
  limit: number | null; concurrency: number; resume: boolean; windowNote: string | null;
  paid: Paid;
  /** A judge-check run: every answer also gets both labellers' verdicts, and no second judge. */
  judgeCheck?: boolean;
  /** The judge check's own label-floor extension, inside the session that started it, so it needs no new window note. */
  continuing?: boolean;
  /** Judge routing profile: 'legacy' (default, Nov 9 / Dec 1) or 'r138' (gpt-6.2-astra + gemini-4-neon). */
  judgeProfile?: JudgeProfile;
  /** A counted run's judge-check.json, and GBEV-3's waiver note when that check did not pass. */
  judgeCheckPath?: string | null; judgeCheckWaiver?: string | null;
  /** Explicit preregistration/window note deferring judge certification to the post-run R138 blind 3-family panel check. */
  r138PanelCheck?: string | null;
  /** GBEV-3's note lifting an LR_JUDGE_TRUNCATED stop for the truncations recorded so far. */
  truncationWaiver?: string | null;
  /** Opt-in: count shipped fail-open keyword statement timeouts (reason: timeout | skipped_after_timeout) as keyword_arm_timeout instead of degraded. */
  countKeywordTimeouts?: boolean;
  /** Root directory for the confined grep baseline export (defaults to /data/tmp when present, else os.tmpdir()). */
  exportRoot?: string;
  /** Maximum bytes permitted for the grep baseline Markdown export (default 20 GiB). */
  maxExportBytes?: number;
  /** Maximum filesystem usage percentage permitted on exportRoot (default 80%). */
  maxDiskUsagePct?: number;
  /** Optional ripgrep binary override (defaults to /usr/bin/rg, falling back to rg on PATH). */
  rgBin?: string;
  /** Test hook for deterministic disk usage cap checks. */
  diskUsagePct?: (dir: string) => number;
  /** Test hook for deterministic projected disk space checks. */
  diskSpace?: (dir: string) => DiskSpaceInfo;
  /** Test hook overriding deleteAndVerifyExportDir for cleanup-failure tests. */
  deleteExportDir?: (dir: string) => boolean;
  /** Test hook overriding openPostgresBrain for keyless same-process reopen tests. */
  openPostgres?: typeof openPostgresBrain;
}

interface RunFile {
  identity: Record<string, unknown>;
  tasks_path: string; tasks_sha256: string; kept_ids: string[]; source_id: string;
  task_summary: { submitted: number; kept_at_freeze: number; dropped_unreachable: number; gold_missing_at_run: number; sha_prefix: string; n_frozen: number };
  gold_page_chars_mean: number;
  custody: { readonly_verified_start: boolean; readonly_verified_end: boolean | null; guard_refusals: Record<string, number>; export_sha256?: string | null; export_file_count?: number | null; export_bytes?: number | null; export_deleted?: boolean | null };
  export_sha256?: string | null; export_file_count?: number | null; export_bytes?: number | null; export_deleted?: boolean | null;
  /** Local paths of all grep export directories ever created for this run (stays on box in run.json). */
  export_dirs?: string[];
  budget: { runner: string; run_id: string; ledger_path: string; cap_usd: number; extensions?: CapExtension[] };
  forms: TaskForm[]; arms: TaskArm[]; models: string[];
  /** The judge check a counted run started from: its file hash, verdicts and any waiver. */
  judge_check?: Record<string, unknown> | null;
  /** A judge-check run's task counts, one per label-floor step. */
  judge_check_steps?: number[] | null;
  /** GBEV-3's truncation waivers, oldest first. */
  truncation_waivers?: TruncationWaiver[];
}

/** One extension past a cap stop: the cap it lifted, the new cap, GBEV-3's extension id and the cap stop it supersedes. */
interface CapExtension { from_usd: number; to_usd: number; window_note: string; at: string; cap_stop: Record<string, unknown> }

export const paths = (dir: string) => ({
  run: join(dir, 'run.json'),
  records: join(dir, 'records.local.jsonl'),
  capStop: join(dir, 'cap-stop.json'),
  auditKey: join(dir, 'audit-key.local.json'),
  auditRows: join(dir, 'audit-rows.local.jsonl'),
  judgeCheck: join(dir, 'judge-check.json'),
  grepExports: join(dir, 'grep-exports.local.json'),
  runLock: join(dir, '.run.lock'),
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

const RUN_LOCK_CORRUPT_GRACE_MS = 5_000;

/**
 * Acquire an exclusive per-run-directory lock held across stale-export
 * reconciliation, export creation, episode execution, scoring and cleanup.
 * Reclaims locks left behind by dead PIDs; refuses overlapping live invocations
 * with LR_RUN_LOCKED so two runs on the same --out can never delete each
 * other's active export directory.
 */
export function acquireRunDirLock(dir: string): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = paths(dir).runLock;
  const token = randomBytes(12).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, token, started_at: new Date().toISOString() }) + '\n';

  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number | null = null;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(fd, payload, 'utf8');
      closeSync(fd);
      fd = null;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        process.off('exit', release);
        try {
          const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
          if (cur?.token === token) unlinkSync(lockPath);
        } catch {
          // Lock already removed or no longer owned by this invocation.
        }
      };
      process.on('exit', release);
      return release;
    } catch (err) {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      let raw: string;
      let mtimeMs: number;
      try {
        mtimeMs = statSync(lockPath).mtimeMs;
        raw = readFileSync(lockPath, 'utf8');
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        throw new LiveRecallAbort('LR_RUN_LOCKED', 'run directory ' + dir + ' lock is unreadable');
      }
      let holderPid: number | null = null;
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) holderPid = parsed.pid;
      } catch {
        holderPid = null;
      }
      if (holderPid !== null && isPidAlive(holderPid)) {
        throw new LiveRecallAbort('LR_RUN_LOCKED', 'run directory ' + dir + ' is locked by active process pid ' + holderPid);
      }
      if (holderPid === null && Date.now() - mtimeMs < RUN_LOCK_CORRUPT_GRACE_MS) {
        throw new LiveRecallAbort('LR_RUN_LOCKED', 'run directory ' + dir + ' is currently being locked by another process');
      }
      const stalePath = lockPath + '.stale.' + process.pid + '.' + token;
      try {
        renameSync(lockPath, stalePath);
        rmSync(stalePath, { force: true });
      } catch (reclaimErr) {
        if ((reclaimErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw new LiveRecallAbort('LR_RUN_LOCKED', 'could not reclaim stale run lock in ' + dir);
        }
      }
    }
  }
  throw new LiveRecallAbort('LR_RUN_LOCKED', 'run directory ' + dir + ' is locked by another invocation');
}

/** Read all run-owned export directories persisted across sessions/crashes for this run directory. */
export function readTrackedExportDirs(dir: string, previous?: Pick<RunFile, 'export_dirs'> | null): string[] {
  const seen = new Set<string>();
  const add = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) if (typeof item === 'string' && item.length > 0) seen.add(item);
  };
  add(previous?.export_dirs);
  const tracker = paths(dir).grepExports;
  if (existsSync(tracker)) {
    try {
      add(JSON.parse(readFileSync(tracker, 'utf8'))?.dirs);
    } catch {
      // Ignore torn tracker; run.json export_dirs still carries prior paths.
    }
  }
  return [...seen];
}

function writeTrackedExportDirs(dir: string, dirs: readonly string[]): void {
  writeJson(paths(dir).grepExports, { dirs: [...new Set(dirs)] });
}

/** Delete and verify removal of every tracked run-owned grep export directory. */
export function reconcileTrackedExportDirs(dir: string, previous?: Pick<RunFile, 'export_dirs'> | null, strict = true): { dirs: string[]; allDeleted: boolean } {
  const dirs = readTrackedExportDirs(dir, previous);
  let allDeleted = true;
  for (const d of dirs) {
    if (!basename(d).startsWith(EXPORT_DIR_PREFIX)) {
      allDeleted = false;
      if (strict) throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'tracked export path does not carry expected prefix');
      continue;
    }
    try {
      if (strict) {
        if (!deleteAndVerifyExportDir(d)) allDeleted = false;
      } else {
        rmSync(d, { recursive: true, force: true });
        if (existsSync(d)) allDeleted = false;
      }
    } catch (e) {
      allDeleted = false;
      if (strict) throw e;
    }
  }
  return { dirs, allDeleted };
}
export const readRun = (dir: string): RunFile => JSON.parse(readFileSync(paths(dir).run, 'utf8'));
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });

function git(args: string[]): string {
  try { return execFileSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' }).trim(); } catch { return ''; }
}

/**
 * The ledger runner of a run directory: the one its run.json records, else one named for the directory. Every session of
 * a directory joins that ledger run, which stays open while the directory owes paid calls (owesNoCalls: a cap stop
 * waiting for an extension, an unanswered or unjudged episode), and no other directory shares it.
 */
export function ledgerRunner(dir: string, fixture: boolean, judgeCheck = false): string {
  if (existsSync(paths(dir).run)) return readRun(dir).budget.runner;
  return 'live-recall-phase2-' + (fixture ? 'smoke-' : '') + (judgeCheck ? 'judge-check-' : '') + sha256(resolve(dir)).slice(0, 12);
}

const NOTE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/**
 * A counted run's judge check (R78): the judge-check.json `tasks.ts judge-check` wrote for this task file and harness.
 * A check that did not pass stops the run unless GBEV-3 waives it with a note, which the scorecard reports.
 */
export function readJudgeCheck(path: string | null | undefined, source: string, waiver: string | null | undefined, need: { models: string[]; arms: string[]; judgeProfile?: JudgeProfile }) {
  if (!path) throw new LiveRecallAbort('LR_JUDGE_CHECK', 'a counted run needs --judge-check <judge-check.json>');
  const text = readFileSync(path, 'utf8');
  const c = JSON.parse(text);
  if (c?.schema !== JUDGE_CHECK_SCHEMA || c.tasks_sha256 !== sha256(source)) throw new LiveRecallAbort('LR_JUDGE_CHECK', 'judge-check.json was not made on this task file');
  if (c.run?.harness_digest !== harnessDigest() || c.run?.control !== false) throw new LiveRecallAbort('LR_JUDGE_CHECK', 'judge-check.json was made on another harness or on the fixture');
  const covers = (have: unknown, want: string[]) => Array.isArray(have) && want.every(x => have.includes(x));
  if (c.stop !== null || c.complete !== true || !(c.n_tasks_checked >= JUDGE_CHECK_TASKS) || !covers(c.run?.models, need.models) || !covers(c.run?.arms, need.arms)) {
    throw new LiveRecallAbort('LR_JUDGE_CHECK', 'judge-check.json is unfinished or paused at its cap, or does not cover ' + JUDGE_CHECK_TASKS + ' finished tasks and this run\'s models and arms');
  }
  const profile: JudgeProfile = need.judgeProfile ?? 'legacy';
  if (c.run?.judge_profile !== undefined && c.run.judge_profile !== profile) {
    throw new LiveRecallAbort('LR_JUDGE_CHECK', 'judge-check.json certified profile ' + String(c.run.judge_profile) + ', expected ' + profile);
  }
  const wantJudges = [...new Set(need.models.map(m => judgeFor(m, profile)))];
  const checkedJudges = c.judges && typeof c.judges === 'object' ? Object.keys(c.judges) : [];
  if ((profile !== 'legacy' || checkedJudges.length > 0) && !wantJudges.every(j => checkedJudges.includes(j))) {
    throw new LiveRecallAbort('LR_JUDGE_CHECK', 'judge-check.json certified judges [' + checkedJudges.join(', ') + '], missing counted judge(s) for profile ' + profile + ': ' + wantJudges.filter(j => !checkedJudges.includes(j)).join(', '));
  }
  if (waiver !== null && waiver !== undefined && !NOTE.test(waiver)) throw new LiveRecallAbort('LR_JUDGE_CHECK', '--judge-check-waiver takes GBEV-3\'s note id');
  if (c.passed !== true && !waiver) throw new LiveRecallAbort('LR_JUDGE_CHECK', 'the judge check did not pass; send judge-check.json to GBEV-3 before any counted call');
  return { judge_check_sha256: sha256(text), passed: c.passed === true, waiver: c.passed === true ? null : waiver!, judges: c.judges };
}

/** One ledger run's spend across every session that joined it, never another run's, and the cap it records now. */
function ledgerSpend(ledgerPath: string, runId: string) {
  const ledger = readLedger(ledgerPath);
  const entries = ledger.entries.filter(e => e.run_id === runId);
  return {
    cap_usd: ledger.runs.find(r => r.run_id === runId)!.budget_usd,
    actual_usd: entries.reduce((s, e) => s + (e.actual_usd ?? e.reserved_usd), 0),
    reserved_usd: entries.reduce((s, e) => s + e.reserved_usd, 0),
    charged_reservations: entries.filter(e => e.status !== 'reconciled').length,
    requests: entries.length,
  };
}

/** cap-stop.json: the refusal, the cap the ledger run records and the run directory's spend across all its sessions. */
function writeCapStop(dir: string, paid: Paid, refusal: Error) {
  const s = ledgerSpend(paid.ledgerPath, paid.run.runId);
  writeJson(paths(dir).capStop, { at: new Date().toISOString(), message: refusal.message, cap_usd: s.cap_usd, actual_usd: s.actual_usd, reserved_usd: s.reserved_usd, charged_reservations: s.charged_reservations });
  return s;
}

/**
 * Lift an outstanding cap stop once GBEV-3 extends the cap: with an extension id and a --budget-usd above the cap the stop
 * recorded, raise the ledger run's budget through the ledger (setRunBudget refuses a cap above the program cap), record
 * the extension and the stop it supersedes in run.json, and remove cap-stop.json. Without both it stops with LR_CAP_STOP.
 */
function extendCap(dir: string, paid: Paid, windowNote: string | null, say: (line: string) => void): void {
  const p = paths(dir);
  const run = readRun(dir);
  const stop = JSON.parse(readFileSync(p.capStop, 'utf8'));
  const from: number = stop.cap_usd ?? run.budget.cap_usd;
  if (!windowNote || !(paid.capUsd > from)) throw new LiveRecallAbort('LR_CAP_STOP', 'this run directory is paused at its $' + from.toFixed(2) + ' cap; continuing needs --window-note <extension id> and a --budget-usd above it');
  let to: number;
  try { to = setRunBudget({ ledgerPath: paid.ledgerPath, runId: paid.run.runId, budgetUsd: paid.capUsd }).budget_usd; } catch (e) { throw new LiveRecallAbort('LR_CAP_STOP', (e as Error).message); }
  run.budget.cap_usd = to;
  run.budget.extensions = [...(run.budget.extensions ?? []), { from_usd: from, to_usd: to, window_note: windowNote, at: new Date().toISOString(), cap_stop: stop }];
  writeJson(p.run, run);
  rmSync(p.capStop);
  say('cap extended from $' + from.toFixed(2) + ' to $' + to.toFixed(2) + ' under ' + windowNote + '; run.json records it and the cap stop it lifts');
}

export type RunResult = 'complete' | 'incomplete' | 'cap_stop';

interface RunSession {
  releaseRunLock: (() => void) | null;
  refusals: ReturnType<typeof watchRefusals> | null;
  brain: Brain | null;
  exported: ExportHandle | null;
  grepFileIndex: ReturnType<typeof indexConfinedFiles> | undefined;
  trackedExportDirs: string[];
  runWritten: boolean;
  previousForCleanup: Pick<RunFile, 'export_dirs'> | null;
}

function emptyRunSession(): RunSession {
  return {
    releaseRunLock: null,
    refusals: null,
    brain: null,
    exported: null,
    grepFileIndex: undefined,
    trackedExportDirs: [],
    runWritten: false,
    previousForCleanup: null,
  };
}

async function closeRunSessionResources(dir: string, session: RunSession, runErr: unknown): Promise<void> {
  const p = paths(dir);
  let cleanupErr: unknown = null;
  try {
    if (session.exported) {
      let currentDeleted = false;
      try {
        currentDeleted = session.exported.cleanup();
      } catch (ce) {
        cleanupErr = ce;
      }
      const { allDeleted } = reconcileTrackedExportDirs(dir, session.previousForCleanup, false);
      const deleted = currentDeleted && allDeleted;
      if (session.runWritten && existsSync(p.run)) {
        const latest = readRun(dir);
        latest.export_deleted = deleted;
        latest.custody.export_deleted = deleted;
        latest.export_dirs = readTrackedExportDirs(dir, session.previousForCleanup);
        writeJson(p.run, latest);
      }
      session.exported = null;
      session.grepFileIndex = undefined;
    }
  } finally {
    try {
      session.refusals?.restore();
      session.refusals = null;
    } finally {
      const brain = session.brain;
      session.brain = null;
      if (brain) await brain.close();
    }
  }
  if (cleanupErr) {
    if (runErr !== null) {
      const origMsg = runErr instanceof Error ? runErr.message : String(runErr);
      const cleanMsg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      const combined = new LiveRecallAbort(
        'LR_EXPORT_CLEANUP',
        'failed to clean up export directory (' + cleanMsg + ') after run error: ' + origMsg,
      );
      (combined as Error & { cause?: unknown }).cause = runErr;
      throw combined;
    }
    throw cleanupErr;
  }
}

/** One counted run or fixture smoke: answers, judges and the scorecard. The caller owns the paid-request guard. */
export async function runTaskSet(o: RunOptions, say: (line: string) => void, sharedSession?: RunSession): Promise<{ result: RunResult; scorecard: string; markdown: string }> {
  const p = paths(o.out);
  mkdirSync(o.out, { recursive: true, mode: 0o700 });
  const ownsSession = sharedSession === undefined;
  const session = sharedSession ?? emptyRunSession();
  if (!session.releaseRunLock) session.releaseRunLock = acquireRunDirLock(o.out);
  try {
    const store = new RecordStore(p.records);
    const waivers = truncationWaivers(existsSync(p.run) ? readRun(o.out).truncation_waivers : null, o.truncationWaiver, store.calls), waived = waivedOf(waivers);
    checkTruncation(store.calls, TRUNCATION_FLOOR, waived);
    if (existsSync(p.capStop)) extendCap(o.out, o.paid, o.resume ? o.windowNote : null, say);
    if (o.resume && !o.fixture && !o.windowNote && !o.continuing) throw new LiveRecallAbort('LR_RESUME_NEEDS_WINDOW', 'a counted --resume needs --window-note');
    if (store.size > 0 && !o.resume) throw new Error('the run directory already holds records; pass --resume to continue it');
    const source = readFileSync(o.tasksPath, 'utf8');
    const parsed = parseTasks(source);
    let frozen: ReturnType<typeof freezeSummary> | null = null;
    if (!o.fixture) {
      if (!o.freezePath) throw new LiveRecallAbort('LR_FREEZE_MISMATCH', 'a counted run needs --freeze');
      frozen = JSON.parse(readFileSync(o.freezePath, 'utf8'));
      if (frozen?.schema !== FREEZE_SCHEMA || frozen.tasks_sha256 !== sha256(source)) throw new LiveRecallAbort('LR_FREEZE_MISMATCH', 'task file hash differs from the freeze');
    }
    const profile: JudgeProfile = o.judgeProfile ?? 'legacy';
    const previous = o.resume && existsSync(p.run) ? readRun(o.out) : null;
    if (previous && previous.tasks_sha256 !== sha256(source)) throw new LiveRecallAbort('LR_FREEZE_MISMATCH', 'the resumed run was made on another task file');
    if (o.r138PanelCheck && o.judgeCheckPath) throw new LiveRecallAbort('LR_JUDGE_CHECK', 'pass either --judge-check or --r138-panel-check, not both');
    if (o.r138PanelCheck && profile !== 'r138') throw new LiveRecallAbort('LR_JUDGE_CHECK', '--r138-panel-check requires --judge-profile r138');
    if (profile === 'r138' && (o.judgeCheck || (!o.fixture && !previous && !o.r138PanelCheck))) {
      throw new LiveRecallAbort('LR_JUDGE_CHECK', '--judge-profile r138 cannot use legacy 2-family judge-check; pass --r138-panel-check <note> and run eval/runner/live-recall/panel-check.ts post-run');
    }
    if (o.r138PanelCheck && !NOTE.test(o.r138PanelCheck)) throw new LiveRecallAbort('LR_JUDGE_CHECK', '--r138-panel-check takes a preregistration or window note id');
    const judgeCheckRef = o.fixture || o.judgeCheck
      ? null
      : previous?.judge_check ?? (o.r138PanelCheck
        ? { mode: 'r138-panel', passed: false, waiver: o.r138PanelCheck }
        : readJudgeCheck(o.judgeCheckPath, source, o.judgeCheckWaiver, { models: o.models, arms: o.arms, judgeProfile: profile }));
    if (!Number.isInteger(o.concurrency) || o.concurrency < 1 || o.concurrency > MAX_CONCURRENCY) throw new Error('concurrency must be an integer between 1 and ' + MAX_CONCURRENCY);
    const usesGrep = o.arms.includes('grep');
    const usesGbrainRetrieval = o.arms.some(a => a === 'B' || a === 'C' || a === 'D');
    if (usesGrep) resolveRipgrepBin(o.rgBin);
    const startedAt = new Date().toISOString();
    session.previousForCleanup = previous;
    let runErr: unknown = null;
    try {
      const brainOpenedNow = session.brain === null;
      if (brainOpenedNow) {
        session.refusals = watchRefusals();
        session.brain = await openBrain(o, session.refusals.capped);
        say('gbrain ' + o.gut.version + ', schema ' + session.brain.schemaVersion + ', barrier ' + session.brain.barrier + ', connection ' + session.brain.connection + '; read-only verified; private pages hidden from remote callers');
      }
      const brain = session.brain!;
      const refusals = session.refusals!;
      if (usesGrep && brain.reader.sourceId !== 'default') {
        throw new LiveRecallAbort('LR_NON_DEFAULT_SOURCE', 'grep arm requires source default, got ' + brain.reader.sourceId);
      }
      let candidates: Array<{ line: number; task: Task }>, summary: RunFile['task_summary'];
      if (o.fixture) {
        const { kept, dropped, reachable, gold } = await goldCheck(brain.reader, parsed);
        say('gold pages reachable from the reader\'s source: ' + reachable + ' of ' + gold);
        candidates = kept;
        summary = { submitted: parsed.length, kept_at_freeze: kept.length, dropped_unreachable: dropped, gold_missing_at_run: 0, sha_prefix: sha256(source).slice(0, 12), n_frozen: kept.length };
      } else {
        const lines = new Set(frozen!.kept_lines);
        const atFreeze = parsed.filter(t => lines.has(t.line));
        if (atFreeze.length !== frozen!.n_kept) throw new LiveRecallAbort('LR_FREEZE_MISMATCH', 'kept line count differs from the freeze');
        const { kept, dropped, reachable, gold } = await goldCheck(brain.reader, atFreeze);
        say('gold pages reachable from the reader\'s source: ' + reachable + ' of ' + gold);
        if (dropped / Math.max(1, atFreeze.length) > GOLD_MISSING_CAP) throw new LiveRecallAbort('LR_GOLD_MISSING_CAP', dropped + ' of ' + atFreeze.length + ' kept tasks lost a gold page since the freeze');
        candidates = kept;
        summary = { submitted: frozen!.n_submitted, kept_at_freeze: frozen!.n_kept, dropped_unreachable: frozen!.dropped_unreachable, gold_missing_at_run: dropped, sha_prefix: sha256(source).slice(0, 12), n_frozen: frozen!.n_kept };
      }
      let tasks = candidates.map(c => c.task);
      if (o.limit !== null) tasks = spread(tasks, o.limit);
      if (previous && o.judgeCheck) {
        const ids = new Set(tasks.map(t => t.id));
        if (!previous.kept_ids.every(id => ids.has(id))) throw new LiveRecallAbort('LR_FREEZE_MISMATCH', 'the judge check\'s tasks are not a superset of its first session\'s');
      } else if (previous) {
        const ids = new Set(previous.kept_ids);
        tasks = tasks.filter(t => ids.has(t.id));
      }
      say(summary.submitted + ' tasks submitted, ' + summary.kept_at_freeze + ' kept at the freeze, ' + summary.dropped_unreachable + ' dropped as unreachable to a remote caller, ' + summary.gold_missing_at_run + ' lost since; running ' + tasks.length);
      const pinCommit = (gbrainPin().split('#')[1] ?? 'unknown').toLowerCase();
      const hex = (v: string) => (/^[0-9a-f]{7,64}$/.test(v) ? v : 'unknown');
      const baseIdentity: Record<string, unknown> = {
        started_at: previous?.identity.started_at ?? startedAt, finished_at: null,
        runner_commit: git(['rev-parse', 'HEAD']) || 'unknown', runner_dirty: git(['status', '--porcelain', '--untracked-files=no']) !== '', harness_digest: harnessDigest(),
        gbrain_pin_version: JSON.parse(readFileSync(join(REPO_ROOT, 'node_modules/gbrain/package.json'), 'utf8')).version, gbrain_pin_commit: hex(pinCommit),
        gbrain_loaded_version: o.gut.version, gbrain_loaded_commit: o.gut.overlay?.build.commit ?? hex(pinCommit), gbrain_overlay: o.gut.overlay !== null,
        schema_version: brain.schemaVersion, engine: o.fixture ? 'pglite' : 'postgres', barrier: brain.barrier, connection: brain.connection, control: o.fixture,
        search_mode: String(brain.knobs.resolved_mode), reranker_enabled: Boolean(brain.knobs.reranker_enabled), reranker_model: String(brain.knobs.reranker_model), embedding_model: brain.embeddingModel,
        source_scope_default: brain.reader.sourceId === 'default', privacy_posture: 'remote', remote_private_pages: false,
        crag_escalation: brain.crag.escalation, crag_think: brain.crag.think, result_cache: brain.resultCache, tool_defs_digest: sha256(JSON.stringify(usesGrep ? [...brain.reader.tools, ...GREP_TOOLS] : brain.reader.tools)),
        models: o.models, arms: o.arms, forms: o.forms, judges: Object.fromEntries(o.models.map(m => [m, judgeFor(m, profile)])), second_judge_model: o.judgeCheck || profile === 'r138' ? null : 'claude-opus-5-5',
        ...(profile !== 'legacy' ? { judge_profile: profile } : {}),
        ...(o.countKeywordTimeouts ? { count_keyword_timeouts: true } : {}),
        labellers: o.judgeCheck ? [...LABELLERS] : null, label_effort: o.judgeCheck ? LABEL_EFFORT : null,
        effort: EFFORT, max_output_tokens: MAX_OUTPUT_TOKENS, max_turns: MAX_TURNS, tool_result_chars: TOOL_RESULT_CHARS, paste_pages: PASTE_PAGES, paste_chars: PASTE_CHARS,
        budget_usd: previous?.identity.budget_usd ?? o.paid.capUsd, window_note: o.windowNote, concurrency: o.concurrency, openai_store: false,
      };
      const norm = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...v].sort() : v);
      if (previous) {
        const was: Record<string, unknown> = { ...previous.identity, kept_ids: previous.kept_ids, source_id: previous.source_id };
        const now: Record<string, unknown> = { ...baseIdentity, kept_ids: tasks.map(t => t.id), source_id: brain.reader.sourceId };
        const changed = RESUME_IDENTITY.filter(k => k !== 'export_sha256' && !(o.judgeCheck && k === 'kept_ids') && norm(was[k]) !== norm(now[k]));
        if (changed.length) throw new LiveRecallAbort('LR_FREEZE_MISMATCH', 'the resume differs from the first session in ' + changed.join(', '));
      }
      if (usesGbrainRetrieval && brainOpenedNow) {
        await preflight(brain.reader);
        refusals.check();
        say('preflight passed: the public probe query ran clean through D\'s search and B\'s query tool');
      }
      if (usesGrep && !session.exported) {
        session.trackedExportDirs = readTrackedExportDirs(o.out, previous);
        // Clean up any stale run-owned export dirs left behind by a prior crashed session before creating a new one.
        if (session.trackedExportDirs.length > 0) reconcileTrackedExportDirs(o.out, previous, true);
        session.exported = await openExportedBrain({
          gut: o.gut, engine: brain.engine, sourceId: brain.reader.sourceId,
          exportRoot: o.exportRoot, maxExportBytes: o.maxExportBytes, maxDiskUsagePct: o.maxDiskUsagePct, diskUsagePct: o.diskUsagePct, diskSpace: o.diskSpace,
          deleteDir: o.deleteExportDir,
          onBeforeExport: dir => {
            session.trackedExportDirs = [...new Set([...session.trackedExportDirs, dir])];
            writeTrackedExportDirs(o.out, session.trackedExportDirs);
          },
          onSignalCleanup: () => {
            const { allDeleted } = reconcileTrackedExportDirs(o.out, session.previousForCleanup, false);
            if (session.runWritten && existsSync(p.run)) {
              const latest = readRun(o.out);
              latest.export_deleted = allDeleted;
              latest.custody.export_deleted = allDeleted;
              writeJson(p.run, latest);
            }
            session.releaseRunLock?.();
          },
        });
        session.grepFileIndex = indexConfinedFiles(session.exported.rootReal);
        say('grep export ready: ' + session.exported.stats.export_file_count + ' files, ' + session.exported.stats.export_bytes + ' bytes, sha256 ' + session.exported.stats.export_sha256.slice(0, 12) + ' (' + session.exported.stats.redacted_url_count + ' signed URL(s) redacted)');
      }
      const exported = session.exported;
      const exportFields = exported ? { export_sha256: exported.stats.export_sha256, export_file_count: exported.stats.export_file_count, export_bytes: exported.stats.export_bytes, export_deleted: false } : {};
      const run: RunFile = {
        identity: baseIdentity,
        tasks_path: resolve(o.tasksPath), tasks_sha256: sha256(source), kept_ids: tasks.map(t => t.id), source_id: brain.reader.sourceId, task_summary: summary,
        gold_page_chars_mean: await goldPageChars(brain.reader, tasks),
        custody: { readonly_verified_start: true, readonly_verified_end: null, guard_refusals: brain.counters.refusals, ...exportFields },
        ...exportFields,
        ...(session.trackedExportDirs.length > 0 ? { export_dirs: session.trackedExportDirs } : {}),
        budget: { runner: o.paid.runner, run_id: o.paid.run.runId, ledger_path: o.paid.ledgerPath, cap_usd: ledgerSpend(o.paid.ledgerPath, o.paid.run.runId).cap_usd, extensions: previous?.budget.extensions ?? [] },
        forms: o.forms, arms: o.arms, models: o.models, judge_check: judgeCheckRef,
        judge_check_steps: o.judgeCheck ? [...new Set([...(previous?.judge_check_steps ?? []), tasks.length])] : null,
        truncation_waivers: waivers,
      };
      if (previous) {
        const was: Record<string, unknown> = { ...previous.identity, kept_ids: previous.kept_ids, source_id: previous.source_id, export_sha256: previous.export_sha256 }, now: Record<string, unknown> = { ...run.identity, kept_ids: run.kept_ids, source_id: run.source_id, export_sha256: run.export_sha256 };
        const changed = RESUME_IDENTITY.filter(k => !(o.judgeCheck && k === 'kept_ids') && norm(was[k]) !== norm(now[k]));
        if (changed.length) throw new LiveRecallAbort('LR_FREEZE_MISMATCH', 'the resume differs from the first session in ' + changed.join(', '));
      }
      writeJson(p.run, run);
      session.runWritten = true;
      if (store.torn) say(store.torn + ' torn record line(s) from an interrupted write were skipped');

      const grepOptions = exported || o.rgBin
        ? { ...(o.rgBin ? { rgBin: o.rgBin } : {}), ...(session.grepFileIndex ? { cachedFiles: session.grepFileIndex } : {}) }
        : undefined;
      const ctx: EpisodeContext = { reader: brain.reader, grepRoot: exported?.dir ?? null, grepOptions, limit: limiter(), capCheck: refusals.check };
      const halt: { cap: Error | null; fatal: unknown } = { cap: null, fatal: null };
      const stopped = () => halt.cap !== null || halt.fatal !== null;
      const cell = async (form: TaskForm, task: Task, arm: TaskArm, model: string) => {
        let a = store.answers.get(episodeKey(form, task.id, arm, model));
        while (!a || (a.status === 'harness_error' && a.attempt < MAX_ATTEMPTS)) {
          if (stopped()) return;
          a = await runEpisode(ctx, task, form, arm, model, (a?.attempt ?? 0) + 1);
          await assertPrivate(o.gut, brain.engine, brain.reader);
          if (a.status === 'timed_out') store.write(a);
          if (a.status === 'degraded' || a.stages.includes(KEYWORD_TIMEOUT_STAGE)) await preflight(brain.reader).catch(e => { ctx.capCheck(); throw e; });
          if (a.status !== 'timed_out') store.write(a);
        }
        if (a.status !== 'answered') return;
        const judged = (r: JudgeRecord) => { store.write(r); checkTruncation(store.calls, TRUNCATION_FLOOR, waived); };
        if (!judgedAfter(a, store.judges.get(a.key))) judged(await judgeEpisode(ctx, task, a, judgeFor(model, profile), 'judge'));
        if (o.judgeCheck) {
          for (const l of labelOrder(model, profile)) if (!stopped() && !judgedAfter(a, store.labels.get(a.key + '|' + l))) judged(await judgeEpisode(ctx, task, a, l, 'label', LABEL_EFFORT));
        } else if (needsSecondJudge(a, profile) && !judgedAfter(a, store.judges2.get(a.key))) judged(await judgeEpisode(ctx, task, a, secondJudgeFor(model, profile)!, 'judge2'));
      };
      for (const form of FORMS.filter(f => o.forms.includes(f))) {
        let done = 0;
        await pool(tasks, o.concurrency, async task => {
          try {
            if (stopped()) return;
            await assertPrivate(o.gut, brain.engine, brain.reader);
            for (const [arm, model] of cellOrder(task.id, o.arms, o.models)) {
              if (stopped()) return;
              await cell(form, task, arm, model);
            }
          } catch (e) {
            if (isCapStop(e)) halt.cap ??= e as Error;
            else halt.fatal ??= e;
            return;
          }
          done++;
          if (done % 10 === 0 || done === tasks.length) say(form + ' pass: ' + done + '/' + tasks.length + ' tasks');
        });
        if (stopped()) break;
      }
      if (halt.cap) {
        const s = writeCapStop(o.out, o.paid, halt.cap);
        say('LR_CAP_STOP: the ledger refused a reservation; this run directory has spent $' + s.actual_usd.toFixed(2) + ' of its $' + s.cap_usd.toFixed(2) + ' cap (' + s.charged_reservations + ' requests charged at their reservation). The run is paused at its cap until GBEV-3 extends it; then continue with --resume --window-note <extension id> --budget-usd <new cap>.');
      }
      if (halt.fatal) throw halt.fatal;
      await verifyReadOnly(brain.engine);
      run.custody.readonly_verified_end = true;
      run.identity.finished_at = new Date().toISOString();
      writeJson(p.run, run);
      if (!o.judgeCheck && !halt.cap) checkTruncation(store.calls, 1, waived);
    } catch (e) {
      runErr = e;
      throw e;
    } finally {
      if (ownsSession) await closeRunSessionResources(o.out, session, runErr);
    }
    const scored = scoreRunDir(o.out);
    const result: RunResult = existsSync(p.capStop) ? 'cap_stop' : scored.complete ? 'complete' : 'incomplete';
    return { result, scorecard: scored.scorecard, markdown: scored.markdown };
  } finally {
    if (ownsSession) {
      session.releaseRunLock?.();
      session.releaseRunLock = null;
    }
  }
}

// ─── judge, audit, score ───────────────────────────────────────────────────────────────────────────────────────────

export function runTasksOf(run: RunFile): Task[] {
  const source = readFileSync(run.tasks_path, 'utf8');
  if (sha256(source) !== run.tasks_sha256) throw new LiveRecallAbort('LR_FREEZE_MISMATCH', 'the task file changed since the run');
  const byId = new Map(parseTasks(source).map(t => [t.task.id, t.task]));
  return run.kept_ids.map(id => byId.get(id)!).filter(Boolean);
}

/**
 * Judge every answered episode whose judge is missing, older than the answer, or a judge_error that did not hit the
 * output-token cap (a truncated call stays a judge error, as the preregistration says); never re-answers. A
 * failure other than a cap stop (LR_PROVIDER_REJECTED included) stops new judge calls and is thrown once the calls in
 * flight finish, so the caller never uninstalls the paid-request guard under a live call. An outstanding cap stop needs
 * an extension, as a --resume does.
 */
export async function judgeRunDir(dir: string, paid: Paid, say: (line: string) => void, windowNote: string | null = null, truncationWaiver: string | null = null): Promise<number> {
  const p = paths(dir);
  const store = new RecordStore(p.records);
  const waivers = truncationWaivers(readRun(dir).truncation_waivers, truncationWaiver, store.calls), waived = waivedOf(waivers);
  checkTruncation(store.calls, TRUNCATION_FLOOR, waived);
  if (existsSync(p.capStop)) extendCap(dir, paid, windowNote, say);
  const run = readRun(dir);
  if (truncationWaiver !== null) { run.truncation_waivers = waivers; writeJson(p.run, run); }
  const tasks = new Map(runTasksOf(run).map(t => [t.id, t]));
  const refusals = watchRefusals();
  const ctx = { limit: limiter(), capCheck: refusals.check };
  let judged = 0;
  const halt: { cap: Error | null; fatal: unknown } = { cap: null, fatal: null };
  const stopped = () => halt.cap !== null || halt.fatal !== null;
  try {
    const todo = [...store.answers.values()].filter(a => a.status === 'answered' && tasks.has(a.task));
    const write = (r: JudgeRecord) => { store.write(r); judged++; checkTruncation(store.calls, TRUNCATION_FLOOR, waived); };
    await pool(todo, TASK_CONCURRENCY, async a => {
      const task = tasks.get(a.task)!;
      try {
        for (const call of judgeCallsDue(run, store, a)) {
          if (stopped()) return;
          write(await judgeEpisode(ctx, task, a, call.judge, call.kind, call.kind === 'label' ? LABEL_EFFORT : undefined));
        }
      } catch (e) {
        if (isCapStop(e)) halt.cap ??= e as Error;
        else halt.fatal ??= e;
      }
    });
  } finally { refusals.restore(); }
  if (halt.cap) {
    const s = writeCapStop(dir, paid, halt.cap);
    say('LR_CAP_STOP during judging: this run directory has spent $' + s.actual_usd.toFixed(2) + ' of its $' + s.cap_usd.toFixed(2) + ' cap. The run is paused at its cap until GBEV-3 extends it; then judge again with --window-note <extension id> --budget-usd <new cap>.');
  }
  if (halt.fatal) throw halt.fatal;
  say(judged + ' judge calls made');
  if (!run.identity.labellers && !halt.cap) checkTruncation(store.calls, 1, waived);
  return judged;
}

/**
 * Draw the Wintermute audit: n judged answers, seeded, blind to arm and model. audit-rows.local.jsonl holds what the
 * grader reads (question, gold answer, answer, cited page snapshots); audit-key.local.json maps each row to its episode
 * and the counted judge's verdict. Both stay on the box. The grader writes one line per row, {"row": n, "correct": bool}.
 */
export function drawAudit(dir: string, n = AUDIT_ROWS): number {
  const p = paths(dir);
  const run = readRun(dir);
  const tasks = new Map(runTasksOf(run).map(t => [t.id, t]));
  const store = new RecordStore(p.records);
  const eligible = [...store.answers.values()].filter(a => a.status === 'answered' && store.judges.get(a.key)?.status === 'ok' && judgedAfter(a, store.judges.get(a.key)) && tasks.has(a.task));
  const keyed = eligible.map(a => ({ a, k: sha256(SEED + ':audit:' + a.key) })).sort((x, y) => x.k.localeCompare(y.k)).slice(0, n);
  writeFileSync(p.auditRows, keyed.map(({ a }, i) => {
    const t = tasks.get(a.task)!;
    return JSON.stringify({ row: i + 1, question: t.forms[a.form], gold_answer: t.gold_answer, answer: a.answer, cited: a.cited, pages: a.snapshots });
  }).join('\n') + '\n', { mode: 0o600 });
  writeJson(p.auditKey, keyed.map(({ a }, i) => ({ row: i + 1, key: a.key, judge_correct: store.judges.get(a.key)!.derived!.correct })));
  return keyed.length;
}

function auditAgreement(dir: string, gradesPath: string): { n: number; agree: number } {
  const key = JSON.parse(readFileSync(paths(dir).auditKey, 'utf8')) as Array<{ row: number; judge_correct: boolean }>;
  const grades = new Map<number, boolean>();
  for (const line of readFileSync(gradesPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const g = JSON.parse(line);
    if (Number.isInteger(g?.row) && typeof g?.correct === 'boolean') grades.set(g.row, g.correct);
  }
  const graded = key.filter(k => grades.has(k.row));
  return { n: graded.length, agree: graded.filter(k => grades.get(k.row) === k.judge_correct).length };
}

function ledgerUsd(budget: RunFile['budget']): number | null {
  try { return ledgerSpend(budget.ledger_path, budget.run_id).actual_usd; } catch { return null; }
}

/** Build, check and write scorecard.json and scorecard.md from the run directory alone. Re-runnable. */
export function scoreRunDir(dir: string, opts: { auditGrades?: string } = {}): { scorecard: string; markdown: string; complete: boolean } {
  const p = paths(dir);
  const run = readRun(dir);
  const tasks = runTasksOf(run);
  const { records } = loadRecords(p.records);
  const card = buildTaskScorecard({
    tasks, forms: run.forms, arms: run.arms, models: run.models, records, task_summary: run.task_summary, custody: run.custody,
    identity: { ...run.identity, final_cap_usd: run.budget.cap_usd, cap_extensions: run.budget.extensions?.length ?? 0, truncation_waivers: run.truncation_waivers ?? [] },
    stop: existsSync(p.capStop) ? 'LR_CAP_STOP' : null, ledger_usd: ledgerUsd(run.budget), audit: opts.auditGrades ? auditAgreement(dir, opts.auditGrades) : null,
    judge_check: run.judge_check ?? null,
  });
  if (run.identity.labellers) return { scorecard: '', markdown: '', complete: card.status === 'complete' };
  const json = JSON.stringify(card, null, 2) + '\n';
  const markdown = renderTaskMarkdown(card);
  checkOutbound(json, markdown, taskNeedles(tasks, records));
  const scorecard = join(dir, 'scorecard.json'), md = join(dir, 'scorecard.md');
  writeFileSync(scorecard, json);
  writeFileSync(md, markdown);
  return { scorecard, markdown: md, complete: card.status === 'complete' };
}

/**
 * judge-check.json from a judge-check run directory: the R78 numbers, the identity a counted run checks it against and
 * the cost, checked like the scorecard before it is written. Re-runnable after `tasks.ts judge` repairs a judge error.
 * n_tasks_checked counts the tasks whose every cell has its final answer and, when answered, its counted verdict and
 * both labels; a check is complete, and can pass, only when that is every planned task and no cap stop is outstanding.
 */
function buildJudgeCheck(dir: string) {
  const run = readRun(dir);
  if (!run.identity.labellers) throw new Error(dir + ' is not a judge-check run');
  const { records } = loadRecords(paths(dir).records);
  const id = run.identity;
  const roles = { answer: 0, summariser: 0, judge: 0, label: 0 };
  for (const r of records) {
    if (r.kind === 'answer') { roles.answer += r.roles.answer?.usd ?? 0; roles.summariser += r.roles.summariser?.usd ?? 0; }
    else if (r.kind === 'judge' || r.kind === 'label') roles[r.kind] += r.usd;
  }
  const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
  const steps = (run.judge_check_steps ?? [run.kept_ids.length]).map(n => {
    const ids = new Set(run.kept_ids.slice(0, n));
    const c = judgeCheck(records.filter(r => ids.has(r.key.split('|')[1]!)), run.models, profileOf(run));
    return { n_tasks: n, labels: Object.fromEntries(Object.entries(c.judges).map(([j, x]: [string, any]) => [j, { correct: x.correct.n_labelled, correct_grounded: x.correct_grounded.n_labelled }])) };
  });
  const store = new RecordStore(paths(dir).records);
  const finished = run.kept_ids.filter(task => run.forms.every(form => run.arms.every(arm => run.models.every(model => {
    const key = episodeKey(form, task, arm, model), a = store.answers.get(key);
    if (!a || (a.status === 'harness_error' && a.attempt < MAX_ATTEMPTS)) return false;
    return a.status !== 'answered' || [store.judges.get(key), ...LABELLERS.map(l => store.labels.get(key + '|' + l))].every(j => judgedAfter(a, j));
  }))));
  const stop = existsSync(paths(dir).capStop) ? 'LR_CAP_STOP' : null, complete = stop === null && finished.length === run.kept_ids.length;
  const measured = judgeCheck(records, run.models, profileOf(run));
  const check = {
    ...measured, passed: measured.passed && complete, tasks_sha256: run.tasks_sha256, n_tasks_checked: finished.length, complete, steps, stop,
    run: {
      started_at: id.started_at, finished_at: id.finished_at, runner_commit: id.runner_commit, runner_dirty: id.runner_dirty, harness_digest: id.harness_digest,
      gbrain_loaded_version: id.gbrain_loaded_version, gbrain_loaded_commit: id.gbrain_loaded_commit, schema_version: id.schema_version, control: id.control,
      effort: id.effort, judge_profile: profileOf(run), ...(id.count_keyword_timeouts ? { count_keyword_timeouts: true } : {}), labellers: id.labellers, label_effort: id.label_effort, models: id.models, arms: id.arms, truncation_waivers: run.truncation_waivers ?? [],
    },
    cost: { model_calls_usd: r4(roles.answer + roles.summariser + roles.judge + roles.label), by_role_usd: { answer: r4(roles.answer), summariser: r4(roles.summariser), judge: r4(roles.judge), label: r4(roles.label) }, ledger_usd: (u => (u === null ? null : r4(u)))(ledgerUsd(run.budget)) },
  };
  const json = JSON.stringify(check, null, 2) + '\n';
  checkOutbound(json, '', taskNeedles(runTasksOf(run), records));
  return { check, json };
}

export function writeJudgeCheck(dir: string) {
  const { check, json } = buildJudgeCheck(dir);
  writeFileSync(paths(dir).judgeCheck, json);
  return check;
}

/** True when any counted judge has fewer than JUDGE_CHECK_MIN_LABELS labels on either primary metric. */
export const labelsShort = (c: ReturnType<typeof judgeCheck>) => Object.values(c.judges).some((j: any) => j.correct.n_labelled < JUDGE_CHECK_MIN_LABELS || j.correct_grounded.n_labelled < JUDGE_CHECK_MIN_LABELS);

/**
 * The judge check with its label floor (R78): paraphrase answers on JUDGE_CHECK_TASKS frozen tasks, then, while any
 * counted judge has fewer than JUDGE_CHECK_MIN_LABELS labels on either primary metric, JUDGE_CHECK_STEP more at a time
 * up to JUDGE_CHECK_MAX_TASKS, in the same run directory and ledger run. Only the label count extends it; the pass rule
 * is applied once, to the final set, and judge-check.json lists every step. The floor is for the box's check: a fixture
 * check runs its tasks once, so the paid smoke stays inside its cap.
 */
export async function runJudgeCheck(o: RunOptions, say: (line: string) => void, floor = !o.fixture): Promise<{ result: RunResult; check: ReturnType<typeof writeJudgeCheck> }> {
  mkdirSync(o.out, { recursive: true, mode: 0o700 });
  const session = emptyRunSession();
  session.releaseRunLock = acquireRunDirLock(o.out);
  let runErr: unknown = null;
  let resourcesClosed = false;
  try {
    let n = Math.max(o.limit ?? JUDGE_CHECK_TASKS, existsSync(paths(o.out).run) ? readRun(o.out).kept_ids.length : 0);
    rmSync(paths(o.out).judgeCheck, { force: true });
    let finalResult: RunResult;
    let finalBuilt: ReturnType<typeof buildJudgeCheck>;
    for (let first = true; ; first = false) {
      const r = await runTaskSet(
        { ...o, forms: ['paraphrase'], judgeCheck: true, limit: n, resume: o.resume || !first, continuing: o.continuing || !first, truncationWaiver: first ? o.truncationWaiver : null },
        say,
        session,
      );
      const built = buildJudgeCheck(o.out);
      if (r.result !== 'complete' || !built.check.complete || !floor || !labelsShort(built.check) || n >= JUDGE_CHECK_MAX_TASKS || readRun(o.out).kept_ids.length < n) {
        finalResult = r.result;
        finalBuilt = built;
        break;
      }
      n = Math.min(n + JUDGE_CHECK_STEP, JUDGE_CHECK_MAX_TASKS);
      say('judge check: a judge has fewer than ' + JUDGE_CHECK_MIN_LABELS + ' labels on a primary metric; adding frozen tasks up to ' + n);
    }
    resourcesClosed = true;
    await closeRunSessionResources(o.out, session, null);
    writeFileSync(paths(o.out).judgeCheck, finalBuilt.json);
    return { result: finalResult, check: finalBuilt.check };
  } catch (e) {
    runErr = e;
    throw e;
  } finally {
    try {
      if (!resourcesClosed) await closeRunSessionResources(o.out, session, runErr);
    } finally {
      session.releaseRunLock?.();
      session.releaseRunLock = null;
    }
  }
}

/** The judge check as terminal lines: per counted judge and metric, labels, kappas, catches and false fails. */
function sayJudgeCheck(c: ReturnType<typeof writeJudgeCheck>, say: (line: string) => void): void {
  for (const [judge, j] of Object.entries(c.judges) as Array<[string, any]>) for (const metric of ['correct', 'correct_grounded'] as const) {
    const s = j[metric];
    say('judge check ' + judge + ' on ' + j.answer_models.join(' and ') + ', ' + metric + ': ' + (s.passed ? 'pass' : 'FAIL') + '; ' + s.n_labelled + ' labels of ' + s.n_rows + ' rows (' + s.unusable + ' unusable), labellers kappa ' + (s.labeller_kappa ?? 'n/a') + ', judge kappa ' + (s.kappa ?? 'n/a') + ', caught ' + s.caught + ' of ' + s.n_bad + ' bad, failed ' + s.false_fails + ' of ' + s.n_good + ' good');
    for (const m of j.answer_models.length > 1 ? j.answer_models : []) {
      const b = j.by_model[m][metric];
      say('  ' + m + ' rows alone: ' + b.n_labelled + ' labels, judge kappa ' + (b.kappa ?? 'n/a') + (b.n_labelled >= JUDGE_CHECK_MIN_LABELS && !((b.kappa ?? -1) >= JUDGE_CHECK_KAPPA) ? ' (under ' + JUDGE_CHECK_KAPPA + ': reported in the findings, does not gate)' : ''));
    }
  }
  if (!c.complete) say('judge check INCOMPLETE: ' + c.n_tasks_checked + ' of ' + c.steps[c.steps.length - 1]!.n_tasks + ' tasks finished' + (c.stop ? ', paused at its cap' : '') + '; it cannot pass until `tasks.ts judge-check --resume` finishes it in a window GBEV-3 grants');
  for (const [judge, byEffort] of Object.entries(c.truncation)) for (const [effort, t] of Object.entries(byEffort)) say('judge check ' + judge + ' at effort ' + effort + ': ' + t.truncated + ' of ' + t.rows + ' calls truncated at the output cap');
  say('judge check over ' + c.steps.map(s => s.n_tasks).join(', then ') + ' tasks ' + (c.passed ? 'passed' : 'NOT PASSED: send judge-check.json to GBEV-3 before any counted call') + '; model calls $' + c.cost.model_calls_usd.toFixed(4) + ' (labels $' + c.cost.by_role_usd.label.toFixed(4) + ')');
}

// ─── estimate ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Estimate {
  per_task_form_usd: number; judge_per_task_form_usd: Record<string, number>; second_judge_per_task_usd: number; paraphrase_usd: number; total_usd: number; cap_usd: number;
  judge_check_tasks: number; judge_check_labels_per_task_usd: number | null; judge_check_usd: number | null; judge_check_max_usd: number | null; judge_check_cap_usd: number;
  page_factor: Record<string, number>; passed: boolean;
}

/**
 * Project the counted cost from the smoke's measured usage per episode, and the judge check's from a fixture judge
 * check's labels. Input tokens of every role that reads pages are scaled by the ratio of the frozen gold pages' mean size
 * to the smoke's, each side capped at what that role reads of a page (B and C's summariser: a tool result; D: a pasted
 * page; the judge and the labellers: a cited page); A, C's answerer and every output stay as measured. Each judge's cost
 * is shown on its own line. The smoke must have been judged by today's judges.
 */
export function estimateCost(smoke: RunRecord[], smokePageChars: number, pageChars: number, n: number, forms: number | readonly TaskForm[], capUsd: number, models: readonly string[] = MODELS, arms: readonly TaskArm[] = ARMS, check: RunRecord[] | null = null, judgeProfile: JudgeProfile = 'legacy'): Estimate {
  const formsCount = typeof forms === 'number' ? forms : forms.length;
  const hasParaphrase = typeof forms === 'number' ? forms > 0 : forms.includes('paraphrase');
  const nonParaphraseCount = typeof forms === 'number' ? Math.max(0, forms - 1) : forms.filter(f => f !== 'paraphrase').length;
  const factor = (cap: number) => Math.max(1, Math.min(pageChars, cap) / Math.max(1, Math.min(smokePageChars, cap)));
  const f = { tool: factor(TOOL_RESULT_CHARS), paste: factor(PASTE_CHARS), judge: factor(JUDGE_PAGE_CHARS) };
  const scale = (u: Usage, k: number): Usage => ({ input: u.input * k, cache_read: u.cache_read * k, cache_write: u.cache_write * k, output: u.output, requests: u.requests });
  const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const mean = (xs: Usage[]): Usage | null => xs.length ? { input: avg(xs.map(x => x.input)), output: avg(xs.map(x => x.output)), cache_read: avg(xs.map(x => x.cache_read)), cache_write: avg(xs.map(x => x.cache_write)), requests: avg(xs.map(x => x.requests)) } : null;
  const answers = smoke.filter((r): r is AnswerRecord => r.kind === 'answer');
  const judgesOf = (records: RunRecord[], kind: JudgeRecord['kind'], keys: Set<string>, judge: string) => {
    const js = records.filter((r): r is JudgeRecord => r.kind === kind && keys.has(r.key));
    if (js.some(j => j.judge !== judge)) throw new Error('the smoke was judged by another model than ' + judge + '; run a new smoke with today\'s judges');
    return mean(js.map(r => r.usage));
  };
  const byJudge: Record<string, number> = {};
  let perTaskForm = 0, secondJudge = 0;
  for (const arm of arms) for (const model of models) {
    const rows = answers.filter(a => a.arm === arm && a.model === model);
    const keys = new Set(rows.map(a => a.key));
    const answer = mean(rows.flatMap(a => (a.roles.answer ? [a.roles.answer.usage] : [])));
    const jModel = judgeFor(model, judgeProfile);
    const judge = judgesOf(smoke, 'judge', keys, jModel);
    if (!answer || !judge) throw new Error('the smoke has no ' + (answer ? 'judged ' : '') + 'episode for arm ' + arm + ' and ' + model);
    perTaskForm += priceUsage(model, scale(answer, arm === 'B' || arm === 'grep' ? f.tool : arm === 'D' ? f.paste : 1));
    if (arm === 'C') {
      const summariser = mean(rows.flatMap(a => (a.roles.summariser ? [a.roles.summariser.usage] : [])));
      if (!summariser) throw new Error('the smoke has no summariser call for ' + model);
      perTaskForm += priceUsage(model, scale(summariser, f.tool));
    }
    const judged = priceUsage(jModel, scale(judge, arm === 'A' ? 1 : f.judge));
    perTaskForm += judged;
    byJudge[jModel] = (byJudge[jModel] ?? 0) + judged;
    const second = hasParaphrase ? secondJudgeFor(model, judgeProfile) : null;
    if (second && SECOND_JUDGE_ARMS.includes(arm)) {
      const j2 = judgesOf(smoke, 'judge2', keys, second);
      if (!j2) throw new Error('the smoke has no second-judge call for arm ' + arm);
      secondJudge += priceUsage(second, scale(j2, f.judge));
    }
  }
  let labels: number | null = null;
  if (check) {
    labels = 0;
    const checked = check.filter((r): r is AnswerRecord => r.kind === 'answer');
    for (const arm of arms) for (const model of models) for (const l of LABELLERS) {
      const keys = new Set(checked.filter(a => a.arm === arm && a.model === model).map(a => a.key));
      const u = judgesOf(check.filter(r => r.kind !== 'label' || r.judge === l), 'label', keys, l);
      if (!u) throw new Error('the judge-check smoke has no ' + l + ' label for arm ' + arm + ' and ' + model);
      labels += priceUsage(l, scale(u, arm === 'A' ? 1 : f.judge));
    }
  }
  const checkTasks = Math.min(JUDGE_CHECK_TASKS, n);
  const judgeCheckUsd = labels === null ? null : checkTasks * (perTaskForm + labels);
  const paraphrase = hasParaphrase ? n * (perTaskForm + secondJudge) : 0;
  const total = hasParaphrase
    ? paraphrase + (nonParaphraseCount > 0 ? n * perTaskForm * nonParaphraseCount : 0)
    : n * perTaskForm * formsCount;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    per_task_form_usd: r2(perTaskForm), judge_per_task_form_usd: Object.fromEntries(Object.entries(byJudge).map(([j, x]) => [j, r2(x)])), second_judge_per_task_usd: r2(secondJudge),
    paraphrase_usd: r2(paraphrase), total_usd: r2(total), cap_usd: capUsd,
    judge_check_tasks: checkTasks, judge_check_labels_per_task_usd: labels === null ? null : r2(labels), judge_check_usd: judgeCheckUsd === null ? null : r2(judgeCheckUsd),
    judge_check_max_usd: labels === null ? null : r2(Math.min(JUDGE_CHECK_MAX_TASKS, n) * (perTaskForm + labels)), judge_check_cap_usd: JUDGE_CHECK_CAP_USD,
    page_factor: { tool_result: r2(f.tool), paste: r2(f.paste), judge: r2(f.judge) },
    passed: paraphrase <= COST_GATE_SHARE * capUsd && total <= capUsd && (judgeCheckUsd === null || judgeCheckUsd <= JUDGE_CHECK_CAP_USD),
  };
}

// ─── CLI ───────────────────────────────────────────────────────────────────────────────────────────────────────────

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

function list<T extends string>(raw: string | undefined, all: readonly T[], name: string, defaults: readonly T[] = all, normalize?: (s: string) => string): T[] {
  if (raw === undefined) return [...defaults];
  const xs = raw.split(',').map(s => (normalize ? normalize(s.trim()) : s.trim())).filter(Boolean);
  const bad = xs.filter(x => !(all as readonly string[]).includes(x));
  if (bad.length || !xs.length) throw new Error(name + ' takes a comma list of ' + all.join(', '));
  return all.filter(a => xs.includes(a));
}

function parseJudgeProfile(raw: string | undefined): JudgeProfile {
  if (raw === undefined) return 'legacy';
  if ((JUDGE_PROFILES as readonly string[]).includes(raw)) return raw as JudgeProfile;
  throw new Error('--judge-profile takes one of ' + JUDGE_PROFILES.join(', '));
}

/** Run one command with the terminal kept to say() lines; everything else goes to the run's local log. */
async function withLog<T>(dir: string, body: (say: (line: string) => void) => Promise<T>): Promise<T | number> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { say, restore } = captureOutput(join(dir, 'gbrain.local.log'));
  try {
    return await body(say);
  } catch (error) {
    if (error instanceof LiveRecallAbort) {
      say('ABORT ' + error.code + ': ' + error.detail);
      say('fix: ' + ABORT_CODES[error.code] + ' (docs/benchmarks/live-recall/RUN-KIT.md#' + error.code.toLowerCase() + ').');
      return 3;
    }
    say('ABORT LR_INTERNAL: ' + (error instanceof Error ? error.name : 'unknown') + '; the full message is in ' + join(dir, 'gbrain.local.log') + ', which stays on this box.');
    console.error(error instanceof Error ? error.stack : String(error));
    return 4;
  } finally {
    restore();
  }
}

/** The scorecard's judge errors and invalid cells, as codes and counts for the terminal. */
function sayScorecard(path: string, say: (line: string) => void): void {
  const card = JSON.parse(readFileSync(path, 'utf8'));
  let judgeErrors = 0, invalid = 0;
  for (const form of FORMS) for (const byModel of Object.values(card.cells?.[form] ?? {}) as Array<Record<string, any>>) for (const c of Object.values(byModel)) {
    judgeErrors += c.excluded?.judge_error ?? 0;
    if (c.invalid) invalid++;
  }
  if (judgeErrors) say('LR_JUDGE_ERROR: ' + judgeErrors + ' answers have no verdict; tasks.ts judge <run dir> re-judges them without re-answering');
  if (invalid) say('LR_CELL_INVALID: ' + invalid + ' form, arm and model cells passed their error or degraded-search cap; the scorecard marks them invalid');
}

function openPaid(argv: string[], runner: string, capUsd: number): Paid {
  const options = budgetOptionsFrom(argv);
  const paid = openBudgetItem({ runner, cap_usd: capUsd }, options);
  return { ...paid, runner, capUsd, ledgerPath: options.ledgerPath };
}

export async function main(argv: string[]): Promise<number> {
  const command = argv[0];
  const fixture = argv.includes('--fixture');
  const tasksPath = fixture ? FIXTURE_TASKS : flag(argv, '--tasks');
  const databaseUrlEnv = flag(argv, '--database-url-env') ?? 'LIVE_RECALL_DATABASE_URL';
  if (command === 'check') {
    if (!tasksPath) { console.error('usage: tasks.ts check (--fixture | --tasks <file>)'); return 2; }
    try {
      const parsed = parseTasks(readFileSync(tasksPath, 'utf8'));
      console.log('live-recall: ' + parsed.length + ' tasks valid; by type ' + JSON.stringify(byType(parsed.map(t => t.task))));
      return 0;
    } catch (e) {
      if (!(e instanceof LiveRecallAbort)) throw e;
      console.error('live-recall: ABORT ' + e.code + ': ' + e.detail);
      return 3;
    }
  }
  if (command === 'freeze' || command === 'estimate') {
    const out = flag(argv, '--out');
    let estJudgeProfilePre: JudgeProfile = 'legacy';
    if (command === 'estimate') {
      try { estJudgeProfilePre = parseJudgeProfile(flag(argv, '--judge-profile')); } catch (err) {
        console.error('live-recall: ' + (err as Error).message);
        return 2;
      }
    }
    const needsSmokeCheck = estJudgeProfilePre === 'legacy';
    if (!tasksPath || (command === 'freeze' && !out) || (command === 'estimate' && (!flag(argv, '--freeze') || !flag(argv, '--smoke') || (needsSmokeCheck && !flag(argv, '--smoke-check'))))) {
      console.error('usage: tasks.ts freeze (--fixture | --tasks <file> --gbrain <checkout>@<commit>) --out <freeze.json>\n       tasks.ts estimate --tasks <file> --freeze <freeze.json> --smoke <smoke run dir> [--smoke-check <smoke judge-check dir>] [--judge-profile legacy|r138] --gbrain <checkout>@<commit> [--out <estimate.json>]');
      return 2;
    }
    return withLog(join(dirname(resolve(out ?? flag(argv, '--freeze')!)), command + '-log'), async say => {
      const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));
      const source = readFileSync(tasksPath, 'utf8');
      const parsed = parseTasks(source);
      const brain = await openBrain({ fixture, gut, databaseUrlEnv }, () => false);
      try {
        if (command === 'freeze') {
          const summary = await writeFreeze(brain.reader, source, parsed, gut, out!, say);
          if (!fixture && summary.n_kept < TARGET_TASKS) say('FREEZE UNDER ' + TARGET_TASKS + ': ' + summary.n_kept + ' kept; ask Wintermute for replacement tasks and freeze again before accepting lower power.');
          if (!fixture && summary.n_kept < MIN_TASKS) { say('FREEZE UNDER MINIMUM: ' + summary.n_kept + ' kept is under ' + MIN_TASKS + '; tell GBEV-3 before this freeze is committed or used.'); return 5; }
          return 0;
        }
        const frozen = JSON.parse(readFileSync(flag(argv, '--freeze')!, 'utf8'));
        if (frozen?.schema !== FREEZE_SCHEMA || frozen.tasks_sha256 !== sha256(source)) throw new LiveRecallAbort('LR_FREEZE_MISMATCH', 'task file hash differs from the freeze');
        const lines = new Set<number>(frozen.kept_lines);
        const kept = parsed.filter(t => lines.has(t.line)).map(t => t.task);
        let estModels: string[], estArms: TaskArm[], estForms: TaskForm[], estJudgeProfile: JudgeProfile;
        try {
          estJudgeProfile = estJudgeProfilePre;
          estModels = list(flag(argv, '--models'), SUPPORTED_MODELS, '--models', defaultModelsFor(estJudgeProfile), normalizeModelId);
          estArms = list(flag(argv, '--arms'), ALL_ARMS, '--arms', ARMS);
          estForms = list(flag(argv, '--forms'), FORMS, '--forms');
        } catch (err) {
          console.error('live-recall: ' + (err as Error).message);
          return 2;
        }
        const smokeDir = flag(argv, '--smoke')!, checkDir = flag(argv, '--smoke-check') ?? null;
        const smokeRun = readRun(smokeDir);
        const checkRecords = checkDir ? loadRecords(paths(checkDir).records).records : null;
        const e = estimateCost(loadRecords(paths(smokeDir).records).records, smokeRun.gold_page_chars_mean, await goldPageChars(brain.reader, kept), kept.length, estForms, COUNTED_CAP_USD, estModels, estArms, checkRecords, estJudgeProfile);
        if (out) writeJson(out, e);
        say('estimate: $' + e.per_task_form_usd.toFixed(2) + ' per task form, of which judges ' + Object.entries(e.judge_per_task_form_usd).map(([j, x]) => j + ' $' + x.toFixed(2)).join(', ') + ' (+$' + e.second_judge_per_task_usd.toFixed(2) + ' second judge per paraphrase task), page factors ' + JSON.stringify(e.page_factor) + '; projected paraphrase pass $' + e.paraphrase_usd.toFixed(2) + ', total $' + e.total_usd.toFixed(2) + ' against the $' + e.cap_usd + ' cap');
        say('judge check: ' + e.judge_check_tasks + ' tasks at $' + (e.judge_check_labels_per_task_usd ?? 0).toFixed(2) + ' of labels per task, projected $' + (e.judge_check_usd ?? 0).toFixed(2) + ' ($' + (e.judge_check_max_usd ?? 0).toFixed(2) + ' if the label floor adds tasks up to ' + JUDGE_CHECK_MAX_TASKS + ') against its $' + e.judge_check_cap_usd + ' cap');
        if (!e.passed) throw new LiveRecallAbort('LR_COST_GATE', 'projected paraphrase pass $' + e.paraphrase_usd.toFixed(2) + ' (gate $' + (COST_GATE_SHARE * e.cap_usd).toFixed(2) + '), total $' + e.total_usd.toFixed(2) + ' (cap $' + e.cap_usd + '), judge check $' + (e.judge_check_usd ?? 0).toFixed(2) + ' (cap $' + e.judge_check_cap_usd + ')');
        say('cost gate passed');
        return 0;
      } finally {
        await brain.close();
      }
    });
  }
  if (command === 'judge' || command === 'score' || command === 'audit') {
    const dir = argv[1] && !argv[1].startsWith('--') ? resolve(argv[1]) : null;
    if (!dir || !existsSync(paths(dir).run)) { console.error('usage: tasks.ts ' + command + ' <run dir>'); return 2; }
    if (command !== 'judge' && readRun(dir).identity.labellers) { console.error(dir + ' is a judge-check run: it writes judge-check.json through `tasks.ts judge`, never a scorecard or an audit'); return 2; }
    return withLog(dir, async say => {
      if (command === 'audit') {
        const n = drawAudit(dir, Number(flag(argv, '--n') ?? AUDIT_ROWS));
        say(n + ' audit rows in ' + paths(dir).auditRows + ' (stays on this box); grades go one per line as {"row": n, "correct": true|false}');
        return 0;
      }
      if (command === 'judge') {
        const run = readRun(dir);
        if (run.identity.labellers) rmSync(paths(dir).judgeCheck, { force: true });
        if (owesNoCalls(dir) && flag(argv, '--truncation-waiver') === undefined) {
          closeRun(run.budget.ledger_path, run.budget.run_id);
          say('nothing to judge: every answered episode is judged; ledger run ' + run.budget.run_id + ' is finished');
        } else {
          const paid = openPaid(['--budget-ledger', run.budget.ledger_path, ...argv], run.budget.runner, budgetOptionsFrom(argv).budgetUsd ?? run.budget.cap_usd);
          let finish = false;
          try {
            await judgeRunDir(dir, paid, say, flag(argv, '--window-note') ?? null, flag(argv, '--truncation-waiver') ?? null);
            finish = owesNoCalls(dir);
          } finally { paid.guard.uninstall(); paid.run.close({ finish }); }
        }
        if (run.identity.labellers) {
          const c = writeJudgeCheck(dir);
          sayJudgeCheck(c, say);
          say('send only ' + paths(dir).judgeCheck + '; everything else stays on this box');
          return c.stop ? 6 : !c.complete ? 1 : c.passed ? 0 : 7;
        }
      }
      const s = scoreRunDir(dir, { auditGrades: flag(argv, '--audit-grades') });
      sayScorecard(s.scorecard, say);
      say('scorecard (' + (s.complete ? 'complete' : 'incomplete') + '; send these two files): ' + s.scorecard + ' and ' + s.markdown);
      return command === 'judge' && existsSync(paths(dir).capStop) ? 6 : 0;
    });
  }
  const exportRoot = flag(argv, '--export-root') ?? defaultExportRoot();
  const maxExportBytes = flag(argv, '--max-export-bytes') !== undefined ? parseByteLimit(flag(argv, '--max-export-bytes')!) : DEFAULT_MAX_EXPORT_BYTES;
  const maxDiskUsagePct = flag(argv, '--max-disk-usage-pct') !== undefined ? Number(flag(argv, '--max-disk-usage-pct')) : DEFAULT_MAX_DISK_USAGE_PCT;
  if (!Number.isFinite(maxExportBytes) || maxExportBytes <= 0) { console.error('live-recall: --max-export-bytes must be a positive number of bytes'); return 2; }
  if (!Number.isFinite(maxDiskUsagePct) || maxDiskUsagePct <= 0 || maxDiskUsagePct > 100) { console.error('live-recall: --max-disk-usage-pct must be between 1 and 100'); return 2; }
  if (command === 'export-dry-run' || (command === 'run' && argv.includes('--dry-run-export'))) {
    const out = flag(argv, '--out');
    const logDir = out ? (out.endsWith('.json') ? dirname(resolve(out)) : resolve(out)) : join(REPO_ROOT, 'eval/reports/live-recall-tasks', new Date().toISOString().replace(/[:.]/g, '-') + '-export-dry-run');
    return withLog(logDir, async say => {
      const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));
      const brain = await openBrain({ fixture, gut, databaseUrlEnv }, () => false);
      try {
        if (brain.reader.sourceId !== 'default') {
          throw new LiveRecallAbort('LR_NON_DEFAULT_SOURCE', 'grep export requires source default, got ' + brain.reader.sourceId);
        }
        const stats = await exportRemoteAccessiblePages({ gut, engine: brain.engine, sourceId: brain.reader.sourceId, exportRoot, dryRun: true, maxExportBytes, maxDiskUsagePct });
        const summary = { ...stats, barrier: brain.barrier, connection: brain.connection, source_scope_default: brain.reader.sourceId === 'default', guard_refusals: brain.counters.refusals };
        if (out) writeJson(out.endsWith('.json') ? resolve(out) : join(resolve(out), 'export-dry-run.json'), summary);
        say('export dry-run: ' + stats.export_file_count + ' files, ' + stats.export_bytes + ' bytes (' + (stats.export_bytes / (1024 ** 3)).toFixed(3) + ' GiB), sha256 ' + stats.export_sha256 + ', redacted_urls ' + stats.redacted_url_count + ', disk ' + stats.disk_usage_pct.toFixed(1) + '% (projected ' + stats.projected_disk_usage_pct.toFixed(1) + '%), within_export_cap ' + stats.within_export_cap + ', within_disk_cap ' + stats.within_disk_cap);
        return stats.within_export_cap && stats.within_disk_cap ? 0 : 3;
      } finally {
        await brain.close();
      }
    });
  }
  if (command !== 'run' && command !== 'judge-check') { console.error('usage: tasks.ts check|freeze|estimate|export-dry-run|judge-check|run|judge|audit|score (see the header of this file)'); return 2; }
  const checking = command === 'judge-check';
  if (!tasksPath) { console.error('usage: tasks.ts ' + command + ' (--fixture | --tasks <file> --freeze <freeze.json> --gbrain <checkout>@<commit>' + (checking ? '' : ' --judge-check <judge-check.json>') + ') --budget-usd <dollars> --budget-ledger <ledger>'); return 2; }
  const out = resolve(flag(argv, '--out') ?? join(REPO_ROOT, 'eval/reports/live-recall-tasks', new Date().toISOString().replace(/[:.]/g, '-') + (checking ? '-judge-check' : '') + (fixture ? '-fixture' : '')));
  let models: string[], forms: TaskForm[], arms: TaskArm[], judgeProfile: JudgeProfile;
  try {
    judgeProfile = parseJudgeProfile(flag(argv, '--judge-profile'));
    models = list(flag(argv, '--models'), SUPPORTED_MODELS, '--models', defaultModelsFor(judgeProfile), normalizeModelId);
    forms = checking ? ['paraphrase'] : list(flag(argv, '--forms'), FORMS, '--forms');
    arms = list(flag(argv, '--arms'), ALL_ARMS, '--arms', ARMS);
  } catch (e) { console.error('live-recall: ' + (e as Error).message); return 2; }
  const concurrency = flag(argv, '--concurrency') !== undefined ? Number(flag(argv, '--concurrency')) : TASK_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) { console.error('live-recall: --concurrency must be an integer between 1 and ' + MAX_CONCURRENCY); return 2; }
  const missing = [...new Set([...models, ...models.map(m => judgeFor(m, judgeProfile)), ...(checking ? LABELLERS : [])].map(m => KEY_ENV[provider(m)]))].filter(k => !process.env[k]);
  if (missing.length) { console.error('live-recall: set ' + missing.join(', ') + ' (test -n only; never print them)'); return 2; }
  const capUsd = fixture ? SMOKE_CAP_USD : checking ? JUDGE_CHECK_CAP_USD : COUNTED_CAP_USD;
  const budgetUsd = budgetOptionsFrom(argv).budgetUsd;
  const prior = existsSync(paths(out).run) ? readRun(out).budget : null;
  const extending = argv.includes('--resume') && existsSync(paths(out).capStop);
  if (budgetUsd === null || (budgetUsd > Math.max(capUsd, prior?.cap_usd ?? 0) && !extending)) { console.error('live-recall: pass --budget-usd at most ' + capUsd + ' (the ' + (fixture ? 'smoke' : 'counted') + ' starting cap; only a --resume that extends a cap stop goes higher) and --budget-ledger'); return 2; }
  return withLog(out, async say => {
    process.env.GBRAIN_AUDIT_DIR = out;
    const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));
    const paid = openPaid(prior ? ['--budget-ledger', prior.ledger_path, ...argv] : argv, ledgerRunner(out, fixture, checking), budgetUsd);
    let finish = false;
    try {
      const opts: RunOptions = {
        out, gut, fixture, tasksPath, freezePath: flag(argv, '--freeze') ?? null, databaseUrlEnv, forms, arms, models,
        limit: flag(argv, '--limit') ? Number(flag(argv, '--limit')) : checking ? JUDGE_CHECK_TASKS : null, concurrency,
        resume: argv.includes('--resume'), windowNote: flag(argv, '--window-note') ?? null, paid,
        judgeProfile,
        judgeCheckPath: flag(argv, '--judge-check') ?? null, judgeCheckWaiver: flag(argv, '--judge-check-waiver') ?? null,
        r138PanelCheck: flag(argv, '--r138-panel-check') ?? null, truncationWaiver: flag(argv, '--truncation-waiver') ?? null,
        countKeywordTimeouts: argv.includes('--count-keyword-timeouts'),
        exportRoot, maxExportBytes, maxDiskUsagePct,
      };
      if (checking) {
        const { result, check } = await runJudgeCheck(opts, say);
        finish = owesNoCalls(out);
        sayJudgeCheck(check, say);
        say('send only ' + paths(out).judgeCheck + '; records, run.json and the gbrain log stay on this box');
        return result === 'cap_stop' ? 6 : result !== 'complete' || !check.complete ? 1 : check.passed ? 0 : 7;
      }
      const r = await runTaskSet(opts, say);
      finish = owesNoCalls(out);
      sayScorecard(r.scorecard, say);
      say('scorecard (' + r.result + '; send these two files): ' + r.scorecard + ' and ' + r.markdown);
      say('records, run.json and the gbrain log stay on this box: ' + out);
      return r.result === 'cap_stop' ? 6 : r.result === 'complete' ? 0 : 1;
    } finally {
      paid.guard.uninstall();
      paid.run.close({ finish });
      const s = ledgerSpend(paid.ledgerPath, paid.run.runId);
      say('ledger run ' + paid.run.runId + ', every session of this run directory: $' + s.actual_usd.toFixed(4) + ' of its $' + s.cap_usd.toFixed(2) + ' cap over ' + s.requests + ' requests');
    }
  });
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
