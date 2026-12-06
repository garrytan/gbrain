/**
 * Q1 cell runner (PLAN §4.3, §4.8 contracts 3, 7, 8, 10 and 12; preregistration
 * docs/benchmarks/2026-10-06-scoreboard-preregistration.md).
 *
 *   bun eval/runner/q1/cell.ts plan [--json] [--campaign-out <q1 campaign manifest.json>] [--with-smoke] [--sealed-cap-usd <usd>]
 *     (--with-smoke adds the paid dev smoke cells, manifest `smoke_cells`: dev conversations only, never sealed)
 *   bun eval/runner/q1/cell.ts show --cell <id> [--json]
 *   bun eval/runner/q1/cell.ts run --cell <id> [--paid --budget-run-id <id>] [--limit N] [--out <dir>] [--arms a,b]
 *     [--shard i/n] [--system-url <shim URL>] [--provider-proxy <url>] [--aggregates <file>] [--max-attempts 3]
 *     [--no-frontier] [--finish-timeout-s <default: 1.5x the cell's expected hours, at least 600>] [--probe-timeout-s 900]
 *   bun eval/runner/q1/cell.ts merge --cell <id> --from <out dir>... --out <dir>
 *
 * A cell (eval/runner/q1/cells/definitions.ts) is one system x configuration
 * x set. The runner:
 *
 *   1. ingests each conversation once as an immutable realization, id
 *      sha256(cell | conversation | attempt), with ingest timing (wall, per
 *      session write, finish wait) and write-start-to-queryable probes: the
 *      last session plus a seeded sample of 20 sessions, each timed from the
 *      start of its write to the first fixed-evidence retrieval that returns
 *      it (probes poll while later sessions are written; once /finish reports
 *      ready, a probe's next miss is final). Every conversation
 *      of the shard is ingested before any question, then
 *      `$SHOOTOUT_OUT/ingest-complete` is written so the VM snapshots the
 *      store; with SHOOTOUT_RESTORED_REALIZATION set the restored store is
 *      used and nothing is re-ingested;
 *   2. retrieves once per question per policy the arms need (fixed-evidence
 *      for component arms, vendor-default for whole-system default arms);
 *   3. derives every arm: component arms pack the system's items into the
 *      arm's budget with readerCounter over the arm's readers, one frozen
 *      context per arm and question in contexts.ndjson that every reader
 *      reads byte for byte; whole-system arms read the system's default
 *      amount, ask an answering system (file agent, agent runtime) or read
 *      the whole history where it fits the reader's window;
 *   4. reads with each reader at effort medium (plus per-reader replicates),
 *      judges every answer with the benchmark's canonical instrument
 *      (judge_replicate 0) and, where the arm says so, with the frontier
 *      judges under their own instrument ids (`<instrument>@<judge>`);
 *   5. publishes `cells/<arm cell_id>/` exactly as eval/runner/scoreboard.ts
 *      reads it: receipt.json, run-config.json (config_sha256 is its
 *      sha256), rows.ndjson, answers.ndjson, judgments.ndjson, plus
 *      readiness.ndjson for eval/runner/cost-speed.ts.
 *
 * Resume (contract 8): staging lives under `runs/<cell id>/`, one directory
 * per realization. Answers and judgments are immutable logs; a reader or
 * judge call that already has a record is never repeated. Work that needs the
 * system's store (a retrieval, an agent answer, a full-context read) runs only
 * on a realization this process ingested or restored; otherwise the old
 * realization is invalidated and the whole conversation is ingested again, so
 * a conversation is never partly re-ingested and no arm mixes realizations.
 * Packed answers and judgments resume from staged retrievals without the
 * store. Row attempts are appended to `attempts.ndjson` every 20 questions
 * (the VM checkpoints on that count) and the published files are rewritten
 * at every flush.
 *
 * Metering (with a lease proxy, SHOOTOUT_PROXY or --provider-proxy): provider
 * keys become SHOOTOUT_CELL_TOKEN (or a dummy), the system's calls run on its
 * slot with proxy phases `commit` (each /ingest), `background` (last ingest
 * to finish ready) and `query` (retrieval); outside those calls the slot stays
 * bound to the background tail of the realization whose namespace the cell
 * last touched (`tail:<realization>`, phase `background`), so late background
 * work after /finish lands in the receipt's `background_tail` spend, never in
 * retrieval and never unattributed; readers run on the `harness` slot,
 * answering baselines' agent loops (file agent) on the `agent` slot and judges
 * on the `judge` slot, so each has its own output cap and spend line. Without a proxy the run needs `--paid --budget-run-id`
 * (eval/runner/paid-arm.ts) and the budget ledger guards every call.
 *
 * Custody (contract 10): a cell whose split is sealed (or all, on a benchmark
 * with sealed conversations) needs GBRAIN_EVALS_CUSTODY_LOG and an output
 * directory outside the repository, as eval/runner/memory-qa/sealed-profile.ts
 * enforces; the opening is logged before the corpus loads, and `--aggregates`
 * writes the only file that may land inside the repository (allowlisted
 * counts, means and timings).
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { budgetOptionsFrom, startPaidRun } from '../budget-ledger.ts';
import { cachedOpenAIEmbedder, PG_EMBED_DIMS } from '../cat40/pg-arm.ts';
import { DecideError, renderOperatorMessage } from '../decisions/errors.ts';
import { loadSplit } from '../decisions/splits.ts';
import { ndcgAtK, percentile, recallAllAtK, recallAnyAtK } from '../metrics.ts';
import { HostingSampler, type HostingSample } from '../memory-qa/hosting-samples.ts';
import { awaitIdle, finishDrained, probePassage, probeRecord, unlabelledMeterRoutes, type Poll, type ProbeRecord as WriteProbeRecord } from '../memory-qa/cost-speed-probes.ts';
import { DEFAULT_ROUTE_CAPS, ProxyControl, upstreamTrouble, type Meter, type Phase } from '../metering-proxy.ts';
import { BG1_SET, BG1C_SET, BG1C2_SET, bg1RunClock, fromHome, bg1SealedSet, bg1UnitConversations, bg1WorldEnd, loadCorpus, readBg1Manifest, readRs1Manifest, rs1UnitConversations, type Bg1Manifest, type Corpus, type MemoryQuestion, type Rs1Manifest, type Session } from '../memory-qa/corpus.ts';
import { ContextStore } from '../memory-qa/arms.ts';
import { instrumentFor, type Instrument } from '../memory-qa/instruments.ts';
import { DEFAULT_MAX_ATTEMPTS, OUTCOMES, type Outcome } from '../memory-qa/outcomes.ts';
import { ChatClient, chatWithReceipts, isCompatModel, judgeAnswer, READER_TEMPLATE, TRUNCATED_FINISHES, type ChatLike } from '../memory-qa/qa-v2.ts';
import { qaCacheRoot as sharedQaCacheRoot } from '../memory-qa/qa-cache.ts';
import { answerId, answerRecord, judgmentKey, readerAttempts, readRecords, RecordLog, sha256, WEEKLY_CELLS_ENV, WEEKLY_CELLS_SHA256_ENV, WEEKLY_RUN_ENV, WEEKLY_RUN_ID, type AnswerPayload, type AnswerRecord, type JudgmentRecord, type Q1Row, type ReaderAttempt, type WeeklyRunStamp } from '../memory-qa/records.ts';
import { failureRow, hashEmbed, landingRead, readinessProbe, selectQuestions } from '../memory-qa/run-systems.ts';
import { checkSealedDestinations, sealedPaths } from '../memory-qa/sealed-profile.ts';
import { ledgerCaps, PaidArmRefusal, requirePaidArm, requireRs1Window, WindowRefusal } from '../paid-arm.ts';
import { COMPAT_PROVIDERS, JUDGE_PROVIDERS, compatMayHaveBilled } from '../providers/openai-compatible.ts';
import { withoutDefaultN } from '../providers/openai-default-params.ts';
import { appendAccessLog, sha256File } from '../sealed-confirmation-lib.ts';
import { DEFAULT_ROUTE_CLASSES, EXECUTES, Q1_CAMPAIGN_ID, type CampaignManifest as Q1Campaign, type CellSpec } from '../shootout-cell.ts';
import { AgentRuntimeSystem } from '../systems/agent-runtime.ts';
import { answerFullContext, FullContextSystem, NoMemorySystem, PlainHybridSystem, type FitTokenizer } from '../systems/baselines.ts';
import { FILE_AGENT_SYSTEM, FileAgentSystem, type AnsweringSystem } from '../systems/file-agent.ts';
import { gbrainSpecFrom, productIdentityFor, resolveGbrainUnderTest } from '../gbrain-under-test.ts';
import { GBRAIN_AGENT_F6_SYSTEM, GBRAIN_AGENT_SYSTEM, GbrainAgentSystem, sessionsDigest } from '../systems/gbrain-agent.ts';
import { HttpMemorySystem } from '../systems/http.ts';
import { encodingCount, NATIVE_READER_TEMPLATE, packContext, readerCounter, readerTokenizer, RENDERER_VERSION, strictSources, validateSources, type PackCounter, type PackedContext } from '../systems/render-v2.ts';
import { Sanitizer, SanitizerLeakError, type IngestStep } from '../systems/sanitize.ts';
import { answerModes, passiveUnsupported, policyKnobs, type CapabilityRecord, type Item, type MemorySystem, type OwnAnswerSystem, type RetrievalPolicy, type SessionInput, type OwnAnswer } from '../systems/types.ts';
import { ALL_SETS, CELL_VM_MAX_HOURS, cellVmHours, definitionProblems, weeklyUnitWorlds, estimateCell, F6_ASSUMPTIONS, frontierJudgesFor, launchPrefix, loadManifest, MANIFEST_PATH, pinnedJudgeRouteCaps, policyKey, shimLaunch, type ArmDefinition, type CellDefinition, type JudgeSettings, type Manifest, type RetrievalIdentity, type Selection } from './cells/definitions.ts';
import { F6_MANIFEST_PATH, loadF6Manifest } from './cells/f6.ts';
import { loadRS1Manifest, stage1OverCap, type RS1Manifest } from './cells/rs1.ts';
import { loadBN10Manifest } from './cells/bn10.ts';
import { bg1Stage1OverCap, listPrice, loadBG1Manifest, type BG1Manifest } from './cells/bg1.ts';
import { BG1C_MANIFEST_PATH, type BG1CManifest } from './cells/bg1c.ts';
import { buildBG1C2Manifest, type BG1C2Manifest } from './cells/bg1c2.ts';
import { CS1_CAMPAIGN, loadCS1Manifest } from './cells/cs1.ts';
import { BG1C_BLOCK_IDS, BG1C2_BLOCK_IDS, CS1_BLOCK_IDS, isWindowedBenchmark, OWN_BUNDLE_CONFIGS, WEEKLY_PILOT_BLOCK_IDS } from './cells/definitions.ts';
import { buildWeeklyPilotManifest, WEEKLY_PILOT_COUNTED, WEEKLY_PILOT_GBRAIN_ENV, WEEKLY_PILOT_LENGTH_ENV, weeklyPilotBuild, weeklyPilotLength, type WeeklyLineRereadPlan, type WeeklyPilotManifest } from './cells/weekly-line.ts';
import { BG1_DEV_ALIAS_CONVERSATIONS, BG1_DEV_CONVERSATIONS, BG1_DEV_LONG_CONVERSATIONS, BGW_CAMPAIGN } from '../memory-qa/bg1-names.ts';
import { ledgerCaps as bg1LedgerCaps, requireRs1Window as requireBg1Window, WindowRefusal as Bg1WindowRefusal } from '../paid-arm.ts';
import { exitCodeOf, refuse, renderMessage, ScoreboardError, type ScoreboardMessage } from './scoreboard-errors.ts';
import type { UsageReceipt } from '../usage-receipt.ts';
import { answerUsage, normalizeUsage, readerConvention } from './usage.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
export const RUN_CONFIG_SCHEMA = 'gbrain-evals/q1-run-config/v1';
export const CELL_RECEIPT_SCHEMA = 'gbrain-evals/q1-cell-receipt/v1';
export const ROW_FLUSH_EVERY = 20;
const FRONT = ['bun', 'eval/runner/q1/cell.ts'];
/** Outcomes a resume never retries (eval/runner/memory-qa/outcomes.ts); every other outcome retries up to the attempt limit. */
const FINAL: ReadonlySet<Outcome> = new Set(['scored', 'unsupported', 'ingest_degraded', 'turn_cap', 'context_overflow', 'does_not_fit']);
export const JUDGED: ReadonlySet<Outcome> = new Set(['scored', 'ingest_degraded']);
const READER_MAX_TOKENS = 2048;
/**
 * The output limit a packed or full-context reader is sent: READER_MAX_TOKENS, raised to an OpenAI-compatible model's
 * output floor as compatRequest raises it (16,000 for particle-1, the lease proxy's `reader@particle:particle-1` cap).
 */
export function readerMaxTokens(reader: string): number {
  if (!isCompatModel(reader)) return READER_MAX_TOKENS;
  const at = reader.indexOf(':');
  const models = COMPAT_PROVIDERS[reader.slice(0, at)].models;
  return Object.hasOwn(models, reader.slice(at + 1)) ? Math.max(READER_MAX_TOKENS, models[reader.slice(at + 1)].output_floor) : READER_MAX_TOKENS;
}

const kindsSet = () => new Set((JSON.parse(readFileSync(join(REPO_ROOT, 'eval/systems/kinds.json'), 'utf8')) as { kinds: Array<{ id: string }> }).kinds.map(k => k.id));
const rel = (p: string) => relative(REPO_ROOT, p) || '.';
const writeAtomic = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(`${path}.tmp`, text); renameSync(`${path}.tmp`, path); };
const readLines = <T>(path: string): T[] => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(l => l.trim()).flatMap(l => { try { return [JSON.parse(l) as T]; } catch { return []; } }) : [];
/** Why the system called its own answer a harness failure, from the error code and reason it returned (A23: 237 think answers recorded none). */
const invalidReason = (a: OwnAnswer) => {
  const r = (a.raw ?? {}) as { error_code?: unknown; synthesis_status?: unknown; raw?: { reason?: unknown; message?: unknown } };
  const parts = [r.error_code ? `error_code ${r.error_code}` : r.synthesis_status && `synthesis_status ${r.synthesis_status}`, r.raw?.reason && `reason ${r.raw.reason}`, r.raw?.message && String(r.raw.message).slice(0, 200)].filter(Boolean);
  return `the system classified its answer path as a harness failure${parts.length ? `: ${parts.join('; ')}` : ' and named no reason'}`;
};
const hashKey = (seed: string, id: string) => createHash('sha256').update(`${seed}\u0000${id}`).digest('hex');
const pct = (xs: number[], p: number) => xs.length ? Math.round(percentile(xs, p) * 10) / 10 : null;

// ─── Identity ────────────────────────────────────────────────────────

export const realizationId = (cellId: string, conversation: string, attempt: number) => sha256(`${cellId}|${conversation}|${attempt}`);
export const frontierInstrumentId = (instrument: string, judge: string) => `${instrument}@${judge}`;
export const contextKey = (realization: string, questionId: string, armId: string) => `${realization}|${questionId}|${armId}`;

/**
 * The judgments an answer needs before it counts as judged: the canonical judge's, and on a per-reader frontier arm
 * (RS1) its reader's frontier judge's as well, sent at the arm's pinned settings, so completeness, resume and the
 * receipt count a missing frontier judgment as unjudged there. Q1 and F6 arms need the canonical judgment alone. A
 * cell with descriptive_view false (BG1-C, the SOTA dev and leader cells) has no canonical view, so its answers need
 * their gating judge's alone.
 */
export function requiredJudges(arm: Pick<ArmDefinition, 'frontier'>, a: { reader: string; replicate: number }, instrument: Pick<Instrument, 'id' | 'canonical_judge'>, def: Pick<CellDefinition, 'descriptive_view'> = {}): RequiredJudge[] {
  const perReader = arm.frontier?.per_reader === true;
  const out: RequiredJudge[] = def.descriptive_view === false ? [] : [{ judge: instrument.canonical_judge, instrument_id: instrument.id, ...(perReader ? { view: 'descriptive' as const } : {}) }];
  if (perReader && a.replicate === 0) for (const j of frontierJudgesFor(arm, a.reader)) out.push({ judge: j, instrument_id: frontierInstrumentId(instrument.id, j), view: 'gating', ...(arm.frontier!.settings ? { settings: arm.frontier!.settings } : {}) });
  return out;
}
/** One judgment an answer needs; on a per-reader arm (RS1) it names its view, and the gating judge its pinned settings. */
export interface RequiredJudge { judge: string; instrument_id: string; settings?: JudgeSettings; view?: 'gating' | 'descriptive' }

/** RS1: this launch unit's conversations from the custodian's kept list (corpus.ts rs1UnitConversations); the shard must be one of the cell's units. */
export function keptUnit(def: Pick<CellDefinition, 'id' | 'shards' | 'kept_units'>, shard: { index: number; count: number }, manifest: Rs1Manifest = readRs1Manifest().manifest): string[] {
  if (shard.count !== def.shards) throw refuse(usage(`${def.id} runs as ${def.shards} launch units of ${def.kept_units} kept conversations; --shard must be i/${def.shards}`));
  return rs1UnitConversations(manifest, shard.index, def.kept_units!);
}
/** BG1 and BG1-C: this launch unit's worlds from the custodian's kept list of the cell's set (corpus.ts bg1UnitConversations); the shard must be one of the cell's units. */
export function bg1KeptUnit(def: Pick<CellDefinition, 'id' | 'shards' | 'kept_units' | 'benchmark'>, shard: { index: number; count: number }, manifest: Bg1Manifest = readBg1Manifest(undefined, bg1SealedSet(def.benchmark)).manifest): string[] {
  if (shard.count !== def.shards) throw refuse(usage(`${def.id} runs as ${def.shards} launch units of ${def.kept_units} kept worlds; --shard must be i/${def.shards}`));
  return bg1UnitConversations(manifest, shard.index, def.kept_units!, bg1SealedSet(def.benchmark));
}

// ─── Selection ───────────────────────────────────────────────────────

/** Round-robin over strata, each stratum in sha256(seed, id) order, until `limit`. */
function roundRobin(strata: Map<string, MemoryQuestion[]>, limit: number, seed: string): MemoryQuestion[] {
  for (const list of strata.values()) list.sort((a, b) => (hashKey(seed, a.id) < hashKey(seed, b.id) ? -1 : 1));
  const keys = [...strata.keys()].sort();
  const out: MemoryQuestion[] = [];
  for (let round = 0; out.length < limit; round++) {
    let added = false;
    for (const k of keys) { const q = strata.get(k)![round]; if (q && out.length < limit) { out.push(q); added = true; } }
    if (!added) break;
  }
  return out;
}

const groupBy = (qs: readonly MemoryQuestion[], key: (q: MemoryQuestion) => string) => { const m = new Map<string, MemoryQuestion[]>(); for (const q of qs) m.set(key(q), [...(m.get(key(q)) ?? []), q]); return m; };

/** The questions a selection recipe picks, in a deterministic order (conversation, then id). */
export function selectCellQuestions(questions: readonly MemoryQuestion[], sel: Selection): MemoryQuestion[] {
  const order = (qs: MemoryQuestion[]) => [...qs].sort((a, b) => (a.conversation === b.conversation ? (a.id < b.id ? -1 : 1) : a.conversation < b.conversation ? -1 : 1));
  if (sel.kind === 'all') return order([...questions]);
  if (sel.kind === 'ids') {
    const named = questions.filter(q => sel.ids.includes(q.id));
    if (named.length !== new Set(sel.ids).size) throw refuse({ code: 'USAGE', message: `the selection names ${new Set(sel.ids).size} question ids, and only ${named.length} are in the loaded split`,
      why: 'an ids selection names the exact questions a cell runs, so a missing one means the corpus is not the one the cell was defined on', fix: { next: 'report', user_message: 'check the cell\'s benchmark, split and only_conversations against its ids' } });
    return order(named);
  }
  if (sel.kind === 'shootout-slice') return order(selectQuestions([...questions], sel.limit, sel.seed));
  if (sel.kind === 'per-conversation') return order([...groupBy(questions, q => q.conversation).values()].flatMap(qs => roundRobin(groupBy(qs, q => q.category), sel.per_conversation, sel.seed)));
  const floor: MemoryQuestion[] = [];
  for (const [cat, n] of Object.entries(sel.min ?? {})) floor.push(...roundRobin(groupBy(questions.filter(q => q.category === cat), q => q.conversation), n, sel.seed));
  const taken = new Set(floor.map(q => q.id));
  const rest = questions.filter(q => !taken.has(q.id));
  const strata = sel.stratify === 'category' ? groupBy(rest, q => q.category) : groupBy(rest, q => `${q.conversation}\u0000${q.category}`);
  if (sel.stratify === 'conversation-category') {
    const byConv = groupBy(rest, q => q.conversation);
    const convs = [...byConv.keys()].sort();
    const per = new Map(convs.map(c => [c, roundRobin(groupBy(byConv.get(c)!, q => q.category), Infinity, sel.seed)]));
    const out: MemoryQuestion[] = [];
    for (let round = 0; out.length < sel.limit - floor.length; round++) {
      let added = false;
      for (const c of convs) { const q = per.get(c)![round]; if (q && out.length < sel.limit - floor.length) { out.push(q); added = true; } }
      if (!added) break;
    }
    return order([...floor, ...out]);
  }
  return order([...floor, ...roundRobin(strata, sel.limit - floor.length, sel.seed)]);
}

/** The conversations a split admits for a benchmark: `all` is dev and sealed together; LongMemEval-M and fixtures have no split file. bg1-dev's dev also admits the weekly line's three long and three alias public dev worlds, which only a cell naming them in only_conversations loads (devOnly). */
const BG1_DEV_WEEKLY_WORLDS: readonly string[] = [...BG1_DEV_LONG_CONVERSATIONS, ...BG1_DEV_ALIAS_CONVERSATIONS];
export function splitConversations(benchmark: string, split: CellDefinition['split'], corpus: Corpus): Set<string> {
  if (benchmark === 'lme-m' || benchmark === 'fixture' || corpus.benchmark === 'fixture') return new Set(corpus.conversations.map(c => c.id));
  const s = loadSplit(benchmark);
  const dev = benchmark === 'bg1-dev' ? [...s.dev, ...BG1_DEV_WEEKLY_WORLDS] : s.dev;
  return new Set(split === 'dev' ? dev : split === 'sealed' ? s.sealed : [...dev, ...s.sealed]);
}

/** A dev cell's conversations, so the loader never reads a sealed conversation's file (BEAM) or keeps it (LoCoMo), and a bg1-dev cell naming a world outside stage 1's three (an extra, a long or an alias dev world) loads the worlds it names rather than those three; null loads everything. */
export function devOnly(def: Pick<CellDefinition, 'benchmark' | 'split' | 'only_conversations'>): Set<string> | null {
  if (def.benchmark === 'bg1-dev' && def.only_conversations?.some(c => !BG1_DEV_CONVERSATIONS.includes(c))) return new Set(def.only_conversations);
  if (def.split !== 'dev' || !(def.benchmark === 'locomo' || def.benchmark.startsWith('beam-'))) return null;
  const dev = loadSplit(def.benchmark).dev;
  const outside = (def.only_conversations ?? []).filter(c => !dev.includes(c));
  if (outside.length) throw refuse({ code: 'USAGE', message: `only_conversations names ${outside.join(', ')}, which ${outside.length > 1 ? 'are' : 'is'} not in ${def.benchmark}'s dev split`,
    why: 'a dev cell runs dev conversations only (eval/decisions/splits)', fix: { next: 'run', argv: ['bun', 'eval/runner/q1/cells/definitions.ts'] } });
  return new Set(def.only_conversations ?? dev);
}

/**
 * How long ingest waits for a system's background work (/finish) by default: 1.5 times the cell's expected hours (its
 * timeout's margin), at least ten
 * minutes. A queued system drains for hours at scale (the extract-first server's recipe /finish took 185 minutes on the
 * shootout's LoCoMo), and questions that start before it drains read a half-built store.
 */
export const finishTimeoutFor = (def: Pick<CellDefinition, 'expected_hours'>) => Math.max(600, Math.round(def.expected_hours * 1.5 * 3600));

/**
 * The weekly-line run every record of a weekly cell (one with a `week`) is stamped with: the run id in WEEKLY_RUN_ENV, which
 * must be a run of the cell's own week. Refuses a weekly cell without it before anything runs; undefined for every other cell.
 */
export function weeklyRunStamp(def: Pick<CellDefinition, 'id' | 'week'>, env: Record<string, string | undefined>): WeeklyRunStamp | undefined {
  if (!def.week) return undefined;
  const run_id = env[WEEKLY_RUN_ENV];
  if (!run_id || !WEEKLY_RUN_ID.test(run_id) || run_id.slice(3, 13) !== def.week.launch) {
    throw refuse({ code: 'PREFLIGHT_FAILED', message: `${def.id} is a weekly-line cell of week ${def.week.launch}, so it runs only under one of that week's run ids in ${WEEKLY_RUN_ENV} (wl-${def.week.launch}-<12 hex>)`,
      why: "the weekly line's aggregates score only records stamped with the week's run, so a record written without it could never be counted",
      fix: { next: 'ask_user', user_message: `launch the weekly cells through the weekly runner's unit order, which names the run id (${WEEKLY_RUN_ENV})` } });
  }
  return { run_id, week: def.week.launch };
}

/**
 * A weekly-line cell's worlds (#619 OV3): exactly its week's (def.week.worlds), never the rest of its Set W batch. Refuses
 * before any corpus is read when the environment names another batch (GBRAIN_EVALS_BGW_BATCH), another unit scope
 * (GBRAIN_EVALS_BGW_UNIT) or another world end (GBRAIN_EVALS_BG1_WORLD_END) than the week's; null for any other cell. A
 * cell split across VMs (`shard` one of its launch units) also takes the unit scope of that unit's worlds alone, which is
 * all its VM is pushed.
 */
export function weekScope(def: Pick<CellDefinition, 'id' | 'week' | 'shards' | 'kept_units'>, env: Record<string, string | undefined>, shard?: { index: number; count: number }): string[] | null {
  if (!def.week) return null;
  const w = def.week, worlds = [...w.worlds].sort().join(',');
  const unit = shard && def.shards > 1 ? weeklyShardWorlds(def, shard).sort().join(',') : null;
  const want: Record<string, string> = { GBRAIN_EVALS_BGW_BATCH: w.batch, GBRAIN_EVALS_BGW_UNIT: worlds, GBRAIN_EVALS_BG1_WORLD_END: w.world_end };
  const held = (k: string) => k === 'GBRAIN_EVALS_BGW_UNIT' ? env[k]!.split(',').map(s => s.trim()).filter(Boolean).sort().join(',') : env[k];
  const off = Object.keys(want).filter(k => env[k] !== undefined && held(k) !== want[k] && !(k === 'GBRAIN_EVALS_BGW_UNIT' && held(k) === unit));
  if (off.length) throw refuse({ code: 'PREFLIGHT_FAILED', message: `${def.id} runs week ${w.launch} (batch ${w.batch}, worlds ${worlds}${unit ? `, this launch unit ${unit}` : ''}, world end ${w.world_end}), and ${off.map(k => `${k} is ${env[k]}`).join(', ')}`,
    why: "a weekly cell reads only its own week's worlds, from its batch, at its week's world end", fix: { next: 'ask_user', user_message: "launch the weekly cells through the weekly runner's unit order, which names the week's batch, worlds and world end" } });
  return [...w.worlds];
}

/**
 * A weekly-line cell's corpus holds exactly its week's worlds (weekScope), or for one launch unit of a cell split across
 * VMs exactly that unit's (`unit`, weeklyUnitWorlds): none outside them and none missing.
 */
export function weekCorpusProblems(def: Pick<CellDefinition, 'id' | 'week'>, corpus: Pick<Corpus, 'conversations'>, unit?: readonly string[]): string | null {
  if (!def.week) return null;
  const held = corpus.conversations.map(c => c.id), week = unit ?? def.week.worlds;
  const outside = held.filter(id => !week.includes(id)), missing = week.filter(id => !held.includes(id));
  if (!outside.length && !missing.length) return null;
  return `${def.id}'s corpus ${outside.length ? `holds ${outside.join(', ')}, outside week ${def.week.launch}` : ''}${outside.length && missing.length ? ' and ' : ''}${missing.length ? `is missing week ${def.week.launch}'s ${missing.join(', ')}` : ''}`;
}

/**
 * A weekly-line cell's worlds for launch unit `shard` (weeklyUnitWorlds): the shard count must be the cell's own, so a
 * cell split across VMs never runs its whole week on one, and a cell that runs as one unit never runs as a part of itself.
 */
export function weeklyShardWorlds(def: Pick<CellDefinition, 'id' | 'week' | 'shards' | 'kept_units'>, shard: { index: number; count: number }): string[] {
  if (shard.count !== def.shards) throw refuse(usage(`${def.id} runs as ${def.shards} launch unit${def.shards === 1 ? '' : 's'} of its week's worlds; --shard must be i/${def.shards}`));
  return weeklyUnitWorlds(def, shard.index);
}

/**
 * The launch metadata in a run config's `cell` that a re-read's sources may differ in (GBEV-3's decision A, A6 revision):
 * Q1 wrote these into run-config.json before A24, so shards of one cell launched under A17, A23 and A24 publish different
 * bytes for the same reading. Deny by default: every other field, a new or unknown one included, must match.
 */
export const REREAD_LAUNCH_FIELDS = ['expected_hours', 'fresh_before', 'lease', 'restore_command', 'snapshot_command', 'shards'] as const;

/**
 * A run config without REREAD_LAUNCH_FIELDS, serialized as runConfigText writes it; null when the bytes are not that
 * serialization of their own JSON, so a difference in anything but those fields (whitespace included) still refuses.
 * `unitParts` also leaves out scheduled_sha256 and dataset.files, the two parts the launch units of a weekly cell split
 * across VMs freeze for their own worlds only (splitScheduleProblems checks those parts instead).
 */
export function readingConfig(text: string, unitParts = false): string | null {
  let c: { cell?: unknown; scheduled_sha256?: unknown; dataset?: unknown };
  try { c = JSON.parse(text); } catch { return null; }
  if (JSON.stringify(c, null, 2) + '\n' !== text) return null;
  if (c.cell && typeof c.cell === 'object') for (const k of REREAD_LAUNCH_FIELDS) delete (c.cell as Record<string, unknown>)[k];
  if (unitParts) { delete c.scheduled_sha256; if (c.dataset && typeof c.dataset === 'object') delete (c.dataset as Record<string, unknown>).files; }
  return JSON.stringify(c, null, 2) + '\n';
}

/**
 * Why sources are not a weekly cell's launch units, each with its own part of the week: the units' staged worlds must be
 * the cell's launch units (weeklyUnitWorlds), each once, and each unit's run config must freeze the week's `selected`
 * questions on its worlds (scheduled_sha256) and the week's dataset files for its worlds (`files`: the whole week's
 * load, its manifest and each world's files). Empty when they are, so a re-read or merge of a split cell covers the
 * week's schedule and dataset exactly.
 */
export function splitScheduleProblems(def: Pick<CellDefinition, 'id' | 'week' | 'shards' | 'kept_units'>, selected: readonly MemoryQuestion[], files: Corpus['source']['files'],
  units: ReadonlyArray<{ worlds: readonly string[]; config: string | null }>): string[] {
  const want = Array.from({ length: def.shards }, (_, i) => [...weeklyUnitWorlds(def, i)].sort().join(','));
  const got = units.map(u => [...u.worlds].sort().join(','));
  if (got.length !== want.length || want.some(w => !got.includes(w))) return [`the sources stage ${got.length} launch unit${got.length === 1 ? '' : 's'} (${got.join('; ') || 'none'}), not ${def.id}'s ${def.shards} (${want.join('; ')})`];
  const off = units.filter(u => {
    let c: { scheduled_sha256?: unknown; dataset?: { files?: unknown } };
    try { c = JSON.parse(u.config ?? ''); } catch { return true; }
    const mine = files.filter(f => !f.path.startsWith('worlds/') || u.worlds.some(w => f.path.startsWith(`worlds/${w}/`)));
    return c.scheduled_sha256 !== sha256(selected.filter(q => u.worlds.includes(q.conversation)).map(q => q.id).join('\n')) || JSON.stringify(c.dataset?.files) !== JSON.stringify(mine);
  }).length;
  return off ? [`${off} of ${def.id}'s launch units froze a schedule or dataset that is not this tree's for its worlds`] : [];
}

export function needsCustody(def: Pick<CellDefinition, 'benchmark' | 'split'>): boolean {
  if (def.split === 'dev' || def.benchmark === 'lme-m') return false;
  try { return loadSplit(def.benchmark).sealed.length > 0; } catch { return true; }
}

/**
 * Where a cell's reader and judge replies are cached. A sealed cell, a cost-and-speed cell (every read is a metered
 * call it prices, so no reply may come from another cell or run) and any run behind a keyless upstream (whose stand-in
 * replies must never answer a later paid run on the same machine) keep the cache inside the cell's own --out; other
 * cells share GBRAIN_EVALS_QA_CACHE or ~/.cache/gbrain-evals/qa-cache, in its keyless/ or paid/ folder by the run's upstream.
 */
export function qaCacheRoot(def: Pick<CellDefinition, 'block'>, out: string, env: Record<string, string | undefined>, custody: boolean, keyless: boolean): string {
  const own = custody || (CS1_BLOCK_IDS as readonly string[]).includes(def.block) || !!env.SHOOTOUT_KEYLESS_UPSTREAM;
  return own ? join(out, 'cache', 'qa') : sharedQaCacheRoot(env, keyless ? 'keyless' : 'paid');
}

/**
 * A cost-and-speed cell runs with the harness's reply and embedding caches off: each measured call goes to the provider
 * through the lease proxy, because a cache hit would be unmetered spend with a near-zero latency.
 */
/** The longest wait for a held-back probe's slot to go quiet (amendment of 2026-11-25, item 17: extract-first's drain passed 10 minutes). */
export const CS1_IDLE_MAX_MS = 20 * 60_000;

export const uncachedCell = (def: Pick<CellDefinition, 'block'>): boolean => (CS1_BLOCK_IDS as readonly string[]).includes(def.block);

/**
 * Contract 10 for a run that opens a sealed cell's conversations: GBRAIN_EVALS_CUSTODY_LOG set, `out` a custody root
 * outside the repository, and the opening logged (with `purpose`) before the corpus or any sealed staging is read.
 */
export function custodyGate(def: Pick<CellDefinition, 'id' | 'benchmark' | 'split'>, out: string, env: Record<string, string | undefined>, purpose: string): void {
  const log = env.GBRAIN_EVALS_CUSTODY_LOG;
  if (!log) throw refuse({ code: 'CUSTODY_REQUIRED', message: `cell ${def.id} opens sealed conversations (${def.benchmark}, split ${def.split}) and GBRAIN_EVALS_CUSTODY_LOG is not set`,
    why: 'sealed sets open only on the custodian\'s host, and every opening is logged before a question is read', fix: { next: 'ask_user', user_message: `ask the custodian to run ${def.id} on the custody host (decision q1-scoreboard)` } });
  try { checkSealedDestinations(sealedPaths(out, out)); }
  catch (e) { throw refuse({ code: 'SEALED_CELL_LOCAL', message: `cell ${def.id}: ${(e as Error).message}`, why: 'sealed rows, answers, contexts and caches stay inside a custody root outside the repository; only --aggregates may write inside it', fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--out', '<custody root outside the repository>'] } }); }
  appendAccessLog(log, { action: 'open', purpose, decision_id: env.GBRAIN_EVALS_DECISION_ID ?? 'q1-scoreboard', labels_sha256: 'public-split-file', run_sha256: null });
}

/** The questions a cell schedules: its split's (and only_conversations') questions under its selection, cut to `limit` when one is given. */
export function scheduledQuestions(def: CellDefinition, corpus: Corpus, limit: number | null): MemoryQuestion[] {
  const allowed = new Set([...splitConversations(def.benchmark, def.split, corpus)].filter(c => !def.only_conversations || def.only_conversations.includes(c)));
  const selected = selectCellQuestions(corpus.questions.filter(q => allowed.has(q.conversation)), def.selection);
  return limit ? selectCellQuestions(selectQuestions(selected, limit, 42), { kind: 'all' }) : selected;
}

/** Q1 never judges with an OpenAI-compatible model: particle-1 reads but never judges a counted cell (plan GST-605). */
export function refuseCompatJudges(cellId: string, judges: string[]): void {
  const compat = [...new Set(judges)].filter(isCompatModel);
  if (compat.length) throw refuse({ code: 'USAGE', message: `cell ${cellId} judges with ${compat.join(', ')}, and Q1 never judges with an OpenAI-compatible model`,
    why: 'particle-1 reads but never judges a counted cell (plan GST-605); a judge is the instrument every reader is scored by, so it stays one the preregistration names', fix: { next: 'report', user_message: `judge ${cellId} with its instrument's canonical judge, and list frontier judges from the preregistration only` } });
}

// ─── Dependencies and options ────────────────────────────────────────

export interface CellOptions {
  out: string;
  limit?: number | null;
  /** Run only these arms (by arm id). */
  arms?: string[] | null;
  shard?: { index: number; count: number };
  maxAttempts?: number;
  /** Frontier judges where the definition asks for them (default on). */
  frontier?: boolean;
  systemUrl?: string | null;
  providerProxy?: string | null;
  /** The mode verified by a window or ledger guard, if the caller already checked it. */
  keyless?: boolean;
  /** The granted paid window a windowed cell's run spends under (--paid-window, which bg1CellWindow checked), else null. */
  paidWindow?: string | null;
  /** Optional resolved gbrain-under-test override for in-process gbrain-defaults cells (defaults to --gbrain / GBRAIN_UNDER_TEST / installed node_modules/gbrain). */
  gbrain?: ReturnType<typeof resolveGbrainUnderTest>;
  /** Export verified immutable brain snapshots after clean ingest/F6 build (before Phase-2 answers) into this directory. */
  exportBrainSnapshot?: string | null;
  /** Reuse verified read-only brain snapshots from this directory instead of re-ingesting (required when def.brain_snapshot_reuse is set). */
  brainSnapshotDir?: string | null;
  /** Optional pinned snapshot_sha256 for single-conversation shard snapshot verification. */
  brainSnapshotSha256?: string | null;
  finishTimeoutS?: number;
  probeTimeoutMs?: number;
  probeIntervalMs?: number;
  /** Held-back probes: how long the slot must be quiet before a probe (default 60 s) and the longest wait for it (default 20 minutes; cost and speed's amendment of 2026-11-25, item 17). */
  idleQuietMs?: number;
  idleMaxMs?: number;
  /** Cells with an idle window: its length in place of the definition's (tests), and the hosting sample interval (default 60 s). */
  idleWindowMs?: number;
  /** A trigger run's timeout in seconds (default 7200). */
  triggerTimeoutS?: number;
  hostingIntervalMs?: number;
  /** Keyless baseline-hybrid: hash vectors instead of OpenAI embeddings. */
  embed?: 'hash' | 'real';
  /** How long questions wait for the launcher's store snapshot after ingest (default 4 hours); the snapshot stops the stack. */
  snapshotTimeoutMs?: number;
  /** Test hook: stop (as if killed) after this many questions have been processed. */
  stopAfterQuestions?: number;
  /**
   * A23: answer again every `harness_invalid` answer (or every answer with one of `reanswerOutcomes`) whose last
   * attempt was recorded before this instant (ISO 8601). Its conversation moves to a new realization (restored or
   * ingested again) that carries every other record.
   */
  reanswerInvalidBefore?: string | null;
  reanswerOutcomes?: Outcome[] | null;
  /**
   * A23: a realization ingested before this instant (ISO 8601) is never used or carried from. Its conversation is
   * ingested again on a new store and every answer, judgment and retrieval is made again (a fresh rerun).
   */
  freshBefore?: string | null;
  env?: Record<string, string | undefined>;
}

export interface CellDeps {
  corpus?: Corpus;
  system?: MemorySystem;
  reader?: ChatLike;
  judge?: ChatLike;
  /** Full-context reads: the provider fetch (a stub in keyless tests). */
  fullContextFetch?: typeof fetch;
  /** Full-context fit check tokenizer per reader (default: the reader's local encoding times its calibration). */
  fitTokenizer?: (reader: string) => FitTokenizer;
  /** RS1 kept cells: the filled manifest whose kept list names the unit's conversations (default: corpus.ts readRs1Manifest). */
  rs1Manifest?: Rs1Manifest;
  /** BG1 kept cells: the filled manifest whose kept list names the unit's worlds (default: corpus.ts readBg1Manifest). */
  bg1Manifest?: Bg1Manifest;
  /** Hosting samples (cells with hosting_samples): one reading of the stack's containers and volumes (default: the docker CLI). */
  hostingRead?: () => Promise<Pick<HostingSample, 'containers' | 'volumes'>>;
}

export interface ArmResult { cell_id: string; dir: string; status: 'complete' | 'partial' | 'invalid'; config_sha256: string; answers: number; judgments: number; rows: number; readers: string[] }
/** A shard's own share (its conversations' questions): what each arm still lacks there (A22). */
export interface ShareResult { shard: string; questions: number; complete: boolean; gaps: Array<{ cell_id: string; rows_missing: number; answers_missing: number; unjudged: number }> }
export interface CellResult { cell: string; out: string; status: 'complete' | 'partial' | 'invalid'; arms: ArmResult[]; stopped: string | null; invalid_reasons: string[]; share?: ShareResult }

// ─── Staging ─────────────────────────────────────────────────────────

export interface BrainSnapshotProvenance {
  mode: 'exported' | 'read-only-reuse';
  source_cell_id: string;
  snapshot_sha256: string;
  files_sha256: string;
  sessions_sha256: string;
  gbrain_package_sha256: string;
  pages_sha256: string;
}

interface RealizationEvent {
  realization_id: string; conversation: string; attempt: number; event: 'started' | 'ingested' | 'invalidated'; at: string;
  reason?: string; restored_from?: string; ingest?: IngestSummary; probes?: ProbeRecord[];
  /** Verified read-only brain-snapshot export or reuse provenance (in-process gbrain-defaults). */
  brain_snapshot?: BrainSnapshotProvenance;
  /** Held-back probe cells (cost and speed): the bulk-import and held-back write-to-queryable probes and the label calibration window. */
  write_probes?: WriteProbe[]; calibration?: ProbeCalibration;
  /** Held-back probe cells: the realization's opaque namespace, which names its ingest, calibration and probe meter keys. */
  ns?: string;
  /** A22: the earlier realization whose answers, judgments and final retrievals this one carries. */
  carried_from?: string; carried?: { answers: number; judgments: number; retrievals: number };
}
/** Background work a system reported still queued when its /finish returned (gbrain-defaults: pending gbrain jobs by kind); never dropped, published per realization. */
export interface BackgroundLiabilities { pending_jobs: Record<string, number> | null; oldest_pending_age_s: number | null; [k: string]: unknown }
/** gbrain-defaults' F6 build as its /finish reported it (shim.py f6_build, passes counted): whether extraction covered the brain, its problems, and under GBRAIN_F6_BUILD_PROBLEMS=record whether it passed on recorded problems only, with the last pass's counts. */
export interface F6BuildSummary { ok: boolean; problems: string[]; recorded?: boolean; last_pass?: { status: string; pages_failed: number; pages_skipped_unparsed: number; failed_reasons: Record<string, number> }; [k: string]: unknown }
export interface IngestSummary {
  sessions: number; failed_sessions: number; synthetic_times: number; messages: number; ingested_tokens: number;
  /** Held-back probe cells (cost and speed): the turns' content alone in cl100k tokens, the workload profile's basis, and the bulk import's write-and-drain time, from its first write to /finish returning, without the probes and idle checks after it. */
  content_tokens?: number; bulk_wall_ms?: number;
  wall_ms: number; write_ms: { p50: number | null; p95: number | null; total: number };
  finish: { ready: boolean; waited_ms: number; completeness: string; background_liabilities?: BackgroundLiabilities; f6_build?: F6BuildSummary };
  readiness_probe: string; degraded: boolean; errors: Array<{ source_id: string; kind: string; message: string }>;
}
export interface ProbeRecord { realization_id: string; source_id: string; kind: 'last' | 'sample'; status: 'found' | 'missed' | 'not-measurable'; write_start_to_queryable_ms: number | null; polls: number }
/**
 * A held-back probe cell's write-to-queryable probe (eval/runner/memory-qa/cost-speed-probes.ts): `bulk` during the bulk import
 * (reported apart), `held-back` one at a time on an idle system (counted). A held-back miss is `late` when one search after
 * the next idle check finds the session and `never` when it doesn't; `miss_idle` says whether that idle check saw the
 * system idle or gave up at its limit.
 */
export interface WriteProbe extends WriteProbeRecord { realization_id: string; kind: 'bulk' | 'held-back'; miss: 'late' | 'never' | null; miss_idle: boolean | null; idle_waited_ms: number | null; poll_errors: string[] }
/** The probe label's calibration window: searches on a drained system with their passages registered, closed by an idle check; any request not labelled probe names a route the label misses. */
export interface ProbeCalibration { drained: boolean; started_idle: boolean; searches: number; errored: number; idle: boolean; waited_ms: number; requests: number | null; by_phase: Meter['byPhase'] | null; unlabelled_routes: string[] | null }
export interface StagedRetrieval {
  key: string; question_id: string; policy: string; attempt: number; outcome: Outcome; error?: string; error_kind?: string;
  items: Item[]; applied_settings: Record<string, unknown>; truncated: boolean; latency_ms: number | null; harness_ms: number; query_time: string | null; at: string;
  /** A22: the realization whose store answered this retrieval, when it was carried into a later realization. */
  realization_id?: string;
}
/** `background_tail` is a realization's system-slot spend after its /finish and outside retrieval and own-answer calls (key `tail:<realization>`). */
export interface MeterLine { phase: 'ingest' | 'retrieval' | 'reader' | 'judge' | 'background_tail'; key: string; usd: number; requests: number; unpriced: number }
const SPEND_PHASES = ['ingest', 'retrieval', 'reader', 'judge', 'background_tail'] as const;

class Staging {
  readonly root: string;
  constructor(out: string, readonly cellId: string) { this.root = join(out, 'runs', cellId); mkdirSync(this.root, { recursive: true }); }
  get eventsPath() { return join(this.root, 'realizations.ndjson'); }
  events(): RealizationEvent[] { return readLines<RealizationEvent>(this.eventsPath); }
  event(e: RealizationEvent) { appendFileSync(this.eventsPath, JSON.stringify(e) + '\n'); }
  /** The latest realization of a conversation and its state. */
  latest(conversation: string): { id: string; attempt: number; state: 'started' | 'ingested' | 'invalidated'; ingest?: IngestSummary; probes?: ProbeRecord[]; restored_from?: string; carried_from?: string; brain_snapshot?: BrainSnapshotProvenance } | null {
    const evs = this.events().filter(e => e.conversation === conversation);
    if (!evs.length) return null;
    const last = evs[evs.length - 1];
    const ingested = evs.find(e => e.realization_id === last.realization_id && e.event === 'ingested');
    const carried = evs.find(e => e.realization_id === last.realization_id && e.carried_from);
    return { id: last.realization_id, attempt: last.attempt, state: last.event, ingest: ingested?.ingest, probes: ingested?.probes, restored_from: ingested?.restored_from, carried_from: carried?.carried_from, brain_snapshot: ingested?.brain_snapshot };
  }
  dir(rid: string) { const d = join(this.root, 'r', rid); mkdirSync(d, { recursive: true }); return d; }
  meters(): MeterLine[] { return readLines<MeterLine>(join(this.root, 'meters.ndjson')); }
  meter(m: MeterLine) { appendFileSync(join(this.root, 'meters.ndjson'), JSON.stringify(m) + '\n'); }
}

/** Latest record per key from an append-only log. */
export function latestBy<T>(path: string, key: (x: T) => string): Map<string, T> {
  const m = new Map<string, T>();
  for (const x of readLines<T>(path)) m.set(key(x), x);
  return m;
}

// ─── Counters and readers ────────────────────────────────────────────

/** The same counter, with long texts measured once (a whole history repeats across one conversation's questions). */
function memoCounter(c: PackCounter): PackCounter {
  const cache = new Map<string, number[]>();
  return { ...c, measure: (text: string) => {
    if (text.length < 8192) return c.measure(text);
    const k = sha256(text);
    let v = cache.get(k);
    if (!v) { v = c.measure(text); cache.set(k, v); }
    return v;
  } };
}

const fitCache = new Map<string, number>();
/** A reader's local encoding times its calibration, memoized: the fit check counts each conversation's history once. */
export function readerFitTokenizer(reader: string): FitTokenizer {
  const t = readerTokenizer(reader);
  return { id: `${t.encoding}x${t.calibration}`, count: text => {
    const k = `${t.encoding}|${sha256(text)}`;
    let n = fitCache.get(k);
    if (n === undefined) { n = encodingCount(t.encoding, text); fitCache.set(k, n); }
    return Math.ceil(n * t.calibration);
  } };
}

// ─── Metering ────────────────────────────────────────────────────────

export interface Metering {
  slotEnv<T>(slot: string, fn: () => Promise<T>): Promise<T>;
  around<T>(slot: string, key: string, phase: MeterLine['phase'], fn: () => Promise<T>): Promise<{ value?: T; error?: unknown; meter: Meter | null }>;
  phase(slot: string, phase: Phase | null): Promise<void>;
  /**
   * Between harness calls, charge the system slot to a realization's background tail (key `tail:<realization>`,
   * phase `background`, brain = its namespace) instead of leaving it unbound; null unbinds. The previous tail's spend
   * so far is written as a `background_tail` meter line first.
   */
  tail(slot: string, realization: { id: string; ns: string } | null): Promise<void>;
  /** Label the slot's search requests whose every text is one of `queries` as probe (null clears). */
  probe(slot: string, queries: string[] | null): Promise<void>;
  /** The slot's requests in flight and when one last arrived or finished (epoch ms); null without a proxy or before the slot's first request. */
  activity(slot: string): Promise<{ inflight: number; last_ms: number } | null>;
}

/** A run's proxy slots and meters (a no-op without a proxy); each finalized key's spend is written to `sink`. */
export function metering(proxy: string | null, sink: { meter(m: MeterLine): void }, env: Record<string, string | undefined>): Metering {
  if (!proxy) return {
    slotEnv: (_slot, fn) => fn(),
    async around(_slot, _key, _phase, fn) { try { return { value: await fn(), meter: null }; } catch (error) { return { error, meter: null }; } },
    async phase() {},
    async tail() {},
    async probe() {},
    async activity() { return null; },
  };
  const ctl = new ProxyControl(proxy);
  const compat = [...Object.entries(COMPAT_PROVIDERS), ...Object.entries(JUDGE_PROVIDERS)];
  for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', ...compat.map(([, c]) => c.key_env)]) env[k] = env.SHOOTOUT_CELL_TOKEN || 'dummy-key-the-proxy-replaces';
  const slotEnv = async <T>(slot: string, fn: () => Promise<T>): Promise<T> => {
    const urls: Record<string, string> = { OPENAI_BASE_URL: `${proxy}/${slot}/openai/v1`, ANTHROPIC_BASE_URL: `${proxy}/${slot}/anthropic`, VOYAGE_BASE_URL: `${proxy}/${slot}/voyage/v1`,
      ...Object.fromEntries(compat.map(([name, c]) => [c.base_url_env, `${proxy}/${slot}/${name}${new URL(c.base_url_default).pathname}`])) };
    const prior = Object.fromEntries(Object.keys(urls).map(k => [k, env[k]]));
    Object.assign(env, urls);
    try { return await fn(); } finally { for (const [k, v] of Object.entries(prior)) if (v === undefined) delete env[k]; else env[k] = v; }
  };
  const tails = new Map<string, { key: string; brain: string }>();
  const rebind = async (slot: string) => {
    const t = tails.get(slot);
    if (t) await ctl.bind(slot, t.key, { brain: t.brain, phase: 'background' }); else await ctl.unbind(slot);
  };
  const record = (phase: MeterLine['phase'], key: string, m: Meter) => sink.meter({ phase, key, usd: m.usd, requests: m.requests, unpriced: m.unpriced });
  return {
    slotEnv,
    async around(slot, key, phase, fn) {
      await ctl.bind(slot, key);
      let value: Awaited<ReturnType<typeof fn>> | undefined, error: unknown;
      try { value = await slotEnv(slot, fn); } catch (e) { error = e; }
      await rebind(slot);
      const meter = await ctl.finalize(key);
      record(phase, key, meter);
      return { value, error, meter };
    },
    async phase(slot, phase) { await ctl.phase(slot, phase); },
    async tail(slot, realization) {
      const prior = tails.get(slot);
      if (realization) tails.set(slot, { key: `tail:${realization.id}`, brain: realization.ns }); else tails.delete(slot);
      await rebind(slot);
      if (prior) { const m = await ctl.finalize(prior.key); if (m.requests) record('background_tail', prior.key, m); }
    },
    async probe(slot, queries) { await ctl.probeQueries(slot, queries); },
    activity: slot => ctl.slotActivity(slot),
  };
}

/** A ChatLike whose calls go out on a proxy slot (readers on `harness`, judges on `judge`). */
export const onSlot = (chat: ChatLike, m: Metering, slot: string): ChatLike => ({ chat: (model, prompt, opts) => m.slotEnv(slot, () => chat.chat(model, prompt, opts)) });

// ─── Systems ─────────────────────────────────────────────────────────

/** The system a definition names: a protocol v1 shim at --system-url, or the in-process control or answering system. */
export function systemFor(def: CellDefinition, opts: CellOptions, sanitizer: Sanitizer): MemorySystem {
  if (def.runner === 'shim') {
    if (!opts.systemUrl) throw refuse({ code: 'NOT_YET_AVAILABLE', message: `cell ${def.id} runs ${def.system} as a protocol v1 shim, and no --system-url was given`,
      why: 'shim systems run in their own container behind the protocol; the runner talks to the shim the cell command started',
      fix: { next: 'run', argv: ['bash', 'eval/systems/bootstrap.sh', 'up', '--system', def.system, '--config', def.configuration === 'common' ? 'common' : 'recipe'], user_message: `then rerun with --system-url http://127.0.0.1:8700`, verify: ['curl', '-s', 'http://127.0.0.1:8700/health'] } });
    return new HttpMemorySystem(opts.systemUrl, { name: def.system, markers: sanitizer.markers });
  }
  switch (def.system) {
    case 'baseline-full-context': return new FullContextSystem('whole-history');
    case 'baseline-recency': return new FullContextSystem('recency');
    case 'baseline-none': return new NoMemorySystem();
    case 'baseline-hybrid': return new PlainHybridSystem(opts.embed === 'hash' ? async texts => texts.map(t => hashEmbed(t, PG_EMBED_DIMS))
      : cachedOpenAIEmbedder(uncachedCell(def) ? null : join(process.env.GBRAIN_EVALS_EMBED_CACHE ?? join(homedir(), '.cache', 'gbrain-evals', 'embed-cache'), opts.keyless === true ? 'keyless' : 'paid', 'plain-hybrid-te3l-1536.json'), fetch, opts.providerProxy ? `${opts.providerProxy}/${def.system}/openai/v1` : undefined), opts.embed === 'hash' ? `hash@${PG_EMBED_DIMS} (keyless control)` : undefined);
    case 'baseline-file-agent': return new FileAgentSystem({ workDir: join(opts.out, 'runs', def.id, 'file-agent'), effort: def.effort });
    case 'gbrain-defaults': {
      const f6 = def.launch?.env.GBRAIN_F6 === '1';
      const expectedSha = def.launch?.env.GBRAIN_SHA ?? def.gbrain_build?.commit;
      const expectedPkgSha = def.launch?.env.GBRAIN_PACKAGE_SHA256;
      const expectedVersion = def.gbrain_build?.release ? def.gbrain_build.release.replace(/^v/, '') : null;
      let gbrain: ReturnType<typeof resolveGbrainUnderTest> | undefined = opts.gbrain;
      if (expectedSha || expectedPkgSha || expectedVersion) {
        gbrain = gbrain ?? resolveGbrainUnderTest(gbrainSpecFrom(process.argv));
        const identity = productIdentityFor(gbrain);
        const failPin = (detail: string): never => {
          const shortSha = (expectedSha ?? 'pinned').slice(0, 12);
          throw refuse({
            code: 'PREFLIGHT_FAILED',
            message: `cell ${def.id} gbrain build pin mismatch: ${detail}`,
            why: 'in-process gbrain-defaults cells execute the installed or overlaid gbrain build directly; running an unverified or mismatched build under the cell label would misattribute results',
            fix: { next: 'run', argv: ['bun', 'eval/runner/gbrain-pin.ts', 'show'], user_message: `install the pinned gbrain build or pass --gbrain <checkout>@${shortSha} (or GBRAIN_UNDER_TEST=<checkout>@${shortSha})` },
          });
        };
        if (gbrain.overlay) {
          if (!identity.loaded_git_head) throw failPin(`overlay ${gbrain.overlay} has no readable git HEAD (expected ${expectedSha?.slice(0, 12) ?? 'pinned commit'})`);
          if (expectedSha && identity.loaded_git_head !== expectedSha) throw failPin(`overlay HEAD is ${identity.loaded_git_head.slice(0, 12)}, expected ${expectedSha.slice(0, 12)}`);
        } else {
          if (expectedVersion && identity.version !== expectedVersion) throw failPin(`installed node_modules/gbrain version is ${identity.version ?? 'unreadable'}, expected ${expectedVersion}`);
          if (identity.loaded_git_head) {
            if (expectedSha && identity.loaded_git_head !== expectedSha) throw failPin(`installed gbrain git HEAD is ${identity.loaded_git_head.slice(0, 12)}, expected ${expectedSha.slice(0, 12)}`);
            if (expectedPkgSha && identity.package_sha256 !== expectedPkgSha) throw failPin(`installed node_modules/gbrain package_sha256 is ${identity.package_sha256?.slice(0, 12) ?? 'missing'}, expected ${expectedPkgSha.slice(0, 12)}`);
          } else {
            if (!expectedPkgSha) throw failPin(`installed node_modules/gbrain has no git HEAD and cell omits GBRAIN_PACKAGE_SHA256 to verify ${expectedSha?.slice(0, 12) ?? 'the pinned build'}`);
            if (!identity.package_sha256 || identity.package_sha256 !== expectedPkgSha) throw failPin(`installed node_modules/gbrain package_sha256 is ${identity.package_sha256?.slice(0, 12) ?? 'missing'}, expected ${expectedPkgSha.slice(0, 12)}`);
            if (expectedSha && identity.declared_sha !== expectedSha) throw failPin(`package.json gbrain pin is ${identity.declared_sha?.slice(0, 12) ?? 'missing'}, expected ${expectedSha.slice(0, 12)}`);
          }
        }
      }
      const extractCapUsd = f6 ? Number(def.launch?.env.GBRAIN_F6_EXTRACT_CAP_USD) : undefined;
      const recordF6Problems = def.launch?.env.GBRAIN_F6_BUILD_PROBLEMS === 'record';
      return new GbrainAgentSystem({
        workDir: join(opts.out, 'runs', def.id, 'gbrain-agent'),
        effort: def.effort,
        embed: opts.embed,
        gbrain,
        providerProxy: opts.providerProxy ?? null,
        f6,
        extractCapUsd: Number.isFinite(extractCapUsd) && (extractCapUsd ?? 0) > 0 ? extractCapUsd : undefined,
        recordF6Problems,
      });
    }
    case 'ext-agent-runtime': return new AgentRuntimeSystem();
    default: throw refuse({ code: 'NOT_YET_AVAILABLE', message: `no in-process system for ${def.system}`, why: 'only harness controls and answering systems run in process', fix: { next: 'report', user_message: `check ${def.id}'s runner in eval/runner/q1/cells/definitions.ts` } });
  }
}

const isAnswering = (s: MemorySystem): s is AnsweringSystem => typeof (s as Partial<AnsweringSystem>).answer === 'function';

/** The model a system's own-answer mode answers with when the request names none (capabilities `answer.models`). */
const ownModel = (cap: CapabilityRecord, mode: string): string | null => {
  const m: unknown = cap.answer?.models?.[mode];
  return typeof m === 'string' && m ? m : null;
};

/**
 * The readers an arm's answers are recorded under. An own-answer arm's `system-default` reader is the system's own
 * configured model, recorded as `own:<resolved model>` (gbrain `synthesize`: gbrain's `models.think`); every other
 * reader (gbrain `think` with each frontier reader as `model`) is itself.
 */
export function armReaders(arm: ArmDefinition, cap: CapabilityRecord): string[] {
  if (arm.mode !== 'own-answer') return arm.readers;
  return arm.readers.map(r => (r === 'system-default' ? `own:${ownModel(cap, arm.variant!) ?? 'unresolved'}` : r));
}

// ─── Run config ──────────────────────────────────────────────────────

const PROMPTS: Record<string, string> = { native: NATIVE_READER_TEMPLATE, rehydrated: READER_TEMPLATE, agent: FILE_AGENT_SYSTEM, 'gbrain-agent': GBRAIN_AGENT_SYSTEM, 'gbrain-agent-f6': GBRAIN_AGENT_F6_SYSTEM };

/** True when any active arm of `def` reads with `particle:` (paid Particle runs share a single crew window). */
export function cellUsesParticle(def: Pick<CellDefinition, 'arms'>, arms?: readonly string[] | null): boolean {
  const picked = arms?.length ? def.arms.filter(a => arms.includes(a.id)) : def.arms;
  return picked.some(a => a.readers.some(r => r.startsWith('particle:')));
}

const BUDGET_ERROR_RE = /\bBudgetExceeded(?:Error)?\b|\blease exhausted\b|\bover its \$[\d.]+ budget\b|\bHTTP\s*402\b|\bstatus\s*402\b|\bbudget(?:_| )?(?:cap|exceeded|exhausted|refused|not_run)\b/i;
function isBudgetError(e: unknown): boolean {
  if (e && typeof e === 'object') {
    if ((e as { name?: string }).name === 'BudgetExceededError') return true;
    if ((e as { status?: number }).status === 402) return true;
    if ((e as { kind?: string }).kind === 'budget') return true;
  }
  return BUDGET_ERROR_RE.test(String((e as Error)?.message ?? e));
}
function proxyBudgetRefusal(m: Meter | null | undefined, count: number, where: string): string {
  const detail = m?.last_refusal?.trim() || 'lease exhausted';
  return `budget: the metering proxy refused ${count} provider call(s) during ${where} (${detail})`;
}

/**
 * Launch-control fields of a cell definition: how its units are leased, laid out on VMs, snapshotted and sent back to
 * answer again. They change between freezes without changing what the cell measures, so they are not part of its
 * configuration identity (A24).
 */
export const LAUNCH_CONTROL_FIELDS = ['lease', 'reanswer_invalid_before', 'fresh_before', 'shards', 'expected_hours', 'snapshot_command', 'restore_command'] as const;

/** The arm's configuration identity, deterministic: the scoreboard's config_sha256 is the sha256 of these bytes. */
export function runConfigText(def: CellDefinition, arm: ArmDefinition, ctx: { instrument: Instrument; dataset: Corpus['source']; scheduledSha: string; limit: number | null }): string {
  const { estimate: _e, arms: _a, ...rest } = def;
  const cell = Object.fromEntries(Object.entries(rest).filter(([k]) => !(LAUNCH_CONTROL_FIELDS as readonly string[]).includes(k)));
  const counter = arm.mode === 'packed' || arm.mode === 'native-default' ? readerCounter(arm.readers).identity : arm.mode === 'full-context' ? arm.readers.map(r => ({ reader: r, ...readerTokenizer(r) })) : null;
  const prompt = arm.mode === 'full-context' ? PROMPTS.rehydrated : arm.mode === 'agent' && def.system === 'baseline-file-agent' ? PROMPTS.agent : arm.mode === 'agent' && def.system === 'gbrain-defaults' ? (def.launch?.env.GBRAIN_F6 === '1' ? PROMPTS['gbrain-agent-f6'] : PROMPTS['gbrain-agent']) : arm.mode === 'packed' || arm.mode === 'native-default' ? PROMPTS.native : null;
  const raised = arm.mode === 'packed' || arm.mode === 'native-default' || arm.mode === 'full-context' ? arm.readers.filter(r => readerMaxTokens(r) !== READER_MAX_TOKENS) : [];
  return JSON.stringify({
    schema: RUN_CONFIG_SCHEMA, cell_id: arm.cell_id, run_cell: def.id, cell, arm,
    instrument: { id: ctx.instrument.id, sha256: ctx.instrument.sha256, judge: def.descriptive_view === false ? null : ctx.instrument.canonical_judge },
    reader: { effort: def.effort, max_tokens: READER_MAX_TOKENS, prompt_sha256: prompt ? sha256(prompt) : null, ...(raised.length ? { max_tokens_by_reader: Object.fromEntries(raised.map(r => [r, readerMaxTokens(r)])) } : {}) },
    renderer: RENDERER_VERSION, counter, dataset: ctx.dataset, scheduled_sha256: ctx.scheduledSha, limit: ctx.limit,
  }, null, 2) + '\n';
}

/**
 * A run config with its launch-control fields left out, for comparing a written run-config.json with this run's. A
 * file written before A24 (A22 and A23 included those fields) compares equal when only they differ.
 */
export function runConfigIdentity(text: string): string {
  const c = JSON.parse(text) as { cell?: Record<string, unknown> };
  if (c.cell) for (const k of LAUNCH_CONTROL_FIELDS) delete c.cell[k];
  return JSON.stringify(c);
}

// ─── Probes ──────────────────────────────────────────────────────────

/** The probe set of one conversation: the last session plus `sample` others, seeded (all of them when there are fewer). */
/**
 * Whether this conversation is probed. Cells with many small haystacks (LongMemEval) cap probing at
 * `probes.conversations` seeded conversations; without the cap every conversation is probed.
 */
export function probedConversation(convId: string, all: readonly string[], probes: { seed: string; conversations?: number | null }): boolean {
  if (probes.conversations == null || probes.conversations >= all.length) return true;
  const memo = `${probes.seed}\u0000${probes.conversations}\u0000${all.join('\u0001')}`;
  let keep = PROBED.get(memo);
  if (!keep) {
    const keyed = all.map(c => ({ c, k: hashKey(`${probes.seed}|conversations`, c) })).sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
    keep = new Set(keyed.slice(0, probes.conversations).map(x => x.c));
    PROBED.set(memo, keep);
  }
  return keep.has(convId);
}
const PROBED = new Map<string, Set<string>>();

export function probeSample(plan: ReadonlyArray<{ input: SessionInput }>, sample: number, seed: string): Map<number, 'last' | 'sample'> {
  const out = new Map<number, 'last' | 'sample'>();
  if (!plan.length) return out;
  out.set(plan.length - 1, 'last');
  const rest = plan.map((p, i) => ({ i, k: hashKey(seed, p.input.source_id) })).filter(x => x.i !== plan.length - 1).sort((a, b) => (a.k < b.k ? -1 : 1)).slice(0, sample);
  for (const x of rest) out.set(x.i, 'sample');
  return out;
}

const probeable = (cap: CapabilityRecord) => cap.retrieval_metrics !== 'not-applicable' && cap.provenance?.status !== 'unavailable' && !passiveUnsupported(cap)
  && (cap.retrieval_policies?.['fixed-evidence'] as { supported?: boolean } | undefined)?.supported !== false;

/**
 * What the reader sees of a conversation's dates (amendment A8): the current
 * date when a question has none is the raw date of the latest session by
 * parsed event time (not the alphabetically last date string), and a session
 * with no date of its own shows the time the ingest plan gave it.
 */
export function readerSessions(conv: Corpus['conversations'][number], plan: IngestStep[]): { fallbackDate: string | undefined; sessById: Map<string, Session> } {
  const timeOf = new Map(plan.map(p => [p.session.id, p.event_time]));
  const latest = [...plan].reverse().find(p => p.event_time);
  return {
    fallbackDate: latest ? latest.session.date ?? latest.event_time ?? undefined : undefined,
    sessById: new Map(conv.sessions.map(s => [s.id, s.date === undefined && timeOf.get(s.id) ? { ...s, date: timeOf.get(s.id)! } : s])),
  };
}

const passageOf = (s: SessionInput) => [...s.turns].sort((x, y) => y.content.length - x.content.length)[0]?.content.slice(0, 300) ?? '';

// ─── Rows ────────────────────────────────────────────────────────────

const PROVENANCE_ORDER = ['exact', 'partial', 'unavailable'] as const;
const weakest = (items: readonly Item[]): Q1Row['provenance_status'] => items.length ? PROVENANCE_ORDER[Math.max(...items.map(i => PROVENANCE_ORDER.indexOf(i.provenance_status)))] : 'none';

// ─── The run ─────────────────────────────────────────────────────────

/**
 * The launcher (shootout-cell.ts runRemote) snapshots a shim cell's store when ingest-complete appears, and the snapshot
 * stops the stack (bootstrap.sh snapshot). Questions wait for its realization record, written after the snapshot
 * command exits and the stack is healthy again, so no retrieval meets a stopped system. A failed snapshot is recorded
 * by the launcher and the cell goes on; a snapshot that never finishes is refused.
 */
async function awaitSnapshot(path: string, since: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(existsSync(path) && statSync(path).mtimeMs >= since - 1000)) {
    if (Date.now() > deadline) throw refuse({ code: 'NOT_YET_AVAILABLE', message: `no store snapshot at ${path} within ${Math.round(timeoutMs / 60_000)} minutes of ingest-complete`,
      why: 'a shim cell\'s questions run only after the launcher has snapshotted the ingested store (the snapshot stops the stack)', fix: { next: 'report', user_message: 'check the snapshot command in the cell log (bash eval/systems/bootstrap.sh snapshot)' } });
    await Bun.sleep(2000);
  }
}

export async function runCell(def: CellDefinition, opts: CellOptions, deps: CellDeps = {}): Promise<CellResult> {
  const env = opts.env ?? process.env;
  const problems = definitionProblems(def, kindsSet());
  if (problems.length) throw refuse({ code: 'USAGE', message: `cell ${def.id} is not a valid definition: ${problems.slice(0, 4).join('; ')}`, why: 'the runner executes only definitions that pass the cell schema', fix: { next: 'run', argv: ['bun', 'eval/runner/q1/cells/definitions.ts'], verify: [...FRONT, 'show', '--cell', def.id] } });
  const out = resolve(opts.out);
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const arms = def.arms.filter(a => !opts.arms || opts.arms.includes(a.id));
  if (!arms.length) throw refuse({ code: 'USAGE', message: `--arms ${opts.arms?.join(',')} names no arm of ${def.id}`, why: 'a run needs at least one arm', fix: { next: 'run', argv: [...FRONT, 'show', '--cell', def.id] } });
  if (opts.frontier === false && def.descriptive_view === false) throw refuse({ code: 'USAGE', message: `--no-frontier on ${def.id} would leave every answer ungraded: the cell has no canonical judge (descriptive_view false), so its per-reader judge is the only grade`, why: 'a paid run must not buy answers it cannot grade', fix: { next: 'ask_user', user_message: 'rerun your original command without --no-frontier, keeping every other flag' } });
  const instrument = instrumentFor(def.canonical_instrument);
  refuseCompatJudges(def.id, [...(def.descriptive_view === false ? [] : [instrument.canonical_judge]), ...(opts.frontier === false ? [] : arms.flatMap(a => a.frontier?.judges ?? []))]);

  // Custody before anything reads the corpus.
  const weeklyRun = weeklyRunStamp(def, env);
  const shard = opts.shard ?? { index: 0, count: 1 };
  const week = weekScope(def, env, shard);
  const custody = !deps.corpus && needsCustody(def);
  if (custody) custodyGate(def, out, env, `q1 cell ${def.id}`);
  const proxyKeyless = opts.providerProxy ? verifiedProxyMode(await cellProxyStatus(opts.providerProxy)) : null;
  if (opts.keyless === true && proxyKeyless === false) {
    throw refuse({
      code: 'PREFLIGHT_FAILED',
      message: `cell ${def.id} passed keyless=true against a provider proxy serving paid upstream`,
      why: 'a keyless rehearsal cannot run against a paid metering proxy, or its receipts would mislabel paid traffic as keyless and skip paid-window checks',
      fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--paid-window', '<granted unit>', '--window-cap-usd', '<granted cap>'] },
    });
  }
  const keyless = opts.keyless ?? (proxyKeyless !== null ? proxyKeyless : (deps.corpus || (deps.reader && deps.judge) ? true : verifiedProxyMode(null)));
  const upstream: CellUpstream = { keyless, paid_window: keyless ? null : opts.paidWindow ?? null };
  if (!upstream.keyless && cellUsesParticle(def, opts.arms) && (!deps.corpus || def.block === 'BN10-agent-particle' || def.block === 'BN10-agent-particle-dry') && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(upstream.paid_window ?? '')) {
    throw refuse({
      code: 'PAID_FLAGS_MISSING',
      message: `paid particle-1 cell ${def.id} requires a crew-granted --paid-window`,
      why: 'paid particle-1 runs share one crew window at a time and must carry a valid paid window id before ingest or any provider call',
      fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--paid-window', '<granted unit>', '--window-cap-usd', '<granted cap>'] },
    });
  }
  const brainSnapshotDir = opts.brainSnapshotDir?.trim() ? resolve(opts.brainSnapshotDir.trim()) : null;
  const exportBrainSnapshot = opts.exportBrainSnapshot?.trim() ? resolve(opts.exportBrainSnapshot.trim()) : null;
  if (custody && exportBrainSnapshot) custodyGate(def, exportBrainSnapshot, env, `q1 cell ${def.id} export-brain-snapshot`);
  const brainSnapshotSha256 = opts.brainSnapshotSha256?.trim() || null;
  const isInProcessGbrain = def.runner === 'in-process' && def.system === 'gbrain-defaults';
  if (brainSnapshotDir && !isInProcessGbrain) {
    throw refuse({ code: 'USAGE', message: `--brain-snapshot-dir is only supported on in-process gbrain-defaults cells (not ${def.id})`, why: 'verified brain-snapshot reuse loads an in-process PGLite brain snapshot', fix: { next: 'report' } });
  }
  if (brainSnapshotDir && def.brain_snapshot_reuse?.read_only !== true) {
    throw refuse({ code: 'USAGE', message: `--brain-snapshot-dir is only permitted on cells declaring brain_snapshot_reuse (not ${def.id})`, why: 'a producer cell must build or resume its own brain rather than silently reusing another cell\'s snapshot', fix: { next: 'report' } });
  }
  if (exportBrainSnapshot && (!isInProcessGbrain || def.brain_snapshot_reuse)) {
    throw refuse({ code: 'USAGE', message: `--export-brain-snapshot is only supported on non-reusing in-process gbrain-defaults cells (not ${def.id})`, why: 'brain-snapshot export captures an in-process PGLite brain after ingest', fix: { next: 'report' } });
  }
  if (brainSnapshotDir && exportBrainSnapshot) {
    throw refuse({ code: 'USAGE', message: 'pass at most one of --brain-snapshot-dir or --export-brain-snapshot', why: 'a run either exports a fresh brain snapshot or reuses an existing verified read-only snapshot', fix: { next: 'report' } });
  }
  if (def.brain_snapshot_reuse?.read_only === true && !brainSnapshotDir) {
    throw refuse({
      code: 'PREFLIGHT_FAILED',
      message: `cell ${def.id} requires a verified read-only brain snapshot from ${def.brain_snapshot_reuse.source_cell} (--brain-snapshot-dir)`,
      why: 'this cell is configured for read-only brain-snapshot reuse so it never repeats redundant F6 extraction, ingest, and embedding work',
      fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--brain-snapshot-dir', '<verified snapshot dir>'] },
    });
  }
  for (const a of arms) {
    const path = join(out, 'cells', a.cell_id, 'receipt.json');
    const prior = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { upstream?: CellUpstream }).upstream : undefined;
    if (prior && prior.keyless !== upstream.keyless) throw refuse({ code: 'RESUME_REFUSED', message: `${rel(path)} was written by ${prior.keyless ? 'a keyless rehearsal' : 'a paid run'}, and this run is ${upstream.keyless ? 'a keyless rehearsal' : 'paid'} (${a.cell_id})`,
      why: 'a run carries forward every answer and judgment already in --out, so a paid receipt would count a rehearsal\'s answers, or a rehearsal would write into a paid cell', fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--out', '<a fresh directory>'] } });
  }
  const staging = new Staging(out, def.id);
  const modePath = join(staging.root, 'upstream-mode');
  const mode = upstream.keyless ? 'keyless\n' : 'paid\n';
  const priorMode = existsSync(modePath) ? readFileSync(modePath, 'utf8') : null;
  if (priorMode !== null ? priorMode !== mode : readdirSync(staging.root).length > 0 || !!env.SHOOTOUT_RESTORED_REALIZATION) {
    throw refuse({ code: 'RESUME_REFUSED', message: `${rel(staging.root)} has staged or restored work with a different or unknown upstream mode (${def.id})`,
      why: 'answers and judgments may have been staged before the first receipt; a run can only reuse work recorded under its own upstream mode',
      fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--out', '<a fresh directory>'] } });
  }
  if (priorMode === null) writeFileSync(modePath, mode, { flag: 'wx' });
  const unitConvs = week ? weeklyShardWorlds(def, shard) : !def.kept_units ? null : def.benchmark === 'bg1' || def.benchmark === 'bg1c' || def.benchmark === 'bg1c2' ? bg1KeptUnit(def, shard, deps.bg1Manifest) : keptUnit(def, shard, deps.rs1Manifest);
  const corpus = deps.corpus ?? loadCorpus(def.benchmark, undefined, unitConvs ? new Set(unitConvs) : devOnly(def) ?? undefined, { keyless: opts.keyless });
  const offWeek = weekCorpusProblems(def, corpus, week ? unitConvs! : undefined);
  if (offWeek) throw refuse({ code: 'PREFLIGHT_FAILED', message: offWeek, why: "a weekly cell answers only its own week's worlds", fix: { next: 'report' } });
  const selected = scheduledQuestions(def, corpus, opts.limit ?? null).filter(q => !unitConvs || unitConvs.includes(q.conversation));
  const convIds = [...new Set(selected.map(q => q.conversation))].sort().filter((_, i) => unitConvs || i % shard.count === shard.index);
  const armQs = new Map(arms.map(a => [a.id, new Set((a.questions ? selectCellQuestions(selected, a.questions) : selected).map(q => q.id))]));
  const scheduledSha = sha256(selected.map(q => q.id).join('\n'));

  // Run configs: written once and kept byte for byte (config_sha256 is their sha256), refused when a resume would change
  // what the cell measures; launch-control fields are left out of the comparison on both sides (A24).
  const configs = new Map<string, { text: string; sha: string }>();
  for (const a of arms) {
    const fresh = runConfigText(def, a, { instrument, dataset: corpus.source, scheduledSha, limit: opts.limit ?? null });
    const path = join(out, 'cells', a.cell_id, 'run-config.json');
    const written = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const text = written ?? fresh;
    if (written !== null && runConfigIdentity(written) !== runConfigIdentity(fresh)) throw refuse({ code: 'RESUME_REFUSED', message: `${rel(path)} holds a different configuration than this run (${a.cell_id})`,
      why: 'a counted cell runs exactly the configuration it froze; a changed configuration is a new cell identity', fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--out', '<a fresh directory>'] } });
    writeAtomic(path, text);
    configs.set(a.id, { text, sha: sha256(text) });
  }

  const meter = metering(opts.providerProxy ?? null, staging, env);
  const sanitizer = new Sanitizer(corpus, `${def.id}|${def.ingest_replicate}`);
  const system = deps.system ?? systemFor(def, { ...opts, keyless: upstream.keyless }, sanitizer);
  const capabilities = await system.capabilities();
  const slot = def.runner === 'shim' ? capabilities.system : def.system;
  /** The sessions a conversation writes, in order; an ingest probe with `ingest_sessions` writes only that prefix. */
  const ingestPlan = (conv: Corpus['conversations'][number]) => sanitizer.ingestPlan(conv).slice(0, def.ingest_sessions ?? Infinity);
  /** F6: the retrieval identity behind each policy key; a key without one is a Q1 mode. */
  const identities = new Map<string, RetrievalIdentity>(arms.filter(a => a.retrieval).map(a => [policyKey(a)!, a.retrieval!]));
  const policyFor = (key: string): RetrievalPolicy => {
    const id = identities.get(key);
    if (id) return { name: `${capabilities.system}:${key}`, mode: key.split('@')[0] as RetrievalPolicy['mode'], settings: { op: id.op, args: id.args, overlay: id.overlay } };
    const mode = key as RetrievalPolicy['mode'];
    return { name: `${capabilities.system}:${mode}`, mode, settings: policyKnobs(capabilities.retrieval_policies?.[mode]).settings };
  };
  const ownArms = arms.filter(a => a.mode === 'own-answer');
  const agentArms = arms.filter(a => a.mode === 'agent');
  const modes = answerModes(capabilities);
  const unserved = ownArms.filter(a => typeof (system as Partial<OwnAnswerSystem>).answer !== 'function' || !modes.includes(a.variant!) || (a.readers.includes('system-default') && !ownModel(capabilities, a.variant!)));
  const noAgent = def.runner === 'shim' || !isAnswering(system) ? agentArms : [];
  if (unserved.length || noAgent.length) {
    const blocked = [...unserved, ...noAgent];
    const runnable = arms.filter(a => !blocked.includes(a)).map(a => a.id);
    const think = unserved.some(a => a.variant === 'think') && !modes.includes('think') && modes.includes('synthesize');
    const why = unserved.map(a => !modes.includes(a.variant!) ? `${a.id} needs answer mode ${a.variant} (the stack serves ${modes.length ? modes.join(', ') : 'no answer route'})` : `${a.id} records gbrain's own model, and capabilities answer.models.${a.variant} names none`)
      .concat(noAgent.map(a => `${a.id} needs an in-process answering system`));
    throw refuse({ code: 'NOT_YET_AVAILABLE', message: `cell ${def.id}: ${why.join('; ')}`,
      why: 'own-answer arms (gbrain synthesize and think, an external system\'s answer endpoint) are scored only through the system\'s own route (POST /answer, advertised in capabilities answer.modes), never emulated',
      fix: think ? { next: 'run', argv: ['bash', '-c', `GBRAIN_FULL_SURFACE=1 bash eval/systems/bootstrap.sh up --system ${def.system}`], user_message: `think is a full-surface op: restart the stack with GBRAIN_FULL_SURFACE=1, then rerun ${def.id}`, verify: ['curl', '-s', 'http://127.0.0.1:8700/capabilities'] }
        : runnable.length ? { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--arms', runnable.join(',')], user_message: 'run the other arms now; the blocked arms wait for the system\'s answer route' } : { next: 'report', user_message: 'the cell waits for an answer route in the system\'s shim' } });
  }
  const readersOf = new Map(arms.map(a => [a.id, armReaders(a, capabilities)]));
  const chat = deps.reader ?? deps.judge ?? new ChatClient(qaCacheRoot(def, out, env, custody, upstream.keyless), undefined, undefined, { noCache: uncachedCell(def) });
  const reader = onSlot(deps.reader ?? chat, meter, 'harness');
  const judge = onSlot(deps.judge ?? chat, meter, 'judge');
  const fitTokenizer = deps.fitTokenizer ?? readerFitTokenizer;
  const counters = new Map(arms.filter(a => a.readers.length && (a.mode === 'packed' || a.mode === 'native-default' || a.mode === 'full-context')).map(a => [a.id, memoCounter(readerCounter(a.readers))]));
  const contexts = new ContextStore(join(staging.root, 'contexts.ndjson'));
  const invalidReasons: string[] = [];
  const live = new Set<string>();
  const restored = env.SHOOTOUT_RESTORED_REALIZATION || null;
  const reanswerBefore = opts.reanswerInvalidBefore ? Date.parse(opts.reanswerInvalidBefore) : null;
  const reanswerOutcomes = new Set<Outcome>(opts.reanswerOutcomes?.length ? opts.reanswerOutcomes : ['harness_invalid']);
  const freshBefore = opts.freshBefore ? Date.parse(opts.freshBefore) : null;
  /** A23: a realization a fresh rerun excludes, by when it was ingested. */
  const stale = (rid: string): boolean => freshBefore !== null && staging.events().some(e => e.realization_id === rid && e.event === 'ingested' && Date.parse(e.at) < freshBefore);
  /** A23: the answers of a realization that a ruling sends back to be answered again. */
  const reanswerTargets = (rid: string): Set<string> => {
    if (reanswerBefore === null) return new Set();
    const dir = staging.dir(rid);
    const last = new Map<string, number>();
    for (const t of readLines<{ answer_id: string; at: string }>(join(dir, 'answer-attempts.ndjson'))) last.set(t.answer_id, Date.parse(t.at));
    return new Set(readRecords(join(dir, 'answers.ndjson'), 'answer').filter(a => reanswerOutcomes.has(a.outcome) && (last.get(a.answer_id) ?? 0) < reanswerBefore).map(a => a.answer_id));
  };
  const byConv = new Map(corpus.conversations.map(c => [c.id, c]));
  const qById = new Map(selected.map(q => [q.id, q]));
  /** Retrieval keys: a Q1 arm's policy mode, or an F6 arm's mode@identity (policyKey). */
  const policies = [...new Set(arms.map(a => policyKey(a)).filter((p): p is string => !!p))];
  /** F6 cells retrieve policy-major: every question of a conversation under one policy before the next, so the stack switches its overlay once per policy. */
  const policyMajor = identities.size > 0;
  let stopped: string | null = null;
  let processed = 0;

  /** What a conversation still needs on a realization: store work (retrievals, agent answers, full-context reads) and any work at all. */
  const pendingOn = (rid: string, convId: string) => {
    const dir = staging.dir(rid);
    const retrievals = latestBy<StagedRetrieval>(join(dir, 'retrievals.ndjson'), r => r.key);
    const answers = new Set(readRecords(join(dir, 'answers.ndjson'), 'answer').map(a => a.answer_id));
    const qs = selected.filter(q => q.conversation === convId);
    let store = false, any = false;
    for (const q of qs) {
      for (const p of policies) {
        if (!arms.some(a => policyKey(a) === p && armQs.get(a.id)!.has(q.id))) continue;
        const r = retrievals.get(`${q.id}|${p}`);
        if (!r || (!FINAL.has(r.outcome) && r.attempt < maxAttempts)) store = true;
      }
      for (const a of arms) {
        if (!armQs.get(a.id)!.has(q.id) || a.mode === 'retrieval-only') continue;
        for (const r of readersOf.get(a.id)!) for (let rep = 0; rep < (a.reader_replicates[r] ?? 1); rep++) {
          if (answers.has(answerId(a.cell_id, q.id, r, rep))) continue;
          any = true;
          if (a.mode === 'agent' || a.mode === 'own-answer' || a.mode === 'full-context') store = true;
        }
      }
    }
    return { store, any: any || store };
  };

  // ─── Phase 1: one realization per conversation ───
  const realizations = new Map<string, string>();
  const hosting = def.hosting_samples ? new HostingSampler(join(staging.root, 'hosting.ndjson'), opts.hostingIntervalMs, deps.hostingRead,
    def.system === 'baseline-file-agent' ? [join(opts.out, 'runs', def.id, 'file-agent')] : []) : null;
  try {
    for (const convId of convIds) {
      const prior = staging.latest(convId);
      const fresh = prior?.state === 'ingested' && stale(prior.id);
      if (fresh && restored) throw refuse({ code: 'USAGE', message: `${def.id}: conversation ${convId} is rerun fresh (--fresh-before ${opts.freshBefore}), and the launcher restored a snapshot`,
        why: 'a fresh rerun ingests on an empty store; ingesting on top of a restored store would double the conversation',
        fix: { next: 'report', user_message: 'launch this unit without a restored snapshot' } });
      const redo = prior?.state === 'ingested' && !fresh ? reanswerTargets(prior.id) : new Set<string>();
      if (prior?.state === 'ingested' && !fresh && restored && !redo.size) {
        realizations.set(convId, prior.id); live.add(prior.id);
        continue;
      }
      if (prior?.state === 'ingested') {
        const need = pendingOn(prior.id, convId);
        if (!fresh && !redo.size && (!need.store || live.has(prior.id))) { realizations.set(convId, prior.id); continue; }
        staging.event({ realization_id: prior.id, conversation: convId, attempt: prior.attempt, event: 'invalidated', at: new Date().toISOString(), reason: fresh
          ? `ingested before ${opts.freshBefore}; a ruling reruns the conversation fresh (A23), so nothing is carried from it`
          : redo.size
          ? `${redo.size} ${[...reanswerOutcomes].join('/')} answer(s) recorded before ${opts.reanswerInvalidBefore} are answered again under a ruling (A23); every other answer, judgment and final retrieval is carried forward`
          : 'the store behind this realization is gone (new process, no restored snapshot) and store work is pending; the whole conversation is ingested again, and its answers, judgments and final retrievals are carried forward (A22)' });
      } else if (prior?.state === 'started') {
        staging.event({ realization_id: prior.id, conversation: convId, attempt: prior.attempt, event: 'invalidated', at: new Date().toISOString(), reason: 'ingest was interrupted; a conversation is never partly re-ingested' });
      }
      const attempt = prior ? prior.attempt + 1 : 0;
      const rid = realizationId(def.id, convId, attempt);
      if (restored) {
        staging.event({ realization_id: rid, conversation: convId, attempt, event: 'started', at: new Date().toISOString() });
        staging.event({ realization_id: rid, conversation: convId, attempt, event: 'ingested', at: new Date().toISOString(), restored_from: restored });
        if (redo.size) carryForward(convId, rid, attempt, redo);
        realizations.set(convId, rid); live.add(rid);
        continue;
      }
      const priorSnapshotSha = !fresh ? (prior?.brain_snapshot?.snapshot_sha256 ?? [...staging.events()].reverse().find(e => e.conversation === convId && e.event === 'ingested' && e.brain_snapshot?.snapshot_sha256)?.brain_snapshot?.snapshot_sha256 ?? null) : null;
      const ingest = await ingestConversation(rid, convId, attempt, fresh, priorSnapshotSha);
      if (ingest === 'stopped') break;
      carryForward(convId, rid, attempt, redo);
      realizations.set(convId, rid); live.add(rid);
    }
    if (!stopped) {
      const shootoutOut = env.SHOOTOUT_OUT ? resolve(env.SHOOTOUT_OUT) : out;
      const marked = Date.now();
      writeFileSync(join(shootoutOut, 'ingest-complete'), JSON.stringify({ cell: def.id, realizations: Object.fromEntries(realizations), at: new Date().toISOString() }) + '\n');
      if (env.SHOOTOUT_SNAPSHOT_DIR && !restored && def.runner === 'shim') await awaitSnapshot(join(shootoutOut, 'realization', 'realization.json'), marked, opts.snapshotTimeoutMs ?? 4 * 3_600_000);
    }

    // ─── Phase 2: questions ───
    for (const convId of convIds) {
      const rid = realizations.get(convId);
      if (!rid || stopped) break;
      if (live.has(rid)) await meter.tail(slot, { id: rid, ns: sanitizer.ns(convId) });
      await hosting?.stage(`questions:${convId}`);
      await runQuestions(rid, convId);
      if (def.idle_window?.worlds.includes(convId) && live.has(rid)) {
        await hosting?.stage(`idle:${convId}`);
        // A job whose cadence is longer than the window runs once through its documented trigger first, metered on its own key.
        const triggers = [];
        for (const j of def.idle_window.jobs.filter(j => j.trigger)) {
          const t1 = Date.now();
          const run = await meter.around(slot, `tail:trigger:${rid}:${j.trigger}`, 'background_tail', async () => {
            if (!system.trigger) throw new Error(`${def.system} has no trigger route`);
            const result = await system.trigger(sanitizer.ns(convId), j.trigger!, opts.triggerTimeoutS ?? 7200);
            if (typeof result.exit === 'number' && result.exit !== 0) throw new Error(`trigger ${j.trigger} exited ${result.exit}: ${String(result.stderr_tail ?? '').slice(-200)}`);
            return result;
          });
          triggers.push({ job: j.job, trigger: j.trigger, cadence_minutes: j.cadence_minutes, ms: Date.now() - t1, usd: run.meter?.usd ?? null, requests: run.meter?.requests ?? null,
            unpriced: run.meter?.unpriced ?? null, by_model: run.meter?.byModel ?? null, result: run.value ?? null, error: run.error ? String((run.error as Error).message ?? run.error).slice(0, 300) : null });
        }
        const ms = opts.idleWindowMs ?? def.idle_window.ms;
        const t0 = Date.now();
        const idle = await meter.around(slot, `tail:idle:${rid}`, 'background_tail', () => Bun.sleep(ms));
        writeAtomic(join(staging.dir(rid), 'idle.json'), JSON.stringify({ realization_id: rid, conversation: convId, planned_ms: ms, ms: Date.now() - t0, usd: idle.meter?.usd ?? null,
          requests: idle.meter?.requests ?? null, unpriced: idle.meter?.unpriced ?? null, by_model: idle.meter?.byModel ?? null, jobs: def.idle_window.jobs, ...(triggers.length ? { triggers } : {}) }) + '\n');
      }
    }
  } finally {
    await hosting?.stop();
    try { await meter.tail(slot, null); } catch { /* the proxy is gone; its own summary keeps the slot's spend */ }
    try { await system.close?.(); } catch { /* closing is best effort */ }
  }

  const armResults = publishCell(def, arms, [out], out, { instrument, selected, invalidReasons, configs, capabilities, stopped, maxAttempts, upstream });
  let share: ShareResult | undefined;
  if (shard.count > 1) {
    const mineQs = new Set(selected.filter(q => convIds.includes(q.conversation)).map(q => q.id));
    const gaps = arms.map(a => {
      const dir = join(out, 'cells', a.cell_id);
      const qs = new Set([...armQs.get(a.id)!].filter(id => mineQs.has(id)));
      const rows = new Set(readLines<Q1Row>(join(dir, 'rows.ndjson')).filter(r => qs.has(r.id)).map(r => r.id));
      const ans = readRecords(join(dir, 'answers.ndjson'), 'answer').filter(x => qs.has(x.question_id));
      const judged = new Set(readRecords(join(dir, 'judgments.ndjson'), 'judgment').filter(j => j.judge_replicate === 0).map(j => `${j.answer_id}|${j.instrument_id}`));
      const promised = a.mode === 'retrieval-only' ? 0 : readersOf.get(a.id)!.reduce((n, r) => n + (a.reader_replicates[r] ?? 1), 0) * qs.size;
      return { cell_id: a.cell_id, rows_missing: qs.size - rows.size, answers_missing: Math.max(0, promised - ans.length), unjudged: ans.filter(x => JUDGED.has(x.outcome) && !requiredJudges(a, x, instrument, def).every(j => judged.has(`${x.answer_id}|${j.instrument_id}`))).length };
    });
    share = { shard: `${shard.index}/${shard.count}`, questions: mineQs.size, complete: !stopped && !invalidReasons.length && gaps.every(g => !g.rows_missing && !g.answers_missing && !g.unjudged), gaps: gaps.filter(g => g.rows_missing || g.answers_missing || g.unjudged) };
  }
  return { cell: def.id, out, status: invalidReasons.length ? 'invalid' : armResults.every(a => a.status === 'complete') && !stopped ? 'complete' : 'partial', arms: armResults, stopped, invalid_reasons: invalidReasons, ...(share ? { share } : {}) };

  // ─── Ingest ───
  async function ingestConversation(rid: string, convId: string, attempt: number, fresh = false, priorSnapshotSha: string | null = null): Promise<'ok' | 'stopped'> {
    const conv = byConv.get(convId)!;
    const ns = sanitizer.ns(convId);
    staging.event({ realization_id: rid, conversation: convId, attempt, event: 'started', at: new Date().toISOString() });
    const plan = ingestPlan(conv);
    const sessionsSha = (brainSnapshotDir || exportBrainSnapshot)
      ? sessionsDigest(plan.map(p => ({ source_id: p.input.source_id, event_time: p.event_time, turns: p.input.turns })))
      : '';

    const readPinnedChecksum = (rootDir: string, cliSha: string | null, allowMissingEntry = false): string | null => {
      let expectedSha = cliSha;
      const perConvPinPath = join(rootDir, 'checksums.d', `${convId}.sha256`);
      let fromPerConv: string | null = null;
      if (existsSync(perConvPinPath)) {
        const raw = readFileSync(perConvPinPath, 'utf8').trim();
        if (!/^[0-9a-f]{64}$/i.test(raw)) {
          throw refuse({ code: 'PREFLIGHT_FAILED', message: `invalid sha256 in ${perConvPinPath}`, why: 'per-conversation snapshot checksum files must hold a valid 64-hex sha256', fix: { next: 'report' } });
        }
        fromPerConv = raw;
        if (expectedSha && fromPerConv !== expectedSha) {
          throw refuse({ code: 'PREFLIGHT_FAILED', message: `snapshot_sha256 checksum mismatch for ${convId}: pinned sha (${expectedSha.slice(0, 12)}) != checksums.d (${fromPerConv.slice(0, 12)})`, why: 'pinned snapshot hashes must agree', fix: { next: 'report' } });
        }
        expectedSha = expectedSha ?? fromPerConv;
      }
      const checksumsPath = join(rootDir, 'checksums.json');
      if (!existsSync(checksumsPath)) return expectedSha;
      let parsed: unknown;
      try { parsed = JSON.parse(readFileSync(checksumsPath, 'utf8')); }
      catch (e) { throw refuse({ code: 'PREFLIGHT_FAILED', message: `unreadable checksums.json in ${rootDir}: ${(e as Error).message}`, why: 'snapshot checksums must parse cleanly before reuse', fix: { next: 'report' } }); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `invalid checksums.json in ${rootDir}: expected a JSON object mapping conversation ids to sha256 hashes`, why: 'snapshot checksums must be a valid map before reuse', fix: { next: 'report' } });
      }
      const fromFile = (parsed as Record<string, unknown>)[convId];
      if (fromFile === undefined && allowMissingEntry) return expectedSha;
      if (typeof fromFile !== 'string' || !/^[0-9a-f]{64}$/i.test(fromFile)) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `checksums.json in ${rootDir} is missing a valid 64-hex sha256 entry for ${convId}`, why: 'when checksums.json is present, every reused conversation must match a pinned sha256', fix: { next: 'report' } });
      }
      if (expectedSha && fromFile !== expectedSha) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `snapshot_sha256 checksum mismatch for ${convId}: pinned sha (${expectedSha.slice(0, 12)}) != checksums.json (${fromFile.slice(0, 12)})`, why: 'pinned snapshot hashes must agree', fix: { next: 'report' } });
      }
      return expectedSha ?? fromFile;
    };

    const recordPinnedChecksum = (rootDir: string, snapshotSha256: string) => {
      mkdirSync(join(rootDir, 'checksums.d'), { recursive: true });
      const perConvPinPath = join(rootDir, 'checksums.d', `${convId}.sha256`);
      if (existsSync(perConvPinPath)) {
        const prev = readFileSync(perConvPinPath, 'utf8').trim();
        if (prev && prev !== snapshotSha256) {
          throw refuse({ code: 'PREFLIGHT_FAILED', message: `checksums.d/${convId}.sha256 already pins ${prev.slice(0, 12)}, refusing to overwrite with ${snapshotSha256.slice(0, 12)}`, why: 'exported brain snapshots are immutable once recorded', fix: { next: 'report' } });
        }
      } else {
        const tmpPin = `${perConvPinPath}.${process.pid}.${randomUUID()}.tmp`;
        writeFileSync(tmpPin, `${snapshotSha256}\n`);
        renameSync(tmpPin, perConvPinPath);
      }
      const checksumsPath = join(rootDir, 'checksums.json');
      const lockPath = join(rootDir, 'checksums.json.lock');
      let fd: number | null = null;
      const deadline = Date.now() + 10_000;
      while (fd === null) {
        try {
          fd = openSync(lockPath, 'wx');
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code !== 'EEXIST') throw e;
          try {
            if (Date.now() - statSync(lockPath).mtimeMs > 30_000) unlinkSync(lockPath);
          } catch {}
          if (Date.now() > deadline) {
            throw refuse({ code: 'PREFLIGHT_FAILED', message: `timed out waiting for ${lockPath}`, why: 'concurrent checksums.json updates must serialize cleanly', fix: { next: 'report' } });
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        }
      }
      try {
        let existing: Record<string, string> = {};
        if (existsSync(checksumsPath)) {
          let parsed: unknown;
          try { parsed = JSON.parse(readFileSync(checksumsPath, 'utf8')); }
          catch (e) { throw refuse({ code: 'PREFLIGHT_FAILED', message: `unreadable checksums.json in ${rootDir}: ${(e as Error).message}`, why: 'corrupt checksums.json cannot be overwritten silently', fix: { next: 'report' } }); }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw refuse({ code: 'PREFLIGHT_FAILED', message: `invalid checksums.json in ${rootDir}: expected a JSON object`, why: 'corrupt checksums.json cannot be overwritten silently', fix: { next: 'report' } });
          }
          existing = { ...(parsed as Record<string, string>) };
        }
        if (existing[convId] && existing[convId] !== snapshotSha256) {
          throw refuse({ code: 'PREFLIGHT_FAILED', message: `checksums.json already pins ${convId} to ${existing[convId].slice(0, 12)}, refusing to overwrite with ${snapshotSha256.slice(0, 12)}`, why: 'exported brain snapshots are immutable once recorded', fix: { next: 'report' } });
        }
        if (existing[convId] !== snapshotSha256) {
          existing[convId] = snapshotSha256;
          const sorted = Object.fromEntries(Object.entries(existing).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
          const tmp = `${checksumsPath}.${process.pid}.${randomUUID()}.tmp`;
          writeFileSync(tmp, JSON.stringify(sorted, null, 2) + '\n');
          renameSync(tmp, checksumsPath);
        }
      } finally {
        try { closeSync(fd); } catch {}
        try { unlinkSync(lockPath); } catch {}
      }
    };

    const loadSnapshotRealization = async (
      targetSnapDir: string,
      expectedSourceCellId: string,
      expectedSha: string | null,
      provenanceMode: BrainSnapshotProvenance['mode'],
    ) => {
      if (!(system instanceof GbrainAgentSystem)) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `cell ${def.id} cannot load a brain snapshot: system is not GbrainAgentSystem`, why: 'verified brain-snapshot reuse requires GbrainAgentSystem', fix: { next: 'report' } });
      }
      const t0 = performance.now();
      let manifest;
      try {
        manifest = await system.loadVerifiedBrainSnapshot(ns, {
          snapshotDir: targetSnapDir,
          conversationId: convId,
          sessionsSha256: sessionsSha,
          upstreamKeyless: upstream.keyless,
          expectedSourceCellId,
          expectedSnapshotSha256: expectedSha,
          expectedSourceIds: plan.map(p => p.input.source_id),
        });
      } catch (e) {
        throw refuse({
          code: 'PREFLIGHT_FAILED',
          message: `failed to load verified read-only brain snapshot for ${convId}: ${(e as Error).message}`,
          why: 'snapshot-backed runs fail closed on any missing, tampered, wrong-build, wrong-conversation, or mismatched-mode snapshot',
          fix: { next: 'report', user_message: `verify ${targetSnapDir} matches ${def.id} and rerun` },
        });
      }
      const reusedF6 = manifest.f6_build
        ? { ...(manifest.f6_build as F6BuildSummary), reused_snapshot: true, snapshot_sha256: manifest.snapshot_sha256, source_cell_id: manifest.source_cell_id }
        : undefined;
      const snapProvenance: BrainSnapshotProvenance = {
        mode: provenanceMode,
        source_cell_id: manifest.source_cell_id,
        snapshot_sha256: manifest.snapshot_sha256,
        files_sha256: manifest.files_sha256,
        sessions_sha256: manifest.sessions_sha256,
        gbrain_package_sha256: manifest.gbrain_build.package_sha256,
        pages_sha256: manifest.pages_sha256,
      };
      const ingest: IngestSummary = {
        sessions: plan.length,
        failed_sessions: 0,
        synthetic_times: plan.filter(p => p.synthetic_time).length,
        messages: plan.reduce((s, p) => s + p.input.turns.length, 0),
        ingested_tokens: 0,
        wall_ms: Math.round(performance.now() - t0),
        write_ms: { p50: null, p95: null, total: 0 },
        finish: { ready: true, waited_ms: 0, completeness: 'known', ...(reusedF6 ? { f6_build: reusedF6 } : {}) },
        readiness_probe: 'brain-snapshot-verified',
        degraded: false,
        errors: [],
      };
      staging.event({
        realization_id: rid,
        conversation: convId,
        attempt,
        event: 'ingested',
        at: new Date().toISOString(),
        restored_from: `brain-snapshot:${manifest.snapshot_sha256}`,
        brain_snapshot: snapProvenance,
        ingest,
        probes: [],
      });
      return manifest;
    };

    if (brainSnapshotDir) {
      if (!convId || convId === '.' || convId === '..' || /[\\/\0]/.test(convId)) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `unsafe conversation id for brain snapshot lookup: ${JSON.stringify(convId)}`, why: 'conversation ids must be safe single path segments', fix: { next: 'report' } });
      }
      const perConvDir = join(brainSnapshotDir, convId);
      const targetSnapDir = existsSync(join(perConvDir, 'snapshot.json')) ? perConvDir
        : existsSync(join(brainSnapshotDir, 'snapshot.json')) ? brainSnapshotDir : perConvDir;
      if (priorSnapshotSha && brainSnapshotSha256 && priorSnapshotSha !== brainSnapshotSha256) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `resume snapshot mismatch for ${convId}: prior realization used ${priorSnapshotSha.slice(0, 12)}, CLI requested ${brainSnapshotSha256.slice(0, 12)}`, why: 'resuming a shard cannot carry forward answers from a different brain snapshot', fix: { next: 'report' } });
      }
      const expectedSha = readPinnedChecksum(brainSnapshotDir, priorSnapshotSha ?? brainSnapshotSha256, false);
      await loadSnapshotRealization(targetSnapDir, def.brain_snapshot_reuse!.source_cell, expectedSha, 'read-only-reuse');
      return 'ok';
    }
    if (exportBrainSnapshot) {
      if (!convId || convId === '.' || convId === '..' || /[\\/\0]/.test(convId)) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `unsafe conversation id for brain snapshot export: ${JSON.stringify(convId)}`, why: 'conversation ids must be safe single path segments', fix: { next: 'report' } });
      }
      const perConvDir = join(exportBrainSnapshot, convId);
      if (existsSync(join(perConvDir, 'snapshot.json'))) {
        if (fresh) {
          throw refuse({
            code: 'PREFLIGHT_FAILED',
            message: `--fresh-before cannot overwrite existing immutable brain snapshot at ${perConvDir}`,
            why: 'exported brain snapshots are immutable once written; point --export-brain-snapshot at a fresh directory for a fresh re-ingest',
            fix: { next: 'report', user_message: 'pass a fresh --export-brain-snapshot directory for a --fresh-before rerun' },
          });
        }
        // Producer resume: reload this cell's own verified snapshot instead of re-paying F6 ingest and failing on overwrite.
        const expectedSha = readPinnedChecksum(exportBrainSnapshot, priorSnapshotSha, true);
        const manifest = await loadSnapshotRealization(perConvDir, def.id, expectedSha, 'exported');
        recordPinnedChecksum(exportBrainSnapshot, manifest.snapshot_sha256);
        return 'ok';
      } else if (priorSnapshotSha && !fresh) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `missing prior brain snapshot ${priorSnapshotSha.slice(0, 12)} at ${perConvDir}`, why: 'resuming a producer shard without its prior snapshot would mix answers across two brains; pass --fresh-before to re-ingest from scratch', fix: { next: 'report' } });
      }
    }
    const heldBack = def.probes.held_back ?? 0;
    const bulk = heldBack ? plan.slice(0, Math.max(0, plan.length - heldBack)) : plan;
    const sample = probedConversation(convId, [...byConv.keys()], def.probes) ? probeSample(bulk, def.probes.sample, `${def.probes.seed}|${convId}`) : new Map<number, 'last' | 'sample'>();
    const grep = heldBack && system instanceof FileAgentSystem ? system : null;
    const canProbe = probeable(capabilities) || !!grep;
    const fixed = heldBack ? policyFor('vendor-default') : policyFor(identities.size ? [...identities.keys()][0] : 'fixed-evidence');
    const errors: IngestSummary['errors'] = [];
    const writes: number[] = [];
    let failed = 0, synthetic = 0, messages = 0, tokens = 0, contentTokens = 0;
    let bulkWallMs: number | null = null;
    /** Held-back probe cells: each bulk write's wall-clock window and content tokens, so history growth can price the first and last quarter. */
    const bulkWrites: Array<{ i: number; source_id: string; start_at: string; end_at: string; content_tokens: number }> = [];
    const probes: Array<Promise<ProbeRecord>> = [];
    /** Set once /finish has returned: the store is as queryable as it will get, so a probe whose next poll misses is missed. */
    let drained = false;
    const probe = async (step: { input: SessionInput }, kind: 'last' | 'sample', t0: number): Promise<ProbeRecord> => {
      const base = { realization_id: rid, source_id: step.input.source_id, kind };
      if (!canProbe) return { ...base, status: 'not-measurable', write_start_to_queryable_ms: null, polls: 0 };
      const passage = passageOf(step.input);
      const deadline = t0 + (opts.probeTimeoutMs ?? 900_000);
      let polls = 0;
      while (true) {
        polls++;
        const last = drained;
        try {
          const res = await landingRead(system, ns, passage, fixed, capabilities);
          if (res.items.some(i => i.source_ids.includes(step.input.source_id))) return { ...base, status: 'found', write_start_to_queryable_ms: Math.round((performance.now() - t0) * 10) / 10, polls };
        } catch { /* a vendor error is polled again until the deadline */ }
        if (last || performance.now() >= deadline) return { ...base, status: 'missed', write_start_to_queryable_ms: null, polls };
        await Bun.sleep(opts.probeIntervalMs ?? 2000);
      }
    };
    /** Held-back probe cells: passages being searched, registered with the proxy so their searches are labelled probe. */
    const labelled = new Map<string, number>();
    const label = async (passage: string, delta: 1 | -1) => {
      const n = (labelled.get(passage) ?? 0) + delta;
      if (n > 0) labelled.set(passage, n); else labelled.delete(passage);
      await meter.probe(slot, labelled.size ? [...labelled.keys()] : null);
    };
    const horizonMs = opts.probeTimeoutMs ?? 600_000;
    const idleCheck = () => awaitIdle({
      pending: async () => null,
      lastRequestAt: async () => { const a = await meter.activity(slot); return a ? (a.inflight > 0 ? Date.now() : a.last_ms) : null; },
      quietMs: opts.idleQuietMs ?? 60_000, maxMs: opts.idleMaxMs ?? CS1_IDLE_MAX_MS,
    });
    const search = async (passage: string, sourceId: string): Promise<{ found: boolean; unattributed: number }> => {
      if (grep) return { found: (await grep.grepSources(ns, passage)).includes(sourceId), unattributed: 0 };
      const res = await system.retrieve(ns, { text: passage, query_time: null }, fixed);
      return { found: res.items.some(i => i.source_ids.includes(sourceId)), unattributed: res.items.filter(i => !i.source_ids.length).length };
    };
    /** One write-to-queryable probe: search every second from the write's return until a returned poll names the session or returns at or after the horizon. */
    const writeProbe = async (input: SessionInput, kind: WriteProbe['kind'], w0: number, startedIdle: boolean, idleWaited: number | null): Promise<WriteProbe> => {
      const passage = probePassage(input.turns);
      const polls: Poll[] = [];
      const errors: string[] = [];
      if (passage !== null) {
        await label(passage, 1);
        try {
          while (true) {
            let poll: Poll;
            try { const r = await search(passage, input.source_id); poll = { at_ms: Math.round((performance.now() - w0) * 10) / 10, ...r }; }
            catch (e) { poll = { at_ms: Math.round((performance.now() - w0) * 10) / 10, error: (e as Error).message.slice(0, 200) }; errors.push(poll.error); }
            polls.push(poll);
            if (('found' in poll && poll.found) || poll.at_ms >= horizonMs) break;
            await Bun.sleep(opts.probeIntervalMs ?? 1000);
          }
        } finally { await label(passage, -1); }
      }
      const rec = probeRecord(input.source_id, polls, startedIdle, horizonMs);
      let miss: WriteProbe['miss'] = null;
      let missIdle: boolean | null = null;
      if (rec.status === 'missed' && kind === 'held-back' && passage !== null) {
        missIdle = (await idleCheck()).idle;
        await label(passage, 1);
        try { miss = (await search(passage, input.source_id)).found ? 'late' : 'never'; }
        catch (e) { errors.push((e as Error).message.slice(0, 200)); }
        finally { await label(passage, -1); }
      }
      return { ...rec, realization_id: rid, kind, miss, miss_idle: missIdle, idle_waited_ms: idleWaited, poll_errors: errors.slice(0, 20) };
    };
    /** A probe whose write threw or reported errors: errored, never polled, so a failed write is never a miss. */
    const writeFailedProbe = (input: SessionInput, kind: WriteProbe['kind'], startedIdle: boolean, idleWaited: number | null): WriteProbe =>
      ({ ...probeRecord(input.source_id, [], startedIdle, horizonMs), realization_id: rid, kind, miss: null, miss_idle: null, idle_waited_ms: idleWaited, poll_errors: [`write failed: ${errors.at(-1)?.message ?? 'unknown'}`.slice(0, 200)] });
    const bulkProbes: Array<Promise<WriteProbe>> = [];
    const t0 = performance.now();
    let importError: string | null = null;
    await hosting?.stage(null);
    await meter.tail(slot, { id: rid, ns });
    const ran = await meter.around(slot, `ingest:${ns}`, 'ingest', async () => {
      await system.reset(ns);
      await meter.phase(slot, 'commit');
      for (const [i, step] of bulk.entries()) {
        if (step.synthetic_time) synthetic++;
        messages += step.input.turns.length;
        tokens += encodingCount('cl100k_base', step.input.turns.map(t => `${t.speaker}: ${t.content}`).join('\n'));
        const sessionTokens = heldBack ? encodingCount('cl100k_base', step.input.turns.map(t => t.content).join('\n')) : 0;
        contentTokens += sessionTokens;
        const failedBefore = failed;
        const startAt = new Date().toISOString();
        const w0 = performance.now();
        try {
          const res = await system.ingestSession(ns, step.input, step.event_time);
          writes.push(res.service_ms ?? performance.now() - w0);
          if (res.errors.length || res.completeness === 'degraded') { failed++; errors.push({ source_id: step.input.source_id, kind: res.errors.length ? 'reported' : 'degraded', message: (res.errors.map(String).join('; ') || `completeness ${res.completeness}`).slice(0, 300) }); }
        } catch (e) {
          if (e instanceof SanitizerLeakError) { importError = e.message; invalidReasons.push(`sanitizer tripwire during ingest: ${e.message}`); break; }
          if (isBudgetError(e)) { importError = `budget: ${String((e as Error).message ?? e).slice(0, 200)}`; break; }
          failed++;
          errors.push({ source_id: step.input.source_id, kind: (e as { kind?: string }).kind ?? 'product_error', message: (e as Error).message.slice(0, 300) });
        }
        if (heldBack) bulkWrites.push({ i, source_id: step.input.source_id, start_at: startAt, end_at: new Date().toISOString(), content_tokens: sessionTokens });
        const kind = sample.get(i);
        if (kind && heldBack && canProbe) bulkProbes.push(failed > failedBefore ? Promise.resolve(writeFailedProbe(step.input, 'bulk', false, null)) : writeProbe(step.input, 'bulk', w0, false, null));
        else if (kind) probes.push(probe(step, kind, w0));
      }
      await meter.phase(slot, 'background');
      let finish: IngestSummary['finish'] = { ready: false, waited_ms: 0, completeness: 'not reached' };
      if (!importError) {
        try {
          const f = await system.finishIngest(ns, opts.finishTimeoutS ?? finishTimeoutFor(def));
          const liabilities = f.raw?.background_liabilities as BackgroundLiabilities | undefined;
          const build = f.raw?.f6_build as F6BuildSummary | undefined;
          finish = { ready: f.ready, waited_ms: f.waited_ms, completeness: f.completeness, ...(liabilities ? { background_liabilities: liabilities } : {}), ...(build ? { f6_build: build } : {}) };
        } catch (e) {
          const msg = String((e as Error).message ?? e);
          if (isBudgetError(e)) importError = `budget: ${msg.slice(0, 200)}`;
          else if (def.runner === 'in-process' && def.system === 'gbrain-defaults' && def.launch?.env.GBRAIN_F6 === '1') importError = `f6_build: ${msg.slice(0, 200)}`;
          finish = { ready: false, waited_ms: 0, completeness: `error: ${msg.slice(0, 200)}` };
        }
      }
      if (!importError && def.runner === 'in-process' && def.system === 'gbrain-defaults' && def.launch?.env.GBRAIN_F6 === '1' && !finish.ready) {
        importError = `f6_build: ${finish.completeness.slice(0, 200)}`;
      }
      if (finish.ready) drained = true;
      bulkWallMs = Math.round(performance.now() - t0);
      const probeRecords = await Promise.all(probes);
      const bulkRecords = await Promise.all(bulkProbes);
      await meter.phase(slot, null);
      return { finish, probeRecords, bulkRecords };
    });
    if (ran.value?.finish.ready) await hosting?.stage(`drained:${convId}`);
    let calibration: ProbeCalibration | undefined;
    const heldRecords: WriteProbe[] = [];
    if (heldBack && canProbe && !importError && !ran.error && ran.value?.finish.ready) {
      const f = ran.value.finish;
      const finishedDrained = finishDrained({ ready: f.ready, raw: { background_liabilities: f.background_liabilities as { drained?: boolean } | undefined } });
      await hosting?.stage(`probes:${convId}`);
      const picks = bulk.map(s => ({ s, k: hashKey(`${def.probes.seed}|${convId}|calibration`, s.input.source_id) })).sort((a, b) => (a.k < b.k ? -1 : 1))
        .map(x => ({ id: x.s.input.source_id, passage: probePassage(x.s.input.turns) })).filter((x): x is { id: string; passage: string } => x.passage !== null).slice(0, 10);
      const before = await idleCheck();
      const cal = await meter.around(slot, `calibration:${ns}`, 'ingest', async () => {
        await meter.probe(slot, picks.map(p => p.passage));
        let errored = 0;
        try {
          for (const p of picks) { try { await search(p.passage, p.id); } catch { errored++; } }
          return { errored, started_idle: before.idle && finishedDrained, ...(await idleCheck()) };
        } finally { await meter.probe(slot, null); }
      });
      calibration = { drained: finishedDrained, started_idle: cal.value?.started_idle ?? false, searches: picks.length, errored: cal.value?.errored ?? picks.length, idle: cal.value?.idle ?? false, waited_ms: cal.value?.waited_ms ?? 0,
        requests: cal.meter?.requests ?? null, by_phase: cal.meter?.byPhase ?? null, unlabelled_routes: cal.meter?.byPhase ? unlabelledMeterRoutes(cal.meter.byPhase) : cal.meter?.requests === 0 ? [] : null };
      const held = await meter.around(slot, `ingest:${ns}#held-back`, 'ingest', async () => {
        for (const step of plan.slice(bulk.length)) {
          const idle = await idleCheck();
          if (step.synthetic_time) synthetic++;
          messages += step.input.turns.length;
          tokens += encodingCount('cl100k_base', step.input.turns.map(t => `${t.speaker}: ${t.content}`).join('\n'));
          contentTokens += encodingCount('cl100k_base', step.input.turns.map(t => t.content).join('\n'));
          const failedBefore = failed;
          await meter.phase(slot, 'commit');
          const w0 = performance.now();
          try {
            const res = await system.ingestSession(ns, step.input, step.event_time);
            writes.push(res.service_ms ?? performance.now() - w0);
            if (res.errors.length || res.completeness === 'degraded') { failed++; errors.push({ source_id: step.input.source_id, kind: res.errors.length ? 'reported' : 'degraded', message: (res.errors.map(String).join('; ') || `completeness ${res.completeness}`).slice(0, 300) }); }
          } catch (e) {
            if (e instanceof SanitizerLeakError) { importError = e.message; invalidReasons.push(`sanitizer tripwire during ingest: ${e.message}`); break; }
            if (isBudgetError(e)) { importError = `budget: ${String((e as Error).message ?? e).slice(0, 200)}`; break; }
            failed++;
            errors.push({ source_id: step.input.source_id, kind: (e as { kind?: string }).kind ?? 'product_error', message: (e as Error).message.slice(0, 300) });
          }
          await meter.phase(slot, 'background');
          const startedIdle = idle.idle && finishedDrained;
          heldRecords.push(failed > failedBefore ? writeFailedProbe(step.input, 'held-back', startedIdle, idle.waited_ms) : await writeProbe(step.input, 'held-back', w0, startedIdle, idle.waited_ms));
        }
        await meter.phase(slot, null);
      });
      const heldLeaseRefusals = held.meter?.refused?.budget ?? 0;
      if (heldLeaseRefusals) importError = proxyBudgetRefusal(held.meter, heldLeaseRefusals, 'held-back ingest');
      if (held.error) importError ??= (held.error as Error).message.slice(0, 300);
    }
    const ingestLeaseRefusals = ran.meter?.refused?.budget ?? 0;
    if (ingestLeaseRefusals) importError = proxyBudgetRefusal(ran.meter, ingestLeaseRefusals, 'ingest');
    if (ran.error) importError ??= (ran.error as Error).message.slice(0, 300);
    if (importError?.startsWith('budget:') || importError?.startsWith('f6_build:')) { stopped = importError; return 'stopped'; }
    const finish = ran.value?.finish ?? { ready: false, waited_ms: 0, completeness: `error: ${importError}` };
    const probeRecords = ran.value?.probeRecords ?? [];
    const writeProbes = [...(ran.value?.bulkRecords ?? []), ...heldRecords];
    const probed = canProbe && !grep && !importError && finish.ready ? await meter.around(slot, `probe:${ns}`, 'ingest', () => readinessProbe(system, ns, plan.at(-1)?.input, fixed, capabilities)) : null;
    const barrier = !canProbe ? 'not-measurable' : probed ? probed.value ?? 'missed' : 'skipped';
    const ingest: IngestSummary = {
      sessions: plan.length, failed_sessions: failed, synthetic_times: synthetic, messages, ingested_tokens: tokens,
      ...(heldBack ? { content_tokens: contentTokens, ...(bulkWallMs !== null ? { bulk_wall_ms: bulkWallMs } : {}) } : {}), wall_ms: Math.round(performance.now() - t0),
      write_ms: { p50: pct(writes, 50), p95: pct(writes, 95), total: Math.round(writes.reduce((s, x) => s + x, 0)) }, finish, readiness_probe: barrier,
      degraded: !!importError || failed / Math.max(1, plan.length) > 0.01 || !finish.ready || barrier === 'missed', errors: errors.slice(0, 200),
    };
    let exportedProvenance: BrainSnapshotProvenance | undefined;
    if (exportBrainSnapshot && !ingest.degraded && finish.ready && system instanceof GbrainAgentSystem) {
      if (!convId || convId === '.' || convId === '..' || /[\\/\0]/.test(convId)) {
        throw refuse({ code: 'PREFLIGHT_FAILED', message: `unsafe conversation id for brain snapshot export: ${JSON.stringify(convId)}`, why: 'conversation ids must be safe single path segments', fix: { next: 'report' } });
      }
      const exported = await system.exportBrainSnapshot(ns, {
        outDir: join(exportBrainSnapshot, convId),
        conversationId: convId,
        sessionsSha256: sessionsSha,
        sourceCellId: def.id,
        upstreamKeyless: upstream.keyless,
      });
      recordPinnedChecksum(exportBrainSnapshot, exported.snapshot_sha256);
      exportedProvenance = {
        mode: 'exported',
        source_cell_id: def.id,
        snapshot_sha256: exported.snapshot_sha256,
        files_sha256: exported.files_sha256,
        sessions_sha256: exported.sessions_sha256,
        gbrain_package_sha256: exported.gbrain_build.package_sha256,
        pages_sha256: exported.pages_sha256,
      };
    }
    writeAtomic(join(staging.dir(rid), 'readiness.ndjson'), probeRecords.map(p => JSON.stringify(p) + '\n').join(''));
    if (heldBack) writeAtomic(join(staging.dir(rid), 'write-probes.ndjson'), writeProbes.map(p => JSON.stringify(p) + '\n').join(''));
    if (heldBack) writeAtomic(join(staging.dir(rid), 'writes.ndjson'), bulkWrites.map(w => JSON.stringify(w) + '\n').join(''));
    staging.event({ realization_id: rid, conversation: convId, attempt, event: 'ingested', at: new Date().toISOString(), ingest, probes: probeRecords, ...(exportedProvenance ? { brain_snapshot: exportedProvenance } : {}), ...(heldBack ? { ns, write_probes: writeProbes, ...(calibration ? { calibration } : {}) } : {}) });
    return 'ok';
  }

  // ─── Questions ───
  async function runQuestions(rid: string, convId: string): Promise<void> {
    const conv = byConv.get(convId)!;
    const ns = sanitizer.ns(convId);
    const dir = staging.dir(rid);
    const isLive = live.has(rid);
    const plan = ingestPlan(conv);
    const lastEventTime = plan.map(p => p.event_time).filter((t): t is string => !!t).sort().pop() ?? null;
    const { fallbackDate, sessById } = readerSessions(conv, plan);
    const ingested = new Set(plan.map(p => p.input.source_id));
    const sessionOf = (src: string) => { const id = sanitizer.sessionOf(ns, src); return id ? sessById.get(id) : undefined; };
    const degraded = staging.latest(convId)?.ingest?.degraded ?? false;
    const retrievalsPath = join(dir, 'retrievals.ndjson');
    const retrievals = latestBy<StagedRetrieval>(retrievalsPath, r => r.key);
    const answers = new RecordLog(join(dir, 'answers.ndjson'), 'answer', weeklyRun);
    const judgments = new RecordLog(join(dir, 'judgments.ndjson'), 'judgment', weeklyRun);
    const appendAnswer = answerAppender(dir, answers, maxAttempts);
    const rowBuffer: Q1Row[] = [];
    const flush = () => {
      if (rowBuffer.length) appendFileSync(join(dir, 'attempts.ndjson'), rowBuffer.splice(0).map(r => JSON.stringify(r) + '\n').join(''));
      publishCell(def, arms, [out], out, { instrument, selected, invalidReasons, configs, capabilities, stopped, maxAttempts, upstream });
    };

    const retrieve = async (q: MemoryQuestion, mode: string): Promise<StagedRetrieval | null> => {
      const key = `${q.id}|${mode}`;
      const prior = retrievals.get(key);
      if (prior && (FINAL.has(prior.outcome) || prior.attempt >= maxAttempts)) return prior;
      if (!isLive) return prior ?? null;
      const once = async () => {
        const pq = sanitizer.question(q, lastEventTime);
        const t0 = performance.now();
        await meter.phase(slot, 'query');
        const r = await meter.around(slot, `q:${q.id}:${mode}`, 'retrieval', () => system.retrieve(ns, pq, policyFor(mode)));
        await meter.phase(slot, null);
        const harness = Math.round((performance.now() - t0) * 10) / 10;
        const base = { key, question_id: q.id, policy: mode, attempt: (prior?.attempt ?? 0) + 1, items: [] as Item[], applied_settings: {}, truncated: false, latency_ms: null, harness_ms: harness, query_time: pq.query_time, at: new Date().toISOString() };
        const fail = (e: unknown): StagedRetrieval => {
          if (e instanceof SanitizerLeakError) invalidReasons.push(`sanitizer tripwire during retrieval: ${e.message}`);
          const f = failureRow({ id: q.id, conversation: q.conversation, category: q.category, abstention: q.abstention, gold_count: q.gold.length }, e);
          return { ...base, outcome: f.outcome!, error: String(f.error), error_kind: f.error_kind };
        };
        if (r.error !== undefined) return { staged: fail(r.error), meter: r.meter };
        try { validateSources(r.value!.items, ingested); } catch (e) { return { staged: fail(e), meter: r.meter }; }
        return { meter: r.meter, staged: { ...base, outcome: degraded ? 'ingest_degraded' as const : 'scored' as const, items: r.value!.items, applied_settings: r.value!.applied_settings, truncated: r.value!.truncated, latency_ms: Math.round((r.value!.service_ms ?? harness) * 10) / 10 } };
      };
      let res = await once();
      if (res.staged.outcome === 'retrieval_error' && res.meter && upstreamTrouble(res.meter)) res = await once();
      if (/budget/i.test(res.staged.error ?? '') && res.staged.outcome === 'budget_not_run') stopped = `budget: ${res.staged.error}`;
      appendFileSync(retrievalsPath, JSON.stringify(res.staged) + '\n');
      retrievals.set(key, res.staged);
      return res.staged;
    };

    const judgeOne = async (q: MemoryQuestion, a: AnswerRecord, arm: ArmDefinition) => {
      if (!JUDGED.has(a.outcome)) return;
      const perReader = arm.frontier?.per_reader === true;
      const tasks: Array<{ judgeModel: string; instrumentId: string; settings?: JudgeSettings; view?: 'gating' | 'descriptive' }> = def.descriptive_view === false ? [] : [{ judgeModel: instrument.canonical_judge, instrumentId: instrument.id, ...(perReader ? { view: 'descriptive' as const } : {}) }];
      if (opts.frontier !== false && a.replicate === 0 && inFrontierSample(arm, q.id)) for (const j of frontierJudgesFor(arm, a.reader)) tasks.push({ judgeModel: j, instrumentId: frontierInstrumentId(instrument.id, j), ...(perReader ? { view: 'gating' as const, ...(arm.frontier!.settings ? { settings: arm.frontier!.settings } : {}) } : {}) });
      for (const t of tasks) {
        if (judgments.has(judgmentKey({ answer_id: a.answer_id, instrument_sha256: instrument.sha256, judge: t.judgeModel, judge_replicate: 0 }))) continue;
        const r = await meter.around('judge', `judge:${a.answer_id.slice(0, 16)}:${t.judgeModel}`, 'judge', () => judgeAnswer(judge, instrument, q, a.text, { judge: t.judgeModel, judgeReplicate: 0, maxAttempts, ...(t.settings ? { settings: t.settings } : {}), ...(t.view ? { view: t.view } : {}) }));
        if (r.error !== undefined) { if (/budget/i.test(String((r.error as Error).message))) stopped = `budget: ${(r.error as Error).message.slice(0, 200)}`; continue; }
        judgments.append({ answer_id: a.answer_id, ...r.value!, instrument_id: t.instrumentId });
      }
    };
    const frontierSamples = new Map<string, Set<string>>();
    const inFrontierSample = (arm: ArmDefinition, qid: string) => {
      if (arm.frontier?.sample === null || arm.frontier?.sample === undefined) return true;
      let s = frontierSamples.get(arm.id);
      if (!s) { s = new Set(selectQuestions(selected.filter(q => armQs.get(arm.id)!.has(q.id)), arm.frontier.sample, 7).map(q => q.id)); frontierSamples.set(arm.id, s); }
      return s.has(qid);
    };

    const identity = (arm: ArmDefinition, q: MemoryQuestion, readerId: string, replicate: number, context: string, from: string = rid) => ({ cell_id: arm.cell_id, realization_id: from, question_id: q.id, conversation: q.conversation, system: def.system, arm: arm.arm, reader: readerId, replicate, effort: arm.mode === 'own-answer' ? null : def.effort, context_sha256: context });
    const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

    const rowFor = (arm: ArmDefinition, q: MemoryQuestion, r: StagedRetrieval | null, pack: PackedContext | null, extra: Partial<Q1Row> = {}): Q1Row => {
      const base: Q1Row = { id: q.id, conversation: q.conversation, category: q.category, abstention: q.abstention, gold_count: q.gold.length, cell_id: arm.cell_id, realization_id: r?.realization_id ?? rid,
        delivered_tokens: pack?.delivered ?? {}, fill_rate: pack?.fill_rate ?? null, packing_loss: pack?.packing_loss ?? null, provenance_status: weakest(r?.items ?? []), fanout: { mean: 0, max: 0 }, ...extra };
      if (!r) return { ...base, recall_measurable: false, ...extra };
      const items = r.items;
      const at5 = strictSources(items, 5), at10 = strictSources(items, 10);
      const toSessions = (srcs: string[]) => srcs.map(s => sanitizer.sessionOf(ns, s)!);
      const gold = new Set(q.gold);
      const measurable = at5.measurable && capabilities.retrieval_metrics !== 'not-applicable' && FINAL.has(r.outcome) && r.outcome !== 'unsupported';
      return {
        ...base, outcome: r.outcome, policy: r.policy, query_time: r.query_time, latency_ms: r.latency_ms ?? undefined, harness_ms: r.harness_ms, items_returned: items.length, truncated: r.truncated,
        ...(r.error ? { error: r.error, error_kind: r.error_kind } : {}),
        ...(measurable ? { recall_all_at_5: recallAllAtK(toSessions(at5.sources), gold, 5), recall_any_at_5: recallAnyAtK(toSessions(at5.sources), gold, 5), recall_all_at_10: recallAllAtK(toSessions(at10.sources), gold, 10),
          recall_any_at_10: recallAnyAtK(toSessions(at10.sources), gold, 10), ndcg_at_10: ndcgAtK(toSessions(at10.sources), new Map(q.gold.map(g => [g, 1])), 10), retrieved: toSessions(at10.sources) } : { recall_measurable: false }),
        fanout: { mean: Math.round(at10.fanout_mean * 1000) / 1000, max: at10.fanout_max },
        provenance: { exact: items.filter(i => i.provenance_status === 'exact').length, partial: items.filter(i => i.provenance_status === 'partial').length, unavailable: items.filter(i => i.provenance_status === 'unavailable').length },
        ...extra,
      };
    };

    const packFor = (arm: ArmDefinition, q: MemoryQuestion, r: StagedRetrieval, mode: 'native' | 'rehydrated'): PackedContext => {
      const key = contextKey(rid, q.id, arm.id);
      const pack = packContext(mode, q, r.items, { budgetTokens: arm.budget, sessionOf, fallbackDate, present: capabilities.presentation === 'event-time' ? 'event-time' : 'rank', counter: counters.get(arm.id)! });
      const frozen = contexts.get(key);
      if (frozen && frozen.prompt_sha256 !== sha256(pack.prompt)) invalidReasons.push(`context ${key} no longer packs to its frozen bytes`);
      if (!frozen) contexts.put({ key, prompt_sha256: sha256(pack.prompt), prompt: pack.prompt, meta: { context_sha256: pack.context_sha256, identity_sha256: pack.identity_sha256, tokens: pack.tokens, reader_tokens: pack.reader_tokens, delivered: pack.delivered, fill_rate: pack.fill_rate, item_ids: pack.item_ids, cut: pack.cut } });
      return pack;
    };

    const readPacked = async (arm: ArmDefinition, q: MemoryQuestion, r: StagedRetrieval | null) => {
      const failed = !r || !(r.outcome === 'scored' || r.outcome === 'ingest_degraded');
      const pack = !failed ? packFor(arm, q, r!, 'native') : null;
      const ctx = pack?.context_sha256 ?? sha256(`no-context|${r?.outcome ?? 'missing'}`);
      for (const rd of arm.readers) for (let rep = 0; rep < (arm.reader_replicates[rd] ?? 1); rep++) {
        if (stopped) return pack;
        const id = identity(arm, q, rd, rep, ctx, r?.realization_id ?? rid);
        const aid = answerId(arm.cell_id, q.id, rd, rep);
        if (answers.has(aid)) continue;
        if (failed) {
          if (r && (FINAL.has(r.outcome) || r.attempt >= maxAttempts)) answers.append(answerRecord(id, { text: '', outcome: r.outcome, usage: zero, latency_ms: 0, provider_input_tokens: null }));
          continue;
        }
        const reading = await readPrompt(reader, meter, { reader: rd, prompt: pack!.prompt, question_id: q.id, replicate: rep, effort: def.effort, key: `read:${aid.slice(0, 16)}`, outcome: r!.outcome });
        if (reading.budget !== undefined) {
          if (reading.payload) appendAnswer(answerRecord(id, reading.payload), reading.budget);
          stopped = `budget: ${reading.budget.slice(0, 200)}`;
          return pack;
        }
        appendAnswer(answerRecord(id, reading.payload!), reading.error, reading.error === undefined ? pack : null, reading.final);
      }
      return pack;
    };

    const readStore = async (arm: ArmDefinition, q: MemoryQuestion): Promise<Partial<Q1Row>> => {
      const extra: Partial<Q1Row> & { evidence_opened?: Record<string, number | null>; fit?: Record<string, unknown>; own_answer?: Record<string, unknown> } = {};
      let pack: PackedContext | null = null;
      if (arm.mode === 'full-context') {
        const all = await system.retrieve(ns, { text: q.question, query_time: null }, policyFor('vendor-default'));
        pack = packContext('rehydrated', q, all.items, { budgetTokens: null, sessionOf, fallbackDate, counter: counters.get(arm.id)! });
        Object.assign(extra, { delivered_tokens: pack.delivered, recall_measurable: false });
      }
      for (const rd of readersOf.get(arm.id)!) for (let rep = 0; rep < (arm.reader_replicates[rd] ?? 1); rep++) {
        if (stopped) return extra;
        const ctx = pack ? pack.context_sha256 : sha256(`${arm.mode}|${ns}|${q.id}|${rd}`);
        const id = identity(arm, q, rd, rep, ctx);
        const aid = answerId(arm.cell_id, q.id, rd, rep);
        if (answers.has(aid)) continue;
        if (!isLive) continue;
        if (arm.mode === 'full-context') {
          const res = await meter.around('harness', `read:${aid.slice(0, 16)}`, 'reader', () => answerFullContext({ reader: rd, prompt: pack!.prompt, conversation: ns, maxOutputTokens: readerMaxTokens(rd), effort: def.effort, tokenizer: fitTokenizer(rd), fetchImpl: withoutDefaultN(deps.fullContextFetch) }));
          const a = res.value;
          if (!a) { appendAnswer(answerRecord(id, { text: '', outcome: 'reader_error', usage: zero, latency_ms: 0, provider_input_tokens: null }), String((res.error as Error)?.message)); continue; }
          extra.fit = { ...(extra.fit ?? {}), [rd]: { fits: a.fit.fits, prompt_tokens: a.fit.prompt_tokens, max_input_tokens: a.fit.max_input_tokens, tokenizer: a.fit.tokenizer } };
          appendAnswer(answerRecord(id, { text: a.text, outcome: a.outcome === 'scored' && degraded ? 'ingest_degraded' : a.outcome, usage: a.usage, latency_ms: Math.round(a.latency_ms), provider_input_tokens: a.provider_input_tokens || null,
            ...(a.finish !== undefined || a.truncated !== undefined || a.attempts ? { finish: a.finish ?? null, truncated: a.truncated ?? isTruncatedFinish(a.finish) } : {}),
            ...(a.attempts ? { attempts: a.attempts } : {}) }), a.error, null, a.timed_out === true);
          if (a.outcome === 'budget_not_run') stopped = `budget: ${String(a.error).slice(0, 200)}`;
          continue;
        }
        if (arm.mode === 'own-answer') {
          const pq = sanitizer.question(q, lastEventTime);
          const own = rd.startsWith('own:') ? rd.slice(4) : null;
          const t0 = performance.now();
          await meter.phase(slot, 'query');
          const res = await meter.around(slot, `own:${aid.slice(0, 16)}`, 'reader', () => (system as OwnAnswerSystem).answer(ns, pq, { mode: arm.variant!, model: own ? null : rd }));
          await meter.phase(slot, null);
          const leaseRefusals = res.meter?.refused?.budget ?? 0;
          if (leaseRefusals) {
            const why = `budget: the metering proxy refused ${leaseRefusals} of the system's own provider call(s) during its answer (lease exhausted); the system answers that refusal as its own failure, so the answer is not a measurement`;
            stopped = why;
            appendAnswer(answerRecord(id, { text: '', outcome: 'budget_not_run', usage: zero, latency_ms: Math.round(performance.now() - t0), provider_input_tokens: null }), why);
            continue;
          }
          if (res.error !== undefined) {
            if (res.error instanceof SanitizerLeakError) invalidReasons.push(`sanitizer tripwire during an own answer: ${res.error.message}`);
            const f = failureRow({ id: q.id, conversation: q.conversation, category: q.category, abstention: q.abstention, gold_count: q.gold.length }, res.error);
            if (f.outcome === 'budget_not_run') stopped = `budget: ${String(f.error).slice(0, 200)}`;
            appendAnswer(answerRecord(id, { text: '', outcome: f.outcome!, usage: zero, latency_ms: Math.round(performance.now() - t0), provider_input_tokens: null }), String(f.error));
            continue;
          }
          const a = res.value!;
          const drift = own && a.model && a.model !== own ? `answered with ${a.model}, not the resolved ${own}` : null;
          const cited = a.source_ids.filter(s => ingested.has(s));
          const gold = new Set(q.gold.map(g => sanitizer.source(q.conversation, g)));
          extra.own_answer = { ...(extra.own_answer ?? {}), [rd]: { degraded: a.degraded, model: a.model, cited: cited.length, cited_gold: gold.size ? cited.filter(s => gold.has(s)).length / gold.size : null } };
          const outcome = drift || a.outcome === 'harness_invalid' ? 'harness_invalid' as const : degraded ? 'ingest_degraded' as const : 'scored' as const;
          appendAnswer(answerRecord(id, { text: a.text, outcome, usage: { ...zero, input: a.usage.input, output: a.usage.output }, latency_ms: Math.round(a.service_ms ?? performance.now() - t0), provider_input_tokens: null,
            ...(a.degraded ? { stop_reason: a.degraded } : {}), ...(a.usd !== null ? { usd: a.usd } : {}) }), drift ?? (a.outcome === 'harness_invalid' ? invalidReason(a) : undefined));
          continue;
        }
        const pq = sanitizer.question(q, lastEventTime);
        const t0 = performance.now();
        const res = await meter.around('agent', `answer:${aid.slice(0, 16)}`, 'reader', () => (system as AnsweringSystem).answer(ns, pq, { reader: rd, replicate: rep, answer_id: aid }));
        const leaseRefusals = res.meter?.refused?.budget ?? 0;
        if (leaseRefusals) {
          const why = `${proxyBudgetRefusal(res.meter, leaseRefusals, 'the agent answer')}; the answer is not a measurement`;
          stopped = why;
          appendAnswer(answerRecord(id, { text: '', outcome: 'budget_not_run', usage: res.value?.usage ?? zero, latency_ms: Math.round(performance.now() - t0), provider_input_tokens: res.value?.provider_input_tokens ?? null }), why);
          continue;
        }
        if (res.error !== undefined) {
          const msg = String((res.error as Error).message ?? res.error);
          const isBudget = isBudgetError(res.error);
          if (isBudget) stopped = `budget: ${msg.slice(0, 200)}`;
          appendAnswer(answerRecord(id, { text: '', outcome: isBudget ? 'budget_not_run' : 'reader_error', usage: zero, latency_ms: Math.round(performance.now() - t0), provider_input_tokens: null }), msg);
          continue;
        }
        const { timed_out, ...a } = res.value!;
        const gold = q.gold.map(g => sanitizer.source(q.conversation, g));
        const opened = a.opened_source_ids.filter(s => gold.includes(s)).length;
        extra.evidence_opened = { ...(extra.evidence_opened ?? {}), [rd]: gold.length ? opened / new Set(gold).size : null };
        appendAnswer(answerRecord(id, { ...a, outcome: a.outcome === 'scored' && degraded ? 'ingest_degraded' : a.outcome, opened_source_ids: a.opened_source_ids.map(s => sanitizer.sessionOf(ns, s) ?? s) }), a.error, null, timed_out === true);
        if (a.outcome === 'budget_not_run') stopped = `budget: ${String(a.error).slice(0, 200)}`;
      }
      return extra;
    };

    const oneQuestion = async (q: MemoryQuestion) => {
      const staged = new Map<string, StagedRetrieval | null>();
      for (const p of policies) if (arms.some(a => policyKey(a) === p && armQs.get(a.id)!.has(q.id))) staged.set(p, await retrieve(q, p));
      for (const arm of arms) {
        if (!armQs.get(arm.id)!.has(q.id) || stopped) continue;
        const key = policyKey(arm);
        const r = key ? staged.get(key) ?? null : null;
        let row: Q1Row;
        if (arm.mode === 'retrieval-only') row = rowFor(arm, q, r, null);
        else if (arm.mode === 'packed' || arm.mode === 'native-default') {
          const pack = await readPacked(arm, q, r);
          row = rowFor(arm, q, r, pack, pack ? { reader_tokens: pack.reader_tokens, context_sha256: pack.context_sha256 } as Partial<Q1Row> : {});
        } else row = rowFor(arm, q, null, null, await readStore(arm, q));
        for (const a of answers.all().filter(x => x.cell_id === arm.cell_id && x.question_id === q.id)) { if (stopped) break; await judgeOne(q, a, arm); }
        rowBuffer.push(row);
      }
    };
    /** A22: work a question still lacks in this process: a promised answer, a canonical judgment, or a retrieval the live store can still retry. */
    const needs = (q: MemoryQuestion) => {
      for (const p of policies) {
        if (!isLive || !arms.some(a => policyKey(a) === p && armQs.get(a.id)!.has(q.id))) continue;
        const r = retrievals.get(`${q.id}|${p}`);
        if (!r || (!FINAL.has(r.outcome) && r.attempt < maxAttempts)) return true;
      }
      for (const arm of arms) {
        if (!armQs.get(arm.id)!.has(q.id) || arm.mode === 'retrieval-only') continue;
        for (const rd of readersOf.get(arm.id)!) for (let rep = 0; rep < (arm.reader_replicates[rd] ?? 1); rep++) {
          const a = answers.get(answerId(arm.cell_id, q.id, rd, rep));
          if (!a) return true;
          if (JUDGED.has(a.outcome) && !requiredJudges(arm, a, instrument, def).every(j => judgments.has(judgmentKey({ answer_id: a.answer_id, instrument_sha256: instrument.sha256, judge: j.judge, judge_replicate: 0 })))) return true;
        }
      }
      return false;
    };
    const mine = selected.filter(x => x.conversation === convId);
    if (policyMajor) for (const p of policies) {
      for (const q of mine) {
        if (stopped) break;
        if (arms.some(a => policyKey(a) === p && armQs.get(a.id)!.has(q.id))) await retrieve(q, p);
      }
    }
    for (const q of mine) {
      if (stopped) break;
      if (opts.stopAfterQuestions !== undefined && processed >= opts.stopAfterQuestions) { stopped = 'stopped by the test hook (simulated kill)'; break; }
      await oneQuestion(q);
      processed++;
      if (processed % ROW_FLUSH_EVERY === 0) flush();
    }
    // A22: a question with a row but a missing answer or judgment (a reader or judge error below the attempt limit)
    // is retried in this process, up to the attempt limit, instead of waiting for a resume that may never come.
    for (let pass = 1; pass < maxAttempts && !stopped; pass++) {
      const todo = mine.filter(needs);
      if (!todo.length) break;
      for (const q of todo) { if (stopped) break; await oneQuestion(q); }
    }
    flush();
  }

  /**
   * A22: a conversation ingested again (its earlier store was lost) keeps what the earlier realization recorded: its
   * answers, judgments, answer attempts and final retrievals (stamped with the realization that answered them) are
   * copied into the new realization, so no answered question is asked again and only missing work runs on the new
   * store. The new realization's ingested event names the source and the counts. A failed retrieval behind an answer a
   * ruling sends back is not carried: the question retrieves again on the new store, so the answer is not rebuilt
   * from the carried failure (A25 candidate: A22's degraded reads behind shipped-defaults S1 c4 and c5).
   */
  function carryForward(convId: string, rid: string, attempt: number, drop: Set<string> = new Set()) {
    const earlier = [...new Set(staging.events().filter(e => e.conversation === convId && e.event === 'ingested' && e.realization_id !== rid).map(e => e.realization_id))].filter(r => !stale(r)).at(-1);
    if (!earlier) return;
    const from = staging.dir(earlier), to = staging.dir(rid);
    const recorded = readRecords(join(from, 'answers.ndjson'), 'answer');
    const answersIn = recorded.filter(a => !drop.has(a.answer_id));
    const redone = new Set(recorded.filter(a => drop.has(a.answer_id)).map(a => a.question_id));
    const judgmentsIn = readRecords(join(from, 'judgments.ndjson'), 'judgment').filter(j => !drop.has(j.answer_id));
    const kept = [...latestBy<StagedRetrieval>(join(from, 'retrievals.ndjson'), r => r.key).values()].filter(r => FINAL.has(r.outcome) || (r.attempt >= maxAttempts && !redone.has(r.question_id))).map(r => ({ ...r, realization_id: r.realization_id ?? earlier }));
    if (!answersIn.length && !judgmentsIn.length && !kept.length) return;
    const answerLog = new RecordLog(join(to, 'answers.ndjson'), 'answer', weeklyRun);
    for (const a of answersIn) answerLog.append(a);
    const judgmentLog = new RecordLog(join(to, 'judgments.ndjson'), 'judgment', weeklyRun);
    for (const j of judgmentsIn) judgmentLog.append(j);
    const tries = readLines<{ answer_id: string }>(join(from, 'answer-attempts.ndjson')).filter(t => !drop.has(t.answer_id));
    if (tries.length) appendFileSync(join(to, 'answer-attempts.ndjson'), tries.map(t => JSON.stringify(t) + '\n').join(''));
    if (kept.length) appendFileSync(join(to, 'retrievals.ndjson'), kept.map(r => JSON.stringify(r) + '\n').join(''));
    staging.event({ realization_id: rid, conversation: convId, attempt, event: 'ingested', at: new Date().toISOString(), carried_from: earlier, carried: { answers: answersIn.length, judgments: judgmentsIn.length, retrievals: kept.length } });
  }
}

/**
 * The append of one answering try to an answers log beside its answer-attempts.ndjson in `dir`: a final outcome is the
 * answer; any other is a try, and becomes the answer on the attempt limit or when `final` (a try that must not be sent
 * again: an OpenAI-compatible request that timed out, lost its connection or was answered 2xx without a message, which
 * the provider may have billed). A lease refusal's line keeps an OpenAI-compatible reader's receipts, but nothing reached
 * the provider, so it is not a try. An OpenAI-compatible reader's line keeps its provider attempts, so a retried try's
 * receipts persist.
 */
export function answerAppender(dir: string, answers: RecordLog<'answer'>, maxAttempts: number): (raw: AnswerRecord, error?: string, pack?: PackedContext | null, final?: boolean) => void {
  const path = join(dir, 'answer-attempts.ndjson');
  const tries = new Map<string, number>();
  const isTry = (t: { outcome?: string; attempts?: unknown }) => !(t.outcome === 'budget_not_run' && t.attempts);
  for (const t of readLines<{ answer_id: string; outcome?: string; attempts?: unknown }>(path)) if (isTry(t)) tries.set(t.answer_id, (tries.get(t.answer_id) ?? 0) + 1);
  const terminal = (id: string, outcome: Outcome) => FINAL.has(outcome) || (tries.get(id) ?? 0) + 1 >= maxAttempts;
  const recordAttempt = (id: string, outcome: Outcome, error?: string, attempts?: ReaderAttempt[]) => { appendFileSync(path, JSON.stringify({ answer_id: id, outcome, error: error?.slice(0, 300), at: new Date().toISOString(), ...(attempts ? { attempts } : {}) }) + '\n'); if (isTry({ outcome, attempts })) tries.set(id, (tries.get(id) ?? 0) + 1); };
  return (raw, error, pack = null, final = false) => {
    const a = withDerived(raw, pack);
    if (FINAL.has(a.outcome)) { answers.append(a); return; }
    if (isTry(a) && (final || terminal(a.answer_id, a.outcome))) { recordAttempt(a.answer_id, a.outcome, error, a.attempts); answers.append(a); return; }
    recordAttempt(a.answer_id, a.outcome, error, a.attempts);
  };
}

/**
 * One reading of a frozen prompt on the `harness` slot, as a packed arm reads (an OpenAI-compatible reader through
 * `chatWithReceipts`, at `readerMaxTokens`). `payload` is the answer to record: `outcome` on success, else a
 * `reader_error` that is `final` when the provider may have billed it. A budget stop sets `budget` (the run stops) and
 * keeps a compat reader's `budget_not_run` payload, whose receipts are recorded but which is not a try.
 */
/** True when a provider finish/stop reason marks output cut off at the token cap (OpenAI `length` / `max_output_tokens`, Anthropic `max_tokens`). */
export const isTruncatedFinish = (finish: string | null | undefined): boolean =>
  finish != null && ((TRUNCATED_FINISHES as readonly string[]).includes(finish) || finish === 'max_output_tokens');

export async function readPrompt(reader: ChatLike, meter: Metering, a: { reader: string; prompt: string; question_id: string; replicate: number; effort: string; key: string; outcome: Outcome }): Promise<{ payload: AnswerPayload | null; error?: string; final: boolean; budget?: string }> {
  const t0 = performance.now();
  const chatOpts = { maxTokens: readerMaxTokens(a.reader), replicate: a.replicate, effort: a.effort };
  const receipts: UsageReceipt[] | null = isCompatModel(a.reader) ? [] : null;
  const res = await meter.around('harness', a.key, 'reader', () => receipts
    ? chatWithReceipts(reader, { role: 'reader', question_id: a.question_id, replicate: a.replicate, model: a.reader, delivered: null }, a.prompt, chatOpts, receipts)
    : reader.chat(a.reader, a.prompt, chatOpts));
  const attempts = receipts ? readerAttempts(receipts) : undefined;
  if (res.error !== undefined) {
    const msg = String((res.error as Error).message);
    const failed = (outcome: Outcome): AnswerPayload => ({ text: '', outcome, usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, latency_ms: Math.round(performance.now() - t0), provider_input_tokens: null, finish: null, truncated: false, ...(attempts ? { attempts } : {}) });
    if (attempts ? (res.error as Error).name === 'BudgetExceededError' : /budget|BudgetExceeded/i.test(msg)) return { payload: attempts ? failed('budget_not_run') : null, final: false, budget: msg };
    return { payload: failed('reader_error'), error: msg, final: attempts !== undefined && attempts.length > 0 && compatMayHaveBilled(res.error) };
  }
  const c = res.value!;
  const u = normalizeUsage(readerConvention(a.reader), c.usage ?? c);
  return { payload: { text: c.text, outcome: a.outcome, usage: answerUsage(u), latency_ms: Math.round(performance.now() - t0), provider_input_tokens: u.total_input,
    finish: c.finish ?? null, truncated: isTruncatedFinish(c.finish), ...(attempts ? { attempts } : {}) }, final: false };
}

/**
 * The per-answer derived field on a judged answer (preregistration, "Derived columns"): the evidence its reader was
 * given, as the packed context's per-tokenizer counts on a component arm or the reader's total input tokens
 * (`reader_input`) on a whole-system arm. The hedge verdict is not stamped here: the scoreboard computes it at render
 * time with the classifier version campaign.json names, so the classifier stays outside the cell's executed tree.
 */
export function withDerived(a: AnswerRecord, pack: PackedContext | null): AnswerRecord {
  if (!JUDGED.has(a.outcome)) return a;
  const delivered = a.arm === 'component' && pack ? pack.delivered : { reader_input: a.provider_input_tokens ?? a.usage.input + a.usage.cache_read + a.usage.cache_write };
  return { ...a, delivered_tokens: delivered };
}

// ─── Publish ─────────────────────────────────────────────────────────

/**
 * Where a cell's provider calls went, as its receipt records it: a keyless upstream (a rehearsal), or real providers under
 * the granted paid window named. Receipts written before 2026-11-25 carry neither, so a reader that needs paid answers
 * refuses them.
 */
export interface CellUpstream { keyless: boolean; paid_window: string | null }
interface PublishCtx {
  instrument: Instrument; selected: MemoryQuestion[]; invalidReasons: string[]; configs: Map<string, { text: string; sha: string }>;
  capabilities: CapabilityRecord; stopped: string | null; maxAttempts: number; upstream?: CellUpstream;
}

/** The valid realization of each conversation across staging roots (shards), and its records. */
export function gatherStaging(cellId: string, roots: string[]) {
  const convs = new Map<string, { root: string; rid: string; ingest?: IngestSummary; probes: ProbeRecord[]; restored_from?: string; carried_from?: string; brain_snapshot?: BrainSnapshotProvenance; attempts: number }>();
  for (const root of roots) {
    const st = new Staging(root, cellId);
    const evs = st.events();
    for (const conv of [...new Set(evs.map(e => e.conversation))]) {
      const l = st.latest(conv);
      if (!l || l.state !== 'ingested') continue;
      convs.set(conv, { root: st.root, rid: l.id, ingest: l.ingest, probes: l.probes ?? [], restored_from: l.restored_from, carried_from: l.carried_from, brain_snapshot: l.brain_snapshot, attempts: l.attempt + 1 });
    }
  }
  return convs;
}

/** Rewrite every arm's scoreboard cell from the staging of its valid realizations; returns each arm's status. */
export function publishCell(def: CellDefinition, arms: ArmDefinition[], roots: string[], out: string, ctx: PublishCtx): ArmResult[] {
  const convs = gatherStaging(def.id, roots);
  const qOrder = new Map(ctx.selected.map((q, i) => [q.id, i]));
  const staged = [...convs.entries()].map(([conv, c]) => {
    const dir = join(c.root, 'r', c.rid);
    return { conv, ...c, rows: latestBy<Q1Row>(join(dir, 'attempts.ndjson'), r => `${r.cell_id}|${r.id}`), answers: readRecords(join(dir, 'answers.ndjson'), 'answer'), judgments: readRecords(join(dir, 'judgments.ndjson'), 'judgment') };
  });
  const meters = roots.flatMap(r => new Staging(r, def.id).meters());
  const spend = meters.length ? Object.fromEntries(SPEND_PHASES.map(p => [p, Math.round(meters.filter(m => m.phase === p).reduce((s, m) => s + m.usd, 0) * 1e6) / 1e6])) : null;
  const tailByRealization: Record<string, number> = {};
  for (const m of meters.filter(x => x.phase === 'background_tail')) tailByRealization[m.key.slice('tail:'.length)] = Math.round(((tailByRealization[m.key.slice('tail:'.length)] ?? 0) + m.usd) * 1e6) / 1e6;
  const ingests = staged.map(s => s.ingest).filter((x): x is IngestSummary => !!x);
  const probes = staged.flatMap(s => s.probes);
  const found = probes.filter(p => p.write_start_to_queryable_ms !== null).map(p => p.write_start_to_queryable_ms!);
  return arms.map(arm => {
    const dir = join(out, 'cells', arm.cell_id);
    mkdirSync(dir, { recursive: true });
    const qs = new Set((arm.questions ? selectCellQuestions(ctx.selected, arm.questions) : ctx.selected).map(q => q.id));
    const byOrder = (a: { id?: string; question_id?: string }, b: { id?: string; question_id?: string }) => (qOrder.get(a.id ?? a.question_id!) ?? 0) - (qOrder.get(b.id ?? b.question_id!) ?? 0);
    const rows = staged.flatMap(s => [...s.rows.values()].filter(r => r.cell_id === arm.cell_id && qs.has(r.id))).sort(byOrder);
    const readers = armReaders(arm, ctx.capabilities);
    const readerOrder = (r: string) => readers.indexOf(r);
    const answers = staged.flatMap(s => s.answers.filter(a => a.cell_id === arm.cell_id && qs.has(a.question_id))).sort((a, b) => byOrder(a, b) || readerOrder(a.reader) - readerOrder(b.reader) || a.replicate - b.replicate);
    const ids = new Set(answers.map(a => a.answer_id));
    const aOrder = new Map(answers.map((a, i) => [a.answer_id, i]));
    const judgments = staged.flatMap(s => s.judgments.filter(j => ids.has(j.answer_id))).sort((a, b) => (aOrder.get(a.answer_id)! - aOrder.get(b.answer_id)!) || (a.instrument_id < b.instrument_id ? -1 : a.instrument_id > b.instrument_id ? 1 : 0) || a.judge_replicate - b.judge_replicate);
    const nd = (xs: unknown[]) => xs.map(x => JSON.stringify(x) + '\n').join('');
    writeAtomic(join(dir, 'rows.ndjson'), nd(rows));
    writeAtomic(join(dir, 'answers.ndjson'), nd(answers));
    writeAtomic(join(dir, 'judgments.ndjson'), nd(judgments));
    writeAtomic(join(dir, 'readiness.ndjson'), nd(found.map(ms => ({ write_start_to_queryable_ms: ms }))));
    const promised = readers.reduce((s, r) => s + (arm.reader_replicates[r] ?? 1), 0) * qs.size;
    const canonical = new Set(judgments.filter(j => j.instrument_id === ctx.instrument.id && j.judge_replicate === 0).map(j => j.answer_id));
    const judgedBy = new Set(judgments.filter(j => j.judge_replicate === 0).map(j => `${j.answer_id}|${j.instrument_id}`));
    const unjudged = answers.filter(a => JUDGED.has(a.outcome) && !requiredJudges(arm, a, ctx.instrument, def).every(j => judgedBy.has(`${a.answer_id}|${j.instrument_id}`))).length;
    const outcomes: Record<string, number> = {};
    for (const a of answers) outcomes[a.outcome] = (outcomes[a.outcome] ?? 0) + 1;
    const complete = rows.length === qs.size && (arm.mode === 'retrieval-only' || (answers.length === promised && unjudged === 0));
    const status: ArmResult['status'] = ctx.invalidReasons.length ? 'invalid' : complete ? 'complete' : 'partial';
    const config = ctx.configs.get(arm.id) ?? (existsSync(join(dir, 'run-config.json')) ? { text: readFileSync(join(dir, 'run-config.json'), 'utf8'), sha: sha256(readFileSync(join(dir, 'run-config.json'))) } : null);
    const scores = (reader: string) => { const xs = answers.filter(a => a.reader === reader && canonical.has(a.answer_id)).map(a => judgments.find(j => j.answer_id === a.answer_id && j.instrument_id === ctx.instrument.id && j.judge_replicate === 0)!.score).filter((x): x is number => typeof x === 'number'); return xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length * 1e6) / 1e6 : null; };
    /** RS1: each reader's mean under its own frontier judge, the second judge view, kept apart from the canonical mean. */
    const frontierScores = (reader: string) => {
      const j = frontierJudgesFor(arm, reader)[0];
      const xs = j ? answers.filter(a => a.reader === reader && a.replicate === 0).map(a => judgments.find(x => x.answer_id === a.answer_id && x.instrument_id === frontierInstrumentId(ctx.instrument.id, j) && x.judge_replicate === 0)?.score).filter((x): x is number => typeof x === 'number') : [];
      return xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length * 1e6) / 1e6 : null;
    };
    const receipt = {
      schema: CELL_RECEIPT_SCHEMA, cell_id: arm.cell_id, run_cell: def.id, config_sha256: config?.sha ?? null, run_status: status, invalid_reasons: ctx.invalidReasons, stopped: ctx.stopped,
      ...(ctx.upstream ? { upstream: ctx.upstream } : {}),
      set: arm.set, benchmark: def.benchmark, split: def.split, block: def.block,
      system: { kind: def.system, configuration: def.configuration, runner: def.runner, capability_system: ctx.capabilities.system, versions: ctx.capabilities.versions, capabilities: ctx.capabilities },
      arm: { id: arm.id, arm: arm.arm, mode: arm.mode, policy: arm.policy, budget: arm.budget, variant: arm.variant ?? null, label: arm.label },
      readers, reader_replicates: arm.reader_replicates, effort: arm.mode === 'own-answer' ? null : def.effort,
      instrument: { id: ctx.instrument.id, sha256: ctx.instrument.sha256, judge: def.descriptive_view === false ? null : ctx.instrument.canonical_judge },
      frontier: arm.frontier ? { ...arm.frontier, instrument_ids: arm.frontier.judges.map(j => frontierInstrumentId(ctx.instrument.id, j)), ...(arm.frontier.per_reader ? { judge_by_reader: Object.fromEntries(readers.map(r => [r, frontierJudgesFor(arm, r)[0] ?? null])) } : {}) } : null,
      selection: { questions: qs.size, conversations: new Set(rows.map(r => r.conversation)).size, scheduled_sha256: sha256([...qs].join('\n')) },
      counts: { rows: rows.length, answers: answers.length, answers_promised: promised, judgments: judgments.length, unjudged, outcomes,
        ...(answers.some(a => a.truncated !== undefined) ? { truncated: answers.filter(a => a.truncated).length } : {}) },
      per_reader_mean: Object.fromEntries(readers.map(r => [r, scores(r)])),
      ...(arm.frontier?.per_reader ? { per_reader_frontier_mean: Object.fromEntries(readers.map(r => [r, frontierScores(r)])) } : {}),
      realizations: staged.map(s => ({ conversation: s.conv, realization_id: s.rid, attempts: s.attempts, restored_from: s.restored_from ?? null, ...(s.carried_from ? { carried_from: s.carried_from } : {}), ...(s.brain_snapshot ? { brain_snapshot: s.brain_snapshot } : {}), degraded: s.ingest?.degraded ?? null,
        background_liabilities: s.ingest?.finish.background_liabilities ?? null })).sort((a, b) => (a.conversation < b.conversation ? -1 : 1)),
      ingest: {
        conversations: ingests.length, messages: ingests.reduce((s, x) => s + x.messages, 0), ingested_tokens: ingests.reduce((s, x) => s + x.ingested_tokens, 0),
        wall_ms: { total: ingests.reduce((s, x) => s + x.wall_ms, 0), p50: pct(ingests.map(x => x.wall_ms), 50), p95: pct(ingests.map(x => x.wall_ms), 95) },
        failed_sessions: ingests.reduce((s, x) => s + x.failed_sessions, 0), degraded_conversations: ingests.filter(x => x.degraded).length,
        readiness_samples_ms: found, write_start_to_queryable_ms: { p50: pct(found, 50), p95: pct(found, 95), probes: probes.length, found: found.length, missed: probes.filter(p => p.status === 'missed').length, not_measurable: probes.filter(p => p.status === 'not-measurable').length },
      },
      timings: { retrieval_ms: { p50: pct(rows.map(r => r.latency_ms).filter((x): x is number => typeof x === 'number'), 50), p95: pct(rows.map(r => r.latency_ms).filter((x): x is number => typeof x === 'number'), 95) },
        answer_ms: { p50: pct(answers.map(a => a.latency_ms), 50), p95: pct(answers.map(a => a.latency_ms), 95) } },
      usage: { input: answers.reduce((s, a) => s + a.usage.input, 0), output: answers.reduce((s, a) => s + a.usage.output, 0), cache_read: answers.reduce((s, a) => s + a.usage.cache_read, 0), cache_write: answers.reduce((s, a) => s + a.usage.cache_write, 0) },
      spend: spend ? { source: 'metering proxy (whole cell, every arm)', usd: spend, total_usd: Math.round(Object.values(spend).reduce((s, x) => s + x, 0) * 1e6) / 1e6,
        background_tail_usd_by_realization: tailByRealization } : { source: null, note: 'no metering proxy: the budget ledger holds this run\'s spend' },
      files: { rows: 'rows.ndjson', answers: 'answers.ndjson', judgments: 'judgments.ndjson', run_config: 'run-config.json', readiness: 'readiness.ndjson', contexts: `../../runs/${def.id}/contexts.ndjson` },
    };
    writeAtomic(join(dir, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    return { cell_id: arm.cell_id, dir, status, config_sha256: config?.sha ?? '', answers: answers.length, judgments: judgments.length, rows: rows.length, readers };
  });
}

/**
 * `cell.ts merge`: publish a cell from the out directories of its shards or launch units. Only a weekly cell passes the
 * custody gate here and keeps its units' invalid reasons; every other cell merges as it did before the weekly line split
 * cells across VMs (test/eval/q1-merge-scope.test.ts holds its output to main's, byte for byte).
 */
export function mergeCell(def: CellDefinition, from: string[], out: string, o: { env?: Record<string, string | undefined>; corpus?: Corpus } = {}): ArmResult[] {
  const env = o.env ?? process.env;
  if (def.week && from.length !== def.shards) throw refuse(usage(`${def.id} runs as ${def.shards} launch unit${def.shards === 1 ? '' : 's'} of its week's worlds, so its merge takes one --from per unit, not ${from.length}`));
  if (def.week && needsCustody(def)) custodyGate(def, out, env, `q1 merge ${def.id}`);
  // RS1 kept cells load only the kept conversations the shards staged; later slots may never have been minted.
  const week = weekScope(def, env);
  const corpus = o.corpus ?? loadCorpus(def.benchmark, undefined, week ? new Set(week) : def.kept_units ? new Set(from.flatMap(f => [...gatherStaging(def.id, [f]).keys()])) : undefined);
  const offWeek = weekCorpusProblems(def, corpus);
  if (offWeek) throw refuse({ code: 'PREFLIGHT_FAILED', message: offWeek, why: "a weekly cell's shards merge only its own week's worlds", fix: { next: 'report' } });
  const selected = selectCellQuestions(corpus.questions.filter(q => splitConversations(def.benchmark, def.split, corpus).has(q.conversation)), def.selection);
  const receiptPath = (f: string, cellId: string) => join(f, 'cells', cellId, 'receipt.json');
  const missing = def.arms.flatMap(a => from.map(f => receiptPath(f, a.cell_id))).filter(p => !existsSync(p));
  if (missing.length) throw refuse({ code: 'NOT_YET_AVAILABLE', message: `${def.id} can't merge: ${missing.map(rel).join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing`,
    why: "a merge publishes every unit's upstream mode and system from its receipt, so it reads them all before it writes anything", fix: { next: 'report', user_message: 'finish or resume the units that have no receipt, then merge again' } });
  const receipts = new Map(def.arms.map(a => [a.cell_id, from.map(f => JSON.parse(readFileSync(receiptPath(f, a.cell_id), 'utf8')) as { invalid_reasons?: string[]; system: { capabilities: CapabilityRecord }; upstream?: CellUpstream })]));
  const capabilities = receipts.get(def.arms[0].cell_id)![0].system.capabilities;
  const invalidReasons = def.week ? [...new Set(def.arms.flatMap(a => receipts.get(a.cell_id)!.flatMap(r => r.invalid_reasons ?? [])))] : [];
  const ups = def.arms.flatMap(a => receipts.get(a.cell_id)!.map(r => r.upstream));
  const modes = new Set(ups.map(u => (u ? String(u.keyless) : 'unrecorded')));
  if (modes.size > 1) throw refuse({ code: 'PREFLIGHT_FAILED', message: `${def.id} can't merge units that ran under different upstream modes: ${[...modes].map(k => ({ true: 'keyless rehearsal', false: 'paid', unrecorded: 'no upstream record' })[k]).join(', ')}`,
    why: 'a merged cell is one score, so it never counts a rehearsal\'s answers beside paid ones', fix: { next: 'report', user_message: 'merge only units that ran under the same upstream mode' } });
  // A weekly cell split across VMs publishes the week's run config: its units' configs, each with its own worlds' part of
  // the week's schedule and dataset, agree in everything else and cover the week exactly, and the merged one freezes all of it.
  const split = !!def.week && def.shards > 1;
  const configs = new Map(def.arms.map(a => {
    const texts = (split ? from : from.slice(0, 1)).map(f => readFileSync(join(f, 'cells', a.cell_id, 'run-config.json'), 'utf8'));
    let t = texts[0];
    if (split) {
      const problems = new Set(texts.map(x => readingConfig(x, true) ?? x)).size > 1 ? [`the units publish different run configurations for ${a.cell_id}`]
        : splitScheduleProblems(def, selected, corpus.source.files, from.map((f, i) => ({ worlds: [...gatherStaging(def.id, [f]).keys()], config: texts[i] })));
      if (problems.length) throw refuse({ code: 'PREFLIGHT_FAILED', message: `${def.id}'s units can't merge: ${problems.join('; ')}`, why: "a split weekly cell merges only its launch units, which together run the week's schedule exactly", fix: { next: 'report' } });
      t = JSON.stringify({ ...JSON.parse(t), dataset: corpus.source, scheduled_sha256: sha256(selected.map(q => q.id).join('\n')) }, null, 2) + '\n';
    }
    return [a.id, { text: t, sha: sha256(t) }];
  }));
  for (const a of def.arms) writeAtomic(join(out, 'cells', a.cell_id, 'run-config.json'), configs.get(a.id)!.text);
  const keyless = modes.has('true'), windows = new Set(ups.map(u => u?.paid_window));
  const upstream = ups.every(u => u) ? { keyless, paid_window: !keyless && windows.size === 1 ? ups[0]!.paid_window : null } : undefined;
  return publishCell(def, def.arms, from, out, { instrument: instrumentFor(def.canonical_instrument), selected, invalidReasons, configs, capabilities, stopped: null, maxAttempts: DEFAULT_MAX_ATTEMPTS, upstream });
}

// ─── Aggregates (the only output a sealed cell may write inside the repository) ───

const AGG_KEYS = ['cell_id', 'run_cell', 'config_sha256', 'run_status', 'set', 'benchmark', 'split', 'block', 'readers', 'counts', 'per_reader_mean', 'timings', 'spend'] as const;

/** Allowlisted aggregate view of each arm's receipt: counts, means, timings and spend; no rows, answers, ids or text. */
export function cellAggregates(results: ArmResult[]): Record<string, unknown> {
  return { schema: 'gbrain-evals/q1-cell-aggregates/v1', arms: results.map(r => {
    const rec = JSON.parse(readFileSync(join(r.dir, 'receipt.json'), 'utf8')) as Record<string, any>;
    const pick = Object.fromEntries(AGG_KEYS.map(k => [k, rec[k]]));
    const ing = rec.ingest ?? {};
    return { ...pick, ingest: { conversations: ing.conversations, messages: ing.messages, ingested_tokens: ing.ingested_tokens, wall_ms: ing.wall_ms, failed_sessions: ing.failed_sessions, degraded_conversations: ing.degraded_conversations, write_start_to_queryable_ms: ing.write_start_to_queryable_ms } };
  }) };
}

/** A campaign.json cell entry for a published arm (eval/runner/scoreboard.ts CampaignCell). */
export function scoreboardCampaignCell(def: CellDefinition, arm: ArmDefinition, result: Pick<ArmResult, 'status' | 'config_sha256'> & Partial<Pick<ArmResult, 'readers'>>) {
  return { cell_id: arm.cell_id, set: arm.set, system: def.system, arm: arm.arm === 'diagnostic' ? 'component' as const : arm.arm, budget: arm.budget, configuration: def.configuration, label: arm.label,
    ...(arm.anchor ? { anchor: true } : {}), status: result.status === 'invalid' ? 'invalid' as const : 'complete' as const, readers: result.readers ?? arm.readers,
    ...(Object.keys(arm.reader_replicates).length ? { reader_replicates: arm.reader_replicates } : {}), canonical_instrument: def.canonical_instrument, config_sha256: result.config_sha256 };
}

// ─── Plan and the Q1 campaign manifest ───────────────────────────────

/**
 * Every upstream image a cell pulls or builds on, by digest: `image:` lines in the bundles' compose files and `FROM` /
 * `COPY --from` references in their Dockerfiles that carry `@sha256:`. Images built from a bundle's own Dockerfile are
 * covered by the executed tree (Dockerfile, lockfile) plus these base digests.
 */
export function pinnedImages(root = resolve(import.meta.dir, '../../..')): Record<string, string> {
  const out: Record<string, string> = {};
  // Q1's kinds only: eval/systems also holds the open-source comparison's own bundles (gbrain-evals#89), which no Q1 cell runs.
  const kinds = new Set((JSON.parse(readFileSync(join(root, 'eval/systems/kinds.json'), 'utf8')) as { kinds: Array<{ id: string }> }).kinds.map(k => k.id));
  const dirs = ['eval/systems', 'docs/comparison-systems'].flatMap(d => readdirSync(join(root, d), { withFileTypes: true }).filter(e => e.isDirectory() && (d !== 'eval/systems' || e.name.startsWith('_') || kinds.has(e.name))).map(e => join(root, d, e.name)).sort());
  for (const dir of dirs) for (const f of ['docker-compose.yml', 'Dockerfile']) {
    const path = join(dir, f);
    if (!existsSync(path)) continue;
    // Keyed by bundle and image tag, valued by bare digest: upstream registry paths can carry a product name, which
    // published files outside docs/comparison-systems.md must not (the bundle files there hold the full references).
    for (const m of readFileSync(path, 'utf8').matchAll(/([a-z0-9][\w./:-]*)@(sha256:[0-9a-f]{64})/g)) {
      const tag = m[1].includes(':') ? m[1].slice(m[1].lastIndexOf(':') + 1) : 'latest';
      out[`${basename(dir)}/${f === 'Dockerfile' ? 'base' : 'service'}:${tag}`] = m[2];
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Repository paths every Q1 cell executes (their git tree enters the campaign hash). */
export { EXECUTES };

const VM_VCPU = 4;
/** The provider keys a cell's VM receives (ubi-runner --pass): only its metering proxy reads them; the cell sees dummy keys. */
const PROVIDER_KEYS = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', voyage: 'VOYAGE_API_KEY', particle: COMPAT_PROVIDERS.particle.key_env, gemini: COMPAT_PROVIDERS.gemini.key_env } as const;
/** Waves: T1 first (S1 shim shards packed under the overnight cap), then each T2 set after T1 settles, in the preregistered scope-reduction order reversed. */
const T2_WAVES: Record<string, number> = { 'T2-S2b': 1, 'T2-S3': 2, 'T2-S2a': 3, 'T2-S4-S5': 4, 'F6-T2': 1, 'F6-D8': 2, 'F6-S4': 3, 'F6-dry': 1, 'F6-P1': 1, 'RS1-S1': 1, RS1: 1, 'BG1-S1': 1, BG1: 1, 'BG1C-smoke': 1, BG1C: 1, 'BG1C2-smoke': 1, BG1C2: 1, 'BN10-agent': 1, 'BN10-agent-dry': 1, 'BN10-agent-particle': 1, 'BN10-agent-particle-dry': 1, BGW: 1, 'BGW-pilot': 1, 'BGW-judge': 1, CS1: 1, 'CS1-pilot': 1, 'CS1-capacity': 1 };

/** In-process systems whose adapter drives the bundle's own container: the unit builds it at setup and brings it up around the run like a shim stack (A19). */
const IN_PROCESS_STACKS = new Set(['ext-agent-runtime']);

/** One launch unit per cell, or per conversation shard for an S1 shim cell, in the shootout campaign's cell format; `addons` adds the manifest's addon_cells (a unit selection's campaign). */
export type CellManifestId = 'q1' | 'f6' | 'rs1' | 'bg1' | 'bg1c' | 'bg1c2' | 'bn10' | 'weekly' | 'weekly-pilot' | 'cs1';
const CELL_MANIFESTS: readonly CellManifestId[] = ['q1', 'f6', 'rs1', 'bg1', 'bg1c', 'bg1c2', 'bn10', 'weekly', 'weekly-pilot', 'cs1'];

const SAFE_SNAPSHOT_FLAG_PATH = /^[A-Za-z0-9._/@:+-]+$/;

export function campaignCells(m: Manifest, opts: { smoke?: boolean; vcpuCapNight?: number; cellManifest?: CellManifestId; addons?: boolean; paidWindow?: { unit: string; cap_usd: number }; exportBrainSnapshot?: string; brainSnapshotDir?: string } = {}): CellSpec[] {
  for (const [flag, val] of [['export_brain_snapshot', opts.exportBrainSnapshot], ['brain_snapshot_dir', opts.brainSnapshotDir]] as const) {
    if (val !== undefined && !SAFE_SNAPSHOT_FLAG_PATH.test(val)) {
      throw new Error(`invalid ${flag} path ${JSON.stringify(val)}: only [A-Za-z0-9._/@:+-] are permitted in campaign commands`);
    }
  }
  const perWave = Math.floor((opts.vcpuCapNight ?? 200) / VM_VCPU);
  const headline = (c: CellDefinition) => c.block === 'T1' || c.block === 'F6-S1';
  const t1Units = m.cells.filter(headline).flatMap(c => Array.from({ length: c.shards }, (_, i) => ({ c, i }))).sort((a, b) => b.c.estimate.usd / b.c.shards - a.c.estimate.usd / a.c.shards || (a.c.id < b.c.id ? -1 : 1) || a.i - b.i);
  const t1Waves = Math.max(1, Math.ceil(t1Units.length / perWave));
  const waveOf = new Map(t1Units.map((u, k) => [`${u.c.id}|${u.i}`, Math.floor(k / perWave) + 1]));
  const spec = (c: CellDefinition, i: number, smoke: boolean): CellSpec => {
    const id = `${c.id}${c.shards > 1 ? `.c${i}` : ''}`;
    const canExportSnapshot = c.runner === 'in-process' && c.system === 'gbrain-defaults' && !c.brain_snapshot_reuse;
    const exportFlag = opts.exportBrainSnapshot
      ? (canExportSnapshot ? ['--export-brain-snapshot', opts.exportBrainSnapshot] : [])
      : ((c.id === 's1.gbrain-defaults.bn10-agent' || c.id === 's2b-ingest.gbrain-defaults.bn10-agent') ? ['--export-brain-snapshot', '"$SHOOTOUT_OUT/brain-snapshots"'] : []);
    const reuseFlag = c.brain_snapshot_reuse
      ? ['--brain-snapshot-dir', opts.brainSnapshotDir ?? '"$SHOOTOUT_BRAIN_SNAPSHOT_DIR"']
      : [];
    const run = [...FRONT, 'run', '--cell', c.id, ...(opts.cellManifest ? ['--manifest', opts.cellManifest] : []), ...(c.shards > 1 ? ['--shard', `${i}/${c.shards}`] : []), ...(c.runner === 'shim' ? ['--system-url', 'http://127.0.0.1:8700'] : []), ...(c.reanswer_invalid_before ? ['--reanswer-invalid-before', c.reanswer_invalid_before.at, ...(c.reanswer_invalid_before.outcomes ? ['--reanswer-outcomes', c.reanswer_invalid_before.outcomes.join(',')] : [])] : []), ...(c.fresh_before?.shards.includes(i) ? ['--fresh-before', c.fresh_before.at] : []), ...exportFlag, ...reuseFlag, ...(opts.paidWindow ? ['--paid-window', opts.paidWindow.unit, '--window-cap-usd', String(opts.paidWindow.cap_usd)] : []), '--out', '"$SHOOTOUT_OUT"'].join(' ');
    const launch = c.launch ?? shimLaunch(c.system, c.configuration);
    const providers: Array<keyof typeof PROVIDER_KEYS> = [...(c.system === 'gbrain-defaults' ? ['openai', 'anthropic', 'voyage'] as const : ['openai', 'anthropic'] as const), ...(c.arms.some(a => a.readers.some(r => r.startsWith('particle:'))) ? ['particle'] as const : []), ...(c.arms.some(a => a.readers.some(r => r.startsWith('gemini:'))) ? ['gemini'] as const : [])];
    const stack = c.runner === 'shim' || IN_PROCESS_STACKS.has(c.system);
    // A configuration with its own bundle directory (OWN_BUNDLE_CONFIGS) names it on down too, or down reaches the pinned stack.
    const downConfig = OWN_BUNDLE_CONFIGS.includes(launch.config) ? ` --config ${launch.config}` : '';
    const command = stack ? `${launchPrefix(launch)}bash eval/systems/bootstrap.sh up --system ${c.system} --config ${launch.config} && ${run}; rc=$?; bash eval/systems/bootstrap.sh down --system ${c.system}${downConfig}; exit $rc` : run;
    /** A smoke measures what the estimate assumes, so its lease holds twice the estimate; a counted unit takes its cell's lease override (A20), else the estimate per shard (a Set W unit's share of its week's worlds). */
    const share = c.week && c.shards > 1 ? c.estimate.usd * weeklyUnitWorlds(c, i).length / c.week.worlds.length : c.estimate.usd / c.shards;
    const lease = !smoke && c.lease ? c.lease.usd : Math.max(0.01, Math.ceil((smoke ? 2 : 1) * share * 100) / 100);
    return {
      id, system: c.system, benchmark: c.benchmark, config: c.configuration, lease_usd: lease, command,
      // A launch's build arguments (F6's GBRAIN_BUN_IMAGE and GBRAIN_SHA) and an own-bundle configuration reach setup too, so the image it builds is the one up runs.
      setup_command: `${launchPrefix({ ...launch, env: Object.fromEntries(Object.entries(launch.env).filter(([k]) => k === 'GBRAIN_SHA' || k === 'GBRAIN_BUN_IMAGE')) })}bash eval/systems/bootstrap.sh setup${stack ? ` --system ${c.system}${downConfig}` : ''} --datasets ${c.benchmark}${c.only_conversations ? ` --conversations ${c.only_conversations.join(',')}` : ''}`,
      vm: { size: `standard-${VM_VCPU}` }, timeout_hours: Math.min(CELL_VM_MAX_HOURS, cellVmHours(c.expected_hours)), block: c.block, sealed: c.split !== 'dev',
      ...(smoke ? { smoke: true } : {}), ...(c.only_conversations ? { conversations: c.only_conversations } : {}), providers, pass: providers.map(p => PROVIDER_KEYS[p]),
      expected_hours: c.expected_hours, wave: headline(c) ? waveOf.get(`${c.id}|${i}`)! : t1Waves + T2_WAVES[c.block],
      ...(c.snapshot_command ? { snapshot_command: c.snapshot_command } : {}), ...(c.restore_command ? { restore_command: c.restore_command } : {}),
      ...(c.kept_units ? { kept_unit: { index: i, size: c.kept_units } } : {}),
    };
  };
  const out: CellSpec[] = [];
  for (const c of m.cells) for (let i = 0; i < c.shards; i++) out.push(spec(c, i, false));
  if (opts.smoke) for (const c of m.smoke_cells ?? []) out.push(spec(c, 0, true));
  if (opts.addons) for (const c of m.addon_cells ?? []) for (let i = 0; i < c.shards; i++) out.push(spec(c, i, false));
  return out;
}

/** A campaign over named launch units alone, under its own id and ledger cap (plan --units; F6 amendment A1). */
/**
 * cell_manifest: the manifest each unit's `cell.ts run` resolves its cell from (`--manifest`), for ids q1-cells.json and
 * f6-cells.json both define (A5), RS1's (rs1-cells.json), BG1's (bg1-cells.json) and BG1-C's (bg1c-cells.json).
 * paid_window: the granted paid window an RS1 campaign runs in; every RS1 unit's command passes it and cap_usd as
 * --paid-window and --window-cap-usd, and an RS1 campaign needs it.
 */
export interface UnitSelection { campaign_id: string; cap_usd: number; units: string[]; cell_manifest?: CellManifestId; paid_window?: string; export_brain_snapshot?: string; brain_snapshot_dir?: string }

/** The Q1 scoreboard campaign manifest (shootout-cell.ts `q1-scoreboard-campaign`) for the cell manifest. */
export function campaignManifest(m: Manifest, opts: { smoke?: boolean; sealed?: { cap_usd: number }; smokeOnly?: boolean; units?: UnitSelection } = {}): Q1Campaign {
  const f6 = (m as { campaign_id?: string }).campaign_id;
  // F6 adds the temporal graph's 0.31.2 defaults (gpt-6-luna, text-embedding-3-small) to the models its campaign admits.
  const base = [...m.readers, ...Object.keys(m.prices), 'openai:gpt-4.1-mini', 'openai:text-embedding-3-large', 'anthropic:claude-opus-4-7', 'anthropic:claude-haiku-4-5', 'anthropic:claude-haiku-5-5', ...(f6 ? ['openai:gpt-6-luna', 'openai:text-embedding-3-small'] : [])];
  // RS1's and the BEAM-10M re-measure's cells live only in their own manifests, so every unit's run names that manifest, and RS1's the paid window it runs in.
  const cellManifest = opts.units?.cell_manifest ?? ('rs1_assumptions' in m ? 'rs1' : 'bn10_assumptions' in m ? 'bn10' : undefined);
  const u = opts.units;
  let paidWindow: { unit: string; cap_usd: number } | undefined;
  const candidateDefs = [...m.cells, ...(m.smoke_cells ?? []), ...(u ? (m.addon_cells ?? []) : [])];
  const selectedDefs = u ? candidateDefs.filter(c => u.units.some(id => id === c.id || id.startsWith(`${c.id}.c`))) : candidateDefs;
  const hasParticleUnit = selectedDefs.some(c => cellUsesParticle(c));
  const needsParticleWindow = cellManifest === 'bn10' && hasParticleUnit;
  if (cellManifest === 'rs1' || needsParticleWindow || (hasParticleUnit && u?.paid_window !== undefined)) {
    if (!u?.paid_window || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(u.paid_window) || !(u.cap_usd > 0)) {
      throw new Error(cellManifest === 'rs1'
        ? 'an RS1 campaign needs a unit selection naming its granted paid window (paid_window) and the window cap (cap_usd)'
        : 'a particle-1 campaign needs a unit selection naming its granted paid window (paid_window) and the window cap (cap_usd)');
    }
    paidWindow = { unit: u.paid_window, cap_usd: u.cap_usd };
  }
  const all = campaignCells(m, { ...opts, smoke: opts.smoke || opts.smokeOnly, cellManifest, addons: !!opts.units, paidWindow, exportBrainSnapshot: u?.export_brain_snapshot, brainSnapshotDir: u?.brain_snapshot_dir }).filter(c => (!opts.sealed || c.sealed) && (!opts.smokeOnly || c.smoke));
  if (u) {
    const unknown = u.units.filter(id => !all.some(c => c.id === id));
    if (!Q1_CAMPAIGN_ID.test(u.campaign_id) || !(u.cap_usd > 0) || (u.cell_manifest !== undefined && !CELL_MANIFESTS.includes(u.cell_manifest)) || !u.units.length || new Set(u.units).size !== u.units.length || unknown.length) {
      throw new Error(`a unit selection needs a q1-scoreboard campaign_id, a positive cap_usd and distinct known unit ids${unknown.length ? ` (unknown: ${unknown.join(', ')})` : ''}`);
    }
  }
  const cells = u ? all.filter(c => u.units.includes(c.id)) : all;
  // A campaign also admits the OpenAI-compatible readers its units read (the particle-1 add-on's), which no price table of the manifest lists.
  const compat = [...m.cells, ...(m.smoke_cells ?? []), ...(m.addon_cells ?? [])].filter(c => cells.some(x => x.id === c.id || x.id.startsWith(`${c.id}.c`))).flatMap(c => c.arms.flatMap(a => a.readers)).filter(isCompatModel);
  const models = [...new Set([...base, ...compat])].sort();
  const id = u ? u.campaign_id : f6 ? `${f6}${opts.smokeOnly ? '-dry-run' : opts.sealed ? '-sealed' : ''}` : opts.sealed ? 'q1-scoreboard-sealed' : 'q1-scoreboard';
  const dryCap = (m as { dry_run_cap_usd?: number }).dry_run_cap_usd;
  const blocks = [...m.blocks, ...(opts.smokeOnly && dryCap ? [{ id: m.smoke_cells[0]?.block ?? 'F6-dry', estimate_usd: Math.round(m.smoke_cells.reduce((s, c) => s + c.estimate.usd, 0) * 100) / 100, cap_usd: dryCap }] : [])];
  return {
    kind: 'q1-scoreboard-campaign', schema_version: 1, campaign_id: id, cap_usd: u?.cap_usd ?? opts.sealed?.cap_usd ?? (opts.smokeOnly && dryCap ? dryCap : m.cap_usd), ledger: `eval/reports/scoreboard/${id}/campaign.sqlite`,
    parameters: {}, hedge_classifier: 'none', cells, executes: EXECUTES,
    // F6's gbrain pin builds on a newer Bun image, named in its launch environment rather than in the bundle files.
    images: f6 ? Object.fromEntries(Object.entries({ ...pinnedImages(), 'gbrain-defaults/base:1.4.4-slim': F6_ASSUMPTIONS.bun_image.split('@')[1] }).sort(([a], [b]) => (a < b ? -1 : 1))) : pinnedImages(),
    blocks: Object.fromEntries(blocks.filter(b => cells.some(c => c.block === b.id)).map(b => [b.id, { estimate_usd: b.estimate_usd, cap_usd: b.cap_usd }])),
    output_caps: {
      ...DEFAULT_ROUTE_CAPS,
      ...pinnedJudgeRouteCaps([...m.cells, ...(m.smoke_cells ?? []), ...(m.addon_cells ?? []).filter(c => cells.some(x => x.id === c.id || x.id.startsWith(`${c.id}.c`)))].flatMap(c => c.arms)),
    }, route_classes: { ...DEFAULT_ROUTE_CLASSES }, schedule: { vcpu_cap_day: 128, vcpu_cap_night: 200 }, row_pull_every: ROW_FLUSH_EVERY, pull_interval_minutes: 10, models,
  };
}

/** paid_window: the granted paid window a BG1 campaign runs in; every unit's command passes it, and cap_usd as the window cap. */
export interface Bg1UnitSelection extends UnitSelection { paid_window: string }

/** BG1's Gemini key variable: the custody host's ~/.config/gbrain-evals/bg1.env names it, and no BG1 unit reads GEMINI_API_KEY. */
export const BG1_GEMINI_KEY_ENV = 'BG1_GEMINI_API_KEY';

/** Gemini's key for a paid BG1 run that holds its own provider keys (a re-read's lease proxy, a run without a lease proxy): BG1_GEMINI_API_KEY, never GEMINI_API_KEY. */
export function bg1GeminiKey(env: Record<string, string | undefined> = process.env): string {
  const key = env[BG1_GEMINI_KEY_ENV];
  if (key) return key;
  throw refuse({ code: 'KEY_MISSING', message: `${BG1_GEMINI_KEY_ENV} is not set`, why: 'BG1\'s canonical Gemini judge spends BG1\'s own key, never the shell\'s GEMINI_API_KEY',
    fix: { next: 'ask_user', user_message: `export ${BG1_GEMINI_KEY_ENV} from the custody host's bg1.env` } });
}

/** BG1's committed data, which BG1 campaigns add to EXECUTES so the campaign hash covers it. */
export const BG1_DATA_PATHS = ['eval/data/changing-facts-v1'];

/**
 * BG1's campaign manifest: campaignManifest over a unit selection that names its granted paid window, with every unit's
 * run naming bg1-cells.json and carrying --paid-window and --window-cap-usd, so bg1CellWindow lets the unit spend only
 * inside that window. A BG1 campaign without such a selection is refused before any file is written. Every unit's
 * canonical judge is Gemini, so its VM also receives BG1_GEMINI_API_KEY, which runRemote hands the lease proxy as
 * Gemini's key (gemini_key_env); every other campaign's providers and passes are campaignManifest's own. A sealed unit
 * carries its index and size in kept worlds (bg1_unit), so the custodian pushes only that unit's worlds (bg1CustodyPush).
 * Every unit's command exports the campaign's world end (GBRAIN_EVALS_BG1_WORLD_END: `worldEnd`, else the planning
 * shell's), so its VM's run and loaders resolve dates from the same world end as every other unit of the campaign.
 * Data paths (the stage 2 freeze): the campaign hash also covers BG1's committed data (BG1_DATA_PATHS, the dev worlds a
 * smoke unit reads), and a campaign with sealed units records the SHA-256 of the custodian's filled manifest
 * (`bg1Manifest`, else GBRAIN_EVALS_BG1_MANIFEST), which pins every sealed world; Campaign.custodyPush refuses a sealed
 * unit without it.
 * BG1-C: a manifest whose campaign_id is BG1-C's (bg1c-cells.json) plans the same way, with every unit's run naming
 * bg1c-cells.json and its sealed units' filled manifest from GBRAIN_EVALS_BG1C_MANIFEST recorded as
 * bg1c_manifest_sha256. A unit whose cell has descriptive_view false (every BG1-C cell) never calls Gemini, so it gets
 * no Gemini provider, key or gemini_key_env.
 * Cost and speed: a manifest whose campaign_id is CS1_CAMPAIGN (cs1-cells.json) plans the same way, every unit's run
 * naming cs1-cells.json; its units read public dev worlds only and no model judges them, so none is sealed or given Gemini.
 */
export function bg1CampaignManifest(m: Manifest, opts: { smoke?: boolean; sealed?: { cap_usd: number }; smokeOnly?: boolean; units?: Partial<Bg1UnitSelection>; worldEnd?: string; bg1Manifest?: string } = {}): Q1Campaign {
  const campaignId = (m as { campaign_id?: string }).campaign_id;
  const bg1c = campaignId === BG1C_SET.campaign, bg1c2 = campaignId === BG1C2_SET.campaign, cs1 = campaignId === CS1_CAMPAIGN;
  const set = bg1c2 ? BG1C2_SET : bg1c ? BG1C_SET : BG1_SET;
  const which: CellManifestId = bg1c2 ? 'bg1c2' : bg1c ? 'bg1c' : cs1 ? 'cs1' : 'bg1';
  const label = cs1 ? 'cost-and-speed' : set.label;
  const u = opts.units;
  if (!u?.paid_window || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(u.paid_window) || !(Number(u.cap_usd) > 0)) throw refuse({ code: 'PAID_FLAGS_MISSING', message: `a ${label} campaign needs a unit selection (--units) naming its granted paid window as paid_window, with the window cap as cap_usd`,
    why: `every ${label} unit spends real keys, so its command carries the granted window and the unit refuses outside it`, fix: { next: 'run', argv: [...FRONT, 'plan', '--manifest', which, '--units', '<selection with paid_window and cap_usd>', '--campaign-out', '<file>'] } });
  const { paid_window, ...units } = u as Bg1UnitSelection;
  const worldEnd = bg1WorldEnd({ worldEnd: opts.worldEnd });
  const campaign = campaignManifest(m, { ...opts, units: { ...units, cell_manifest: which } });
  const out = ' --out "$SHOOTOUT_OUT"';
  const defs = [...m.cells, ...(m.smoke_cells ?? []), ...(m.addon_cells ?? [])];
  const defOf = (id: string) => {
    const shard = /^(.+)\.c(\d+)$/.exec(id);
    const def = defs.find(d => (d.shards > 1 ? d.id === shard?.[1] : d.id === id));
    return { def, index: def && def.shards > 1 ? Number(shard![2]) : 0 };
  };
  const filled = opts.bg1Manifest ?? process.env[set.env.manifest];
  const held = campaign.cells.some(c => c.sealed) && filled && existsSync(filled) ? sha256File(filled) : null;
  const recorded = !held ? {} : bg1c2 ? { bg1c2_manifest_sha256: held } : bg1c ? { bg1c_manifest_sha256: held } : { bg1_manifest_sha256: held };
  return { ...campaign, executes: [...(campaign.executes ?? []), ...BG1_DATA_PATHS], ...recorded, cells: campaign.cells.map(cell => {
    if (cell.command.split(out).length !== 2) throw new Error(`${label} unit ${cell.id} has no single${out} in its command to put the paid window before`);
    const { def, index } = defOf(cell.id);
    const unit = cell.sealed && def?.kept_units ? { index, size: def.kept_units } : undefined;
    const gemini = def?.descriptive_view !== false ? { providers: [...(cell.providers ?? []), 'gemini' as const], pass: [...(cell.pass ?? []), BG1_GEMINI_KEY_ENV], gemini_key_env: BG1_GEMINI_KEY_ENV } : {};
    return { ...cell, ...gemini, ...(unit ? { bg1_unit: unit } : {}),
      command: `export GBRAIN_EVALS_BG1_WORLD_END=${worldEnd}; ${cell.command.replace(out, () => ` --paid-window ${paid_window} --window-cap-usd ${units.cap_usd}${out}`)}` };
  }) };
}

/**
 * One week's campaign manifest (#619 OV1): the week's cells from its cells.json as launch units of the existing Q1
 * campaign (campaignManifest, campaignCells), each run naming `--manifest weekly` inside the granted paid window, as BG1's
 * campaigns do. Every unit's command exports the week's run id (WEEKLY_RUN_ENV, which stamps every record the unit writes),
 * the SHA-256 of the cells.json bytes it must find (WEEKLY_CELLS_SHA256_ENV) and the week's world end, so the VM's run, its
 * loader and its records all name the same week. Each unit is sealed and carries its week (weekly_unit: the Set W batch and
 * the week's worlds, or one launch unit's of a cell split across VMs, weeklyUnitWorlds), so the custodian pushes only those worlds and the cells.json (shootout-cell.ts weeklyCustodyPush), and
 * the campaign records the SHA-256 of the batch's filled manifest (`bgwManifest`, else GBRAIN_EVALS_BGW_MANIFEST) and of
 * the cells.json, which Campaign.custodyPush holds every unit to. Refused without a granted window before any file is written.
 */
export function weeklyCampaignManifest(w: WeeklyCellsFile, o: { cellsPath: string; window: string; cap_usd: number; bgwManifest?: string }): Q1Campaign {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(o.window ?? '') || !(o.cap_usd > 0)) throw refuse({ code: 'PAID_FLAGS_MISSING', message: 'a weekly campaign needs the granted paid window and its cap',
    why: 'every weekly unit spends real keys, so its command carries the granted window and the unit refuses outside it', fix: { next: 'run', argv: ['bun', 'eval/runner/weekly-line/runner.ts', 'launch', '--run', '<run dir>', '--window-granted', '<unit>', '--window-cap-usd', '<cap>'] } });
  const week = w.cells[0]?.week;
  if (!week || w.cells.some(c => JSON.stringify(c.week) !== JSON.stringify(week))) throw refuse(usage(`${o.cellsPath} does not hold one week's cells`));
  const campaign = campaignManifest(weeklyManifest(w, o.cap_usd), { units: { campaign_id: `q1-scoreboard-${w.run_id}`, cap_usd: o.cap_usd, units: w.cells.flatMap(c => c.shards > 1 ? Array.from({ length: c.shards }, (_, i) => `${c.id}.c${i}`) : [c.id]), cell_manifest: 'weekly' } });
  const cellsSha = sha256File(o.cellsPath);
  const filled = o.bgwManifest ?? fromHome(process.env.GBRAIN_EVALS_BGW_MANIFEST);
  const held = filled && existsSync(filled) ? sha256File(filled) : null;
  const out = ' --out "$SHOOTOUT_OUT"';
  const exports = `export ${WEEKLY_RUN_ENV}=${w.run_id}; export ${WEEKLY_CELLS_SHA256_ENV}=${cellsSha}; export GBRAIN_EVALS_BG1_WORLD_END=${week.world_end}; `;
  return { ...campaign, executes: [...(campaign.executes ?? []), ...BG1_DATA_PATHS], weekly_cells_sha256: cellsSha, ...(held ? { bgw_manifest_sha256: held } : {}), cells: campaign.cells.map(cell => {
    if (cell.command.split(out).length !== 2) throw new Error(`weekly unit ${cell.id} has no single${out} in its command to put the paid window before`);
    const def = w.cells.find(c => cell.id === c.id || cell.id.startsWith(`${c.id}.c`))!;
    return { ...cell, sealed: true, weekly_unit: { batch: week.batch, worlds: cell.kept_unit ? weeklyUnitWorlds(def, cell.kept_unit.index) : [...week.worlds] },
      command: `${exports}${cell.command.replace(out, () => ` --paid-window ${o.window} --window-cap-usd ${o.cap_usd}${out}`)}` };
  }) };
}

/**
 * One campaign of the weekly line's pilot or judge check (`--manifest weekly-pilot`): the named units of the pilot
 * manifest as launch units of the existing Q1 campaign, each run naming `--manifest weekly-pilot` inside the granted
 * paid window at the campaign's cap, as BG1's campaigns do. Every unit's command exports the world end its bg1-dev load
 * resolves dates from, the gbrain build the manifest was generated at (WEEKLY_PILOT_GBRAIN_ENV) and its world length
 * (WEEKLY_PILOT_LENGTH_ENV), so the VM's run regenerates exactly these cells. The units read public dev worlds only, so none is sealed or pushed from custody, and
 * none is given Gemini. Every campaign of one window reserves from that window's ledger, whose program cap is the part of
 * the window's cap left after the caps of the window's mint, re-read and labelling commands (windowCapUsd), so a fresh
 * campaign counts what the window's other campaigns hold or have settled. The ledger sits under eval/reports/ in the
 * checkout, so every campaign of a window starts from one checkout. Refused without a granted window before any file is
 * written.
 */
export function weeklyPilotCampaignManifest(m: WeeklyPilotManifest, o: { units: string[]; campaign_id: string; cap_usd: number; window: string; windowCapUsd: number; worldEnd: string }): Q1Campaign {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(o.window ?? '') || !(o.cap_usd > 0) || !(o.windowCapUsd >= o.cap_usd)) throw refuse({ code: 'PAID_FLAGS_MISSING', message: 'a weekly pilot campaign needs the granted paid window and its cap',
    why: 'every pilot unit spends real keys, so its command carries the granted window and the unit refuses outside it', fix: { next: 'run', argv: ['bun', 'eval/runner/weekly-line/pilot.ts', 'campaigns', '--out', '<dir>', '--window-granted', '<unit>', '--world-end', '<Sunday>'] } });
  const worldEnd = bg1WorldEnd({ worldEnd: o.worldEnd });
  const campaign = campaignManifest(m, { units: { campaign_id: o.campaign_id, cap_usd: o.cap_usd, units: o.units, cell_manifest: 'weekly-pilot' } });
  const out = ' --out "$SHOOTOUT_OUT"';
  const exports = `export GBRAIN_EVALS_BG1_WORLD_END=${worldEnd}; export ${WEEKLY_PILOT_GBRAIN_ENV}=${m.gbrain_build.release}@${m.gbrain_build.commit}; export ${WEEKLY_PILOT_LENGTH_ENV}=${m.length}; `;
  return { ...campaign, ledger: `eval/reports/scoreboard/windows/${o.window}.sqlite`, paid_window: { unit: o.window, cap_usd: o.windowCapUsd },
    executes: [...(campaign.executes ?? []), ...BG1_DATA_PATHS], cells: campaign.cells.map(cell => {
    if (cell.command.split(out).length !== 2) throw new Error(`weekly pilot unit ${cell.id} has no single${out} in its command to put the paid window before`);
    return { ...cell, command: `${exports}${cell.command.replace(out, () => ` --paid-window ${o.window} --window-cap-usd ${o.cap_usd}${out}`)}` };
  }) };
}

export function renderPlan(m: Manifest): string {
  const cells = campaignCells(m);
  const waves = [...new Set(cells.map(c => c.wave!))].sort((a, b) => a - b).map(w => ({ w, n: cells.filter(c => c.wave === w).length, hours: Math.max(...cells.filter(c => c.wave === w).map(c => c.expected_hours ?? 0)), blocks: [...new Set(cells.filter(c => c.wave === w).map(c => c.block))].join(', ') }));
  const usd = (x: number) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const addon = m.blocks.filter(b => (m.addon_cells ?? []).some(c => c.block === b.id));
  const rs1 = 'rs1_assumptions' in m ? m as RS1Manifest : null;
  if (rs1) return [
    `RS1 cell manifest: ${m.cells.length} cells at the cap of 33 kept conversations, estimate ${usd(m.total_usd)} (hard cap ${usd(m.cap_usd)}); stage 1 ${usd(rs1.stage1_estimate_usd)} of its ${usd(rs1.stage1_cap_usd)} cap; ${rs1.reread_plans.length} particle-1 re-read plans.`,
    `Readers ${m.readers.join(', ')} at effort ${m.effort}; per-reader frontier judges ${Object.entries(rs1.frontier_judges).map(([r, j]) => `${r} -> ${j}`).join(', ')}; wave A units ${rs1.waves.A.length}, wave B units ${rs1.waves.B.length}.`, '',
    '| Cell | Block | System | Configuration | Shards | Estimate |', '|---|---|---|---|---:|---:|',
    ...[...m.cells, ...m.smoke_cells].map(c => `| ${c.id} | ${c.block} | ${c.system} | ${c.configuration} | ${c.shards} | ${usd(c.estimate.usd)} |`),
  ].join('\n');
  return [
    `Q1 cell manifest: ${m.cells.length} cells, ${m.cells.reduce((s, c) => s + c.arms.length, 0)} scoreboard cells, estimate ${usd(m.total_usd)} (PLAN §7 total ${usd(m.plan_total_usd)} including $260 shared work outside the cells), cap ${usd(m.cap_usd)}.`,
    `Readers ${m.readers.join(', ')} at effort ${m.effort}; prices from eval/runner/budget-ledger.ts; token assumptions in eval/runner/q1/cells/q1-cells.json.`, '',
    '| Block | PLAN §7 | Estimate | Hard cap (1.5x) |', '|---|---:|---:|---:|', ...m.blocks.filter(b => !addon.includes(b)).map(b => `| ${b.label} | ${usd(b.plan_usd)} | ${usd(b.estimate_usd)} | ${usd(b.cap_usd)} |`),
    `| Total (cells) | ${usd(m.plan_total_usd - 260)} | ${usd(m.total_usd)} | |`, ...addon.map(b => `| ${b.label}, outside the total | ${usd(b.plan_usd)} | ${usd(b.estimate_usd)} | ${usd(b.cap_usd)} |`), '',
    `| Wave | Launch units | Blocks | Expected hours |`, '|---:|---:|---|---:|', ...waves.map(w => `| ${w.w} | ${w.n} | ${w.blocks} | ${w.hours} |`), '',
    '| Cell | Block | System | Configuration | Arms | Shards | Estimate |', '|---|---|---|---|---:|---:|---:|',
    ...m.cells.map(c => `| ${c.id} | ${c.block} | ${c.system} | ${c.configuration} | ${c.arms.length} | ${c.shards} | ${usd(c.estimate.usd)} |`), '',
    'Next: `bun eval/runner/q1/cell.ts plan --campaign-out <file>` writes the campaign manifest the front door reads (`bun run eval:scoreboard plan --campaign <file>`).',
  ].join('\n');
}

// ─── CLI ─────────────────────────────────────────────────────────────

/** BG1-C's cell manifest (eval/runner/q1/cells/bg1c-cells.json, written by bg1c.ts). */
export const loadBG1CManifest = (path = BG1C_MANIFEST_PATH) => JSON.parse(readFileSync(path, 'utf8')) as BG1CManifest;
/** BG1-C2's cell manifest: built dynamically by bg1c2.ts unless an explicit JSON path is given. */
export const loadBG1C2Manifest = (path?: string): BG1C2Manifest => (path ? JSON.parse(readFileSync(path, 'utf8')) as BG1C2Manifest : buildBG1C2Manifest());

/**
 * The cell manifest `--manifest` names: q1 (default), f6, rs1, bg1, bg1c, bg1c2, bn10, weekly (the running week's cells.json,
 * loadWeeklyCells), weekly-pilot (the weekly line's pilot and judge check, loadWeeklyPilotManifest) or cs1 (cost and
 * speed's, cs1-cells.json).
 */
export function loadCellManifest(which?: string, env: Record<string, string | undefined> = process.env): Manifest {
  if (which !== undefined && !(CELL_MANIFESTS as readonly string[]).includes(which)) throw refuse(usage(`--manifest takes q1 or f6 (or rs1 for RS1's cells, bg1 for BG1's, bg1c for BG1-C's, bg1c2 for BG1-C2's, bn10 for the BEAM-10M re-measure's, weekly for the running week of the weekly line, weekly-pilot for its pilot and judge check, cs1 for cost and speed's), not ${which}`));
  return which === 'cs1' ? loadCS1Manifest() : which === 'f6' ? loadF6Manifest() : which === 'rs1' ? loadRS1Manifest() : which === 'bg1' ? loadBG1Manifest() : which === 'bg1c' ? loadBG1CManifest() : which === 'bg1c2' ? loadBG1C2Manifest() : which === 'bn10' ? loadBN10Manifest() : which === 'weekly' ? weeklyManifest(loadWeeklyCells(env)) : which === 'weekly-pilot' ? loadWeeklyPilotManifest(env) : loadManifest();
}

/**
 * The weekly line's pilot and judge check (`--manifest weekly-pilot`), generated by weekly-line.ts at the gbrain build
 * WEEKLY_PILOT_GBRAIN_ENV names and the world length WEEKLY_PILOT_LENGTH_ENV names (standard when unset; long runs on the
 * long dev worlds at set BGW-long's caps, alias on the alias dev worlds at set BGW's), both of which every pilot command exports, so the host and each VM resolve
 * the same cells. Refuses before any corpus, client or output exists when the build or the length is unset or malformed.
 */
export function loadWeeklyPilotManifest(env: Record<string, string | undefined> = process.env): WeeklyPilotManifest {
  try { const length = weeklyPilotLength(env); return buildWeeklyPilotManifest(weeklyPilotBuild(env), WEEKLY_PILOT_COUNTED[length], length); }
  catch (e) {
    throw refuse({ code: 'PREFLIGHT_FAILED', message: (e as Error).message, why: 'a pilot unit runs the cells its pilot plan generated, at the gbrain build that plan resolved',
      fix: { next: 'run', argv: ['bun', 'eval/runner/weekly-line/pilot.ts', 'plan'], user_message: `export ${WEEKLY_PILOT_GBRAIN_ENV}=<release>@<commit> as the pilot's campaigns do` } });
  }
}

/** The weekly runner's cells.json (weekly-line/runner.ts plan): one week's cell definitions and particle-1 re-read plans, under its run id. */
export interface WeeklyCellsFile { run_id: string; cells: CellDefinition[]; rereads: WeeklyLineRereadPlan[] }

/**
 * The running week's cells.json, as `--manifest weekly` resolves a weekly unit (#619 OV1): the file WEEKLY_CELLS_ENV
 * names, whose bytes must hash to WEEKLY_CELLS_SHA256_ENV (the launch's record, so a re-planned or edited file refuses)
 * and whose run id must be WEEKLY_RUN_ENV's, the run every record of the unit is stamped with. Refuses before any corpus,
 * client or output exists.
 */
export function loadWeeklyCells(env: Record<string, string | undefined> = process.env): WeeklyCellsFile {
  const path = fromHome(env[WEEKLY_CELLS_ENV]), want = env[WEEKLY_CELLS_SHA256_ENV], run = env[WEEKLY_RUN_ENV];
  const fail = (message: string) => refuse({ code: 'PREFLIGHT_FAILED', message, why: 'a weekly unit runs exactly the cells its week planned and launched, under that week\'s run id',
    fix: { next: 'ask_user', user_message: `launch the weekly cells through the weekly runner's unit order, which names ${WEEKLY_CELLS_ENV}, ${WEEKLY_CELLS_SHA256_ENV} and ${WEEKLY_RUN_ENV}` } });
  if (!path || !existsSync(path)) throw fail(`--manifest weekly reads the week's cells.json from ${WEEKLY_CELLS_ENV}, which ${path ? `names ${path}, a file that does not exist` : 'is not set'}`);
  const bytes = readFileSync(path);
  if (!want || sha256(bytes) !== want) throw fail(`${path} ${want ? `hashes to ${sha256(bytes).slice(0, 12)}, not the ${want.slice(0, 12)} the week's launch recorded` : `has no launch record: ${WEEKLY_CELLS_SHA256_ENV} is not set`}`);
  const file = JSON.parse(bytes.toString('utf8')) as WeeklyCellsFile;
  if (!run || !WEEKLY_RUN_ID.test(run) || file.run_id !== run) throw fail(`${path} holds run ${String(file.run_id)}'s cells, and ${WEEKLY_RUN_ENV} names ${run ? run : 'no run'}`);
  return file;
}

/**
 * A week's cells as a cell manifest, priced as BG1-C's is (bg1c.ts buildBG1CManifest): its cells, no smoke or add-on cells,
 * list prices for every reader, re-reader and judge and gbrain's extraction model, one block (BGW) at the window cap the
 * campaign names, and the line's campaign id, which gives its campaign gbrain's pinned Bun image as BG1-C's has.
 */
function weeklyManifest(w: WeeklyCellsFile, capUsd = 0): Manifest {
  const usd = Math.round(w.cells.reduce((s, c) => s + c.estimate.usd, 0) * 100) / 100;
  const readers = [...new Set(w.cells.flatMap(c => c.arms.flatMap(a => a.readers)))].sort();
  const models = [...new Set([...readers, ...w.rereads.flatMap(r => [r.reader, ...r.judges]), ...w.cells.flatMap(c => c.arms.flatMap(a => a.frontier?.judges ?? [])), F6_ASSUMPTIONS.extraction.model])].sort();
  return { readers, prices: Object.fromEntries(models.map(m => { const { input, output, cache_read, cache_write } = listPrice(m); return [m, { input, output, ...(cache_read !== undefined ? { cache_read } : {}), ...(cache_write !== undefined ? { cache_write } : {}) }]; })),
    cells: w.cells, smoke_cells: [], addon_cells: [], blocks: [{ id: 'BGW', label: 'weekly outcome line', plan_usd: usd, estimate_usd: usd, cap_usd: capUsd }],
    total_usd: usd, plan_total_usd: usd, cap_usd: capUsd, campaign_id: BGW_CAMPAIGN } as unknown as Manifest;
}

/** The cell manifest a BG1, BG1-C, weekly-line or cost-and-speed cell is defined in: weekly for the weekly line's block, weekly-pilot for its pilot and judge check, bg1c for BG1-C's blocks, cs1 for cost and speed's, else bg1. */
export const bg1CellManifest = (def: Pick<CellDefinition, 'block'>): CellManifestId => ((CS1_BLOCK_IDS as readonly string[]).includes(def.block) ? 'cs1' : def.block === 'BGW' ? 'weekly' : (WEEKLY_PILOT_BLOCK_IDS as readonly string[]).includes(def.block) ? 'weekly-pilot' : (BG1C2_BLOCK_IDS as readonly string[]).includes(def.block) ? 'bg1c2' : (BG1C_BLOCK_IDS as readonly string[]).includes(def.block) ? 'bg1c' : 'bg1');
const windowedLabel = (def: Pick<CellDefinition, 'block'>) => ({ weekly: 'Set W', 'weekly-pilot': 'weekly pilot', bg1c: 'BG1-C', bg1c2: 'BG1-C2', bg1: 'BG1', cs1: 'cost-and-speed' } as Record<string, string>)[bg1CellManifest(def)];

export function findCell(id: string, given?: Manifest, manifest?: string, env: Record<string, string | undefined> = process.env): CellDefinition {
  const m = given ?? loadCellManifest(manifest, env);
  const inManifest = (x: Manifest) => x.cells.find(c => c.id === id) ?? (x.smoke_cells ?? []).find(c => c.id === id) ?? (x.addon_cells ?? []).find(c => c.id === id);
  const c = inManifest(m);
  const f6 = !given && !manifest && existsSync(F6_MANIFEST_PATH) ? loadF6Manifest() : null;
  const hit = f6 ? inManifest(f6) : undefined;
  if (c && hit) throw refuse({ code: 'USAGE', message: `cell ${id} is defined in both ${rel(MANIFEST_PATH)} and ${rel(F6_MANIFEST_PATH)}, with different arms or judging`, why: 'a cell runs the definition its campaign was planned from; an id both manifests define cannot be resolved without naming the manifest', fix: { next: 'run', argv: [...FRONT, 'show', '--cell', id, '--manifest', 'f6'], user_message: 'pass --manifest q1 or --manifest f6' } });
  if (c ?? hit) return (c ?? hit)!;
  const near = [...m.cells, ...(m.smoke_cells ?? []), ...(m.addon_cells ?? [])].filter(x => x.id.includes(id.split('.')[0] ?? '')).slice(0, 5).map(x => x.id);
  throw refuse({ code: 'USAGE', message: `no cell ${id} in ${rel(MANIFEST_PATH)}`, why: 'run, show and merge take a cell id from the generated manifest', fix: { next: 'run', argv: [...FRONT, 'plan'], user_message: near.length ? `did you mean ${near.join(', ')}?` : 'list the cells with plan' } });
}

/** `--reanswer-outcomes harness_invalid,reader_error`: the outcomes a ruling sends back (default harness_invalid). */
function reanswerOutcomes(raw: string | undefined): Outcome[] | null {
  if (!raw) return null;
  const list = raw.split(',');
  const bad = list.filter(o => !(OUTCOMES as readonly string[]).includes(o) || FINAL.has(o as Outcome));
  if (bad.length) throw refuse(usage(`--reanswer-outcomes takes failure outcomes only; ${bad.join(', ')} is not one`));
  return list as Outcome[];
}

const usage = (message: string): ScoreboardMessage => ({ code: 'USAGE', message, why: 'the cell runner has four subcommands: plan, show, run, merge', fix: { next: 'run', argv: [...FRONT, 'plan'] } });

type CellProxyStatus = { keyless?: unknown; paid?: unknown; mode?: unknown; lease_usd?: unknown };
const cellProxyStatus = (proxy: string): Promise<CellProxyStatus | null> =>
  fetch(`${proxy.replace(/\/$/, '')}/__proxy/status`, { signal: AbortSignal.timeout(5000) })
    .then(r => r.ok ? r.json() as Promise<CellProxyStatus | null> : null).catch(() => null);

function verifiedProxyMode(status: CellProxyStatus | null): boolean {
  if (status?.keyless === true) return true;
  if (status?.keyless === false && status.paid === true) return false;
  throw refuse({ code: 'PREFLIGHT_FAILED', message: `the upstream mode is unknown (the lease proxy reports keyless ${String(status?.keyless ?? 'nothing')}, paid ${String(status?.paid ?? 'nothing')})`,
    why: 'a cell labels staged work or its receipt keyless only when the lease proxy reports a keyless upstream, and paid only when it reports that every provider goes to its real host; any other proxy, such as a stand-in with dummy keys, is neither',
    fix: { next: 'report', user_message: 'start the lease proxy with keylessUpstream and placeholder keys for a rehearsal, or with no --upstream for a paid run, or run through the required paid ledger guard' } });
}

/**
 * BG1's paid-window guard for `run` on a BG1 cell (eval/runner/paid-arm.ts, the shared window guard): a run needs the
 * granted window (--paid-window <unit> --window-cap-usd <n>) unless its lease proxy itself reports a keyless upstream
 * (GET /__proxy/status; an inherited SHOOTOUT_KEYLESS_UPSTREAM is never trusted). Under a lease proxy the cap checked is
 * the lease that status reports in lease mode, and a SHOOTOUT_LEASE_USD that differs from it (or is not a number) refuses; without one it is
 * the ledger's program cap and the run's budget. Refuses with exit 2 before any provider client, corpus or output exists.
 * Returns whether the lease proxy reports a keyless upstream, the one case a bg1-dev load may read the template fixtures.
 * A BG1-C cell (bg1c-cells.json) takes the same guard, and its refusal names --manifest bg1c.
 */
export async function bg1CellWindow(argv: string[], def: CellDefinition, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const one = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const proxy = (one('--provider-proxy') ?? env.SHOOTOUT_PROXY ?? '').replace(/\/$/, '') || null;
  const status = proxy ? await cellProxyStatus(proxy) : null;
  const held = status?.mode === 'lease' && typeof status.lease_usd === 'number' && status.lease_usd > 0 ? status.lease_usd : null;
  if (def.block === 'CS1-capacity' && status?.keyless !== true) throw refuse({ code: 'USAGE', message: `${def.id} is a keyless-only capacity unit: it runs by hand against the fake upstream, behind a lease proxy that reports a keyless upstream, and never in a paid window`,
    why: 'the capacity block has no cap of its own to spend under; it measures the write-to-queryable path before any paid run', fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--manifest', 'cs1', '--provider-proxy', '<keyless lease proxy>'] } });
  const named = env.SHOOTOUT_LEASE_USD;
  const differs = !!named && held !== null && !(Math.abs(Number(named) - held) <= 1e-9);
  try {
    requireBg1Window(argv, { what: `${windowedLabel(def)} cell ${def.id}`, keyless: status?.keyless === true,
      caps: () => proxy ? [{ label: differs ? `the lease proxy's lease (its status reports ${held}, SHOOTOUT_LEASE_USD names ${named})` : "the lease proxy's lease (GET /__proxy/status in lease mode)", usd: differs ? null : held }] : bg1LedgerCaps(budgetOptionsFrom(argv).ledgerPath, one('--budget-run-id')) });
  } catch (e) {
    if (!(e instanceof Bg1WindowRefusal)) throw e;
    throw refuse({ code: 'PAID_FLAGS_MISSING', message: e.message, why: `every ${windowedLabel(def)} cell that can spend real keys runs inside a granted paid window, and no cap it spends under exceeds the window cap`,
      fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--manifest', bg1CellManifest(def), '--paid-window', '<granted unit>', '--window-cap-usd', '<granted cap>'] } });
  }
  return proxy ? verifiedProxyMode(status) : false;
}

/**
 * The guard `run` puts in front of a windowed cell (isWindowedBenchmark: BG1, BG1-C and Set W): the granted paid window
 * (bg1CellWindow), the world-end clock, and Gemini's key handed only to a cell whose answers get the Gemini view. Returns
 * whether the lease proxy reports a keyless upstream, or null for a cell that is not windowed. It runs before any provider
 * client, corpus or output exists.
 */
export async function windowedRunGuard(argv: string[], def: CellDefinition, env: Record<string, string | undefined> = process.env): Promise<boolean | null> {
  if (!isWindowedBenchmark(def.benchmark)) return null;
  const one = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const keyless = await bg1CellWindow(argv, def, env);
  bg1RunClock({ env });
  if (!(one('--provider-proxy') ?? env.SHOOTOUT_PROXY)) { if (def.descriptive_view === false) delete env.GEMINI_API_KEY; else env.GEMINI_API_KEY = bg1GeminiKey(env); }
  return keyless;
}

type UpstreamOptions = Required<Pick<CellOptions, 'keyless' | 'paidWindow'>>;
/**
 * The run's verified upstream and any accepted window. A non-windowed run without a proxy gets its mode only after
 * the caller runs the paid ledger guard.
 */
export async function runUpstreamOptions(argv: string[], def: CellDefinition, env: Record<string, string | undefined> = process.env): Promise<UpstreamOptions | null> {
  const one = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const proxy = (one('--provider-proxy') ?? env.SHOOTOUT_PROXY ?? '').replace(/\/$/, '') || null;
  if (one('--manifest') === 'rs1') return rs1CellWindow(argv, def, proxy, env);
  const guarded = await windowedRunGuard(argv, def, env);
  if (guarded !== null) return { keyless: guarded, paidWindow: guarded ? null : one('--paid-window') ?? null };
  const activeArms = one('--arms')?.split(',').map(s => s.trim()).filter(Boolean) ?? null;
  if (cellUsesParticle(def, activeArms)) return rs1CellWindow(argv, def, proxy, env);
  return proxy ? { keyless: verifiedProxyMode(await cellProxyStatus(proxy)), paidWindow: null } : null;
}

/** The paid-run guard for `run` without a lease proxy: --paid and an open ledger run with room for the estimate. */
/** Refuses a run the budget run can't cover: the estimate of the arms it runs (every arm without --arms), cut to --limit's share. */
export function paidGuard(argv: string[], def: CellDefinition, limit: number | null, arms: readonly string[] | null = null): number {
  const { estimate: whole, ...rest } = def;
  const picked = arms ? def.arms.filter(a => arms.includes(a.id)) : def.arms;
  const cell = picked.length && picked.length < def.arms.length ? estimateCell({ ...rest, arms: picked }) : whole;
  const estimate = Math.round((limit ? cell.usd * Math.min(1, limit / ALL_SETS[def.set].questions) + (cell.lines.ingest ?? 0) : cell.usd) * 100) / 100;
  try { requirePaidArm(argv, { arm: `q1 cell ${def.id}`, estimateUsd: estimate, ledgerPath: budgetOptionsFrom(argv).ledgerPath }); }
  catch (e) {
    if (!(e instanceof PaidArmRefusal)) throw e;
    throw refuse({ code: 'PAID_FLAGS_MISSING', message: e.message, why: 'a cell calls paid readers, judges and (for some systems) embeddings; every paid request is reserved in the budget ledger first, or charged to a lease proxy\'s lease',
      fix: { next: 'ask_user', user_message: `Cell ${def.id} is estimated at $${estimate.toFixed(2)}. Ask whether to open a ledger run for it (bun eval/runner/budget-ledger.ts open --runner q1-${def.block} --budget-usd <dollars>), then rerun with --paid --budget-run-id <id>.`, verify: ['bun', 'eval/runner/budget-ledger.ts', 'status'] },
      state: { estimate_usd: estimate, block: def.block } });
  }
  return estimate;
}

/**
 * RS1's paid-window guard for `run --manifest rs1` (eval/runner/paid-arm.ts): a run needs the granted window
 * (--paid-window <unit> --window-cap-usd <n>) unless its lease proxy itself reports a keyless upstream
 * (GET /__proxy/status; an inherited SHOOTOUT_KEYLESS_UPSTREAM is never trusted). Under a lease proxy the cap checked is
 * the lease that status reports in lease mode, and a SHOOTOUT_LEASE_USD that differs from it (or is not a number) refuses;
 * without one it is the ledger's program cap and the run's budget. Refuses with exit 2 before any provider client exists.
 */
export async function rs1CellWindow(argv: string[], def: CellDefinition, proxy: string | null, env: Record<string, string | undefined> = process.env): Promise<UpstreamOptions> {
  const one = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const status = proxy ? await cellProxyStatus(proxy) : null;
  const held = status?.mode === 'lease' && typeof status.lease_usd === 'number' && status.lease_usd > 0 ? status.lease_usd : null;
  const named = env.SHOOTOUT_LEASE_USD;
  const differs = !!named && held !== null && !(Math.abs(Number(named) - held) <= 1e-9);
  const isRs1 = one('--manifest') === 'rs1';
  try {
    const window = requireRs1Window(argv, { what: isRs1 ? `RS1 cell ${def.id}` : `particle-1 cell ${def.id}`, keyless: status?.keyless === true,
      caps: () => proxy ? [{ label: differs ? `the lease proxy's lease (its status reports ${held}, SHOOTOUT_LEASE_USD names ${named})` : "the lease proxy's lease (GET /__proxy/status in lease mode)", usd: differs ? null : held }] : ledgerCaps(budgetOptionsFrom(argv).ledgerPath, one('--budget-run-id')) });
    return { keyless: proxy ? verifiedProxyMode(status) : false, paidWindow: window?.unit ?? null };
  } catch (e) {
    if (!(e instanceof WindowRefusal)) throw e;
    throw refuse({ code: 'PAID_FLAGS_MISSING', message: e.message, why: 'every RS1 cell that can spend real keys runs inside a granted paid window, and no cap it spends under exceeds the window cap',
      fix: { next: 'run', argv: [...FRONT, 'run', '--cell', def.id, '--manifest', 'rs1', '--paid-window', '<granted unit>', '--window-cap-usd', '<granted cap>'] } });
  }
}

export async function main(argv: string[]): Promise<number> {
  const one = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const many = (n: string) => argv.flatMap((a, i) => (a === n ? [argv[i + 1]] : []));
  const json = argv.includes('--json');
  const sub = argv[0];
  if (sub === 'plan') {
    // --manifest f6: F6's manifest (eval/runner/q1/cells/f6-cells.json); --dry-run-only keeps its dry-run cells alone;
    // --manifest rs1: RS1's (rs1-cells.json), refused while its stage 1 estimate is above stage 1's cap;
    // --manifest bg1: BG1's (bg1-cells.json), refused the same way at BG1's stage 1 cap;
    // --manifest bg1c: BG1-C's (bg1c-cells.json), planned as BG1's are (bg1CampaignManifest), and --manifest cs1 cost and speed's (cs1-cells.json);
    // --units <file>: a UnitSelection (JSON), the named units alone under its own campaign id and cap.
    if (one('--manifest') === 'weekly') throw refuse(usage('the weekly cells are planned by the weekly runner (bun eval/runner/weekly-line/runner.ts plan), which writes the week\'s cells.json, and launched by its launch, which writes the campaign'));
    if (one('--manifest') === 'weekly-pilot') throw refuse(usage('the weekly line\'s pilot and judge check are planned by bun eval/runner/weekly-line/pilot.ts plan, and their campaigns written by its campaigns command'));
    const m = loadCellManifest(one('--manifest'));
    const over = one('--manifest') === 'rs1' ? stage1OverCap(m as RS1Manifest) : one('--manifest') === 'bg1' ? bg1Stage1OverCap(m as BG1Manifest) : null;
    if (over) throw refuse(over);
    const campaignOut = one('--campaign-out');
    const sealedCap = one('--sealed-cap-usd');
    if (sealedCap !== undefined && !(Number(sealedCap) > 0)) throw refuse(usage('--sealed-cap-usd needs a positive dollar amount'));
    const smokeOnly = argv.includes('--dry-run-only');
    const unitsFile = one('--units');
    if (unitsFile && !campaignOut) throw refuse(usage('--units needs --campaign-out <file>'));
    const units = unitsFile ? JSON.parse(readFileSync(resolve(unitsFile), 'utf8')) as UnitSelection : undefined;
    if (campaignOut) { writeAtomic(resolve(campaignOut), JSON.stringify((['bg1', 'bg1c', 'bg1c2', 'cs1'].includes(one('--manifest') ?? '') ? bg1CampaignManifest : campaignManifest)(m, { smoke: smokeOnly || argv.includes('--with-smoke'), smokeOnly, sealed: sealedCap ? { cap_usd: Number(sealedCap) } : undefined, units }), null, 2) + '\n'); console.error(`campaign manifest written to ${campaignOut}; next: bun run eval:scoreboard plan --campaign ${campaignOut}`); }
    console.log(json ? JSON.stringify({ ...m, waves: campaignCells(m).map(c => ({ id: c.id, wave: c.wave, lease_usd: c.lease_usd })) }, null, 2) : renderPlan(m));
    return 0;
  }
  if (sub === 'show') {
    const id = one('--cell');
    if (!id) throw refuse(usage('show needs --cell <id>'));
    const c = findCell(id, undefined, one('--manifest'));
    if (json) { console.log(JSON.stringify(c, null, 2)); return 0; }
    console.log([`${c.id}: ${c.system} (${c.configuration}) on ${c.set} (${c.benchmark}, split ${c.split}), block ${c.block}, ${c.runner}, estimate $${c.estimate.usd.toFixed(2)}`,
      ...c.arms.map(a => `  ${a.cell_id}: ${a.mode}${a.budget ? ` ${a.budget}` : ''}${a.policy ? ` (${a.policy})` : ''}, readers ${a.readers.join(', ') || 'none'}${Object.keys(a.reader_replicates).length ? `, replicates ${JSON.stringify(a.reader_replicates)}` : ''}${a.frontier ? `, frontier ${a.frontier.judges.join('+')}${a.frontier.sample ? ` on ${a.frontier.sample} questions` : ''}` : ''}${a.judge_repeats ? `, ${a.judge_repeats.count} judge repeats (eval/runner/judge-repeat.ts)` : ''}`),
      `  run: ${[...FRONT, 'run', '--cell', c.id, '--paid', '--budget-run-id', '<id>'].join(' ')}`].join('\n'));
    return 0;
  }
  if (sub === 'run' || sub === 'merge') {
    const id = one('--cell');
    if (!id) throw refuse(usage(`${sub} needs --cell <id>`));
    const def = findCell(id, undefined, one('--manifest'));
    const out = resolve(one('--out') ?? process.env.SHOOTOUT_OUT ?? join(REPO_ROOT, 'eval/reports/q1', def.id));
    if (sub === 'merge') {
      const from = many('--from').map(f => resolve(f));
      if (!from.length) throw refuse(usage('merge needs --from <shard out dir>...'));
      const res = mergeCell(def, from, out);
      console.log(JSON.stringify(res, null, 2));
      return res.every(r => r.status === 'complete') ? 0 : 4;
    }
    const limit = one('--limit') ? Number(one('--limit')) : null;
    const proxy = (one('--provider-proxy') ?? process.env.SHOOTOUT_PROXY ?? '').replace(/\/$/, '') || null;
    let upstream = await runUpstreamOptions(argv, def);
    if (!proxy) {
      const estimate = paidGuard(argv, def, limit, one('--arms')?.split(',') ?? null);
      startPaidRun(`q1-cell:${def.id}`, { ...budgetOptionsFrom(argv), estimateUsd: estimate });
      upstream ??= { keyless: false, paidWindow: null };
    }
    const shardRaw = one('--shard') ?? '0/1';
    const [si, sn] = shardRaw.split('/').map(Number);
    if (!Number.isInteger(si) || !Number.isInteger(sn) || sn < 1 || si < 0 || si >= sn) throw refuse(usage('--shard must look like i/n with 0 <= i < n'));
    const result = await runCell(def, { out, limit, shard: { index: si, count: sn }, arms: one('--arms')?.split(',') ?? null, systemUrl: one('--system-url') ?? null, providerProxy: proxy, ...upstream,
      maxAttempts: one('--max-attempts') ? Number(one('--max-attempts')) : undefined, frontier: !argv.includes('--no-frontier'),
      finishTimeoutS: one('--finish-timeout-s') ? Number(one('--finish-timeout-s')) : undefined, probeTimeoutMs: one('--probe-timeout-s') ? Number(one('--probe-timeout-s')) * 1000 : undefined,
      reanswerInvalidBefore: one('--reanswer-invalid-before') ?? null, reanswerOutcomes: reanswerOutcomes(one('--reanswer-outcomes')), freshBefore: one('--fresh-before') ?? null,
      exportBrainSnapshot: one('--export-brain-snapshot') ?? null, brainSnapshotDir: one('--brain-snapshot-dir') ?? null, brainSnapshotSha256: one('--brain-snapshot-sha256') ?? null });
    const agg = one('--aggregates');
    if (agg) writeAtomic(resolve(agg), JSON.stringify(cellAggregates(result.arms), null, 2) + '\n');
    // A22: a shard is judged on its own share; the whole cell's status needs every shard (merge).
    const s = result.share;
    const line = s ? `${def.id} shard ${s.shard} ${s.complete ? 'complete for its share' : 'incomplete for its share'} (${s.questions} questions${s.gaps.length ? `; gaps: ${s.gaps.map(g => `${g.cell_id} ${g.rows_missing} rows, ${g.answers_missing} answers, ${g.unjudged} unjudged`).join('; ')}` : ''})${result.stopped ? ` (stopped: ${result.stopped})` : ''}; out ${out}`
      : `${def.id} ${result.status}${result.stopped ? ` (stopped: ${result.stopped})` : ''}: ${result.arms.map(a => `${a.cell_id} ${a.status} ${a.answers} answers`).join('; ')}; out ${out}`;
    console.log(json ? JSON.stringify(result, null, 2) : line);
    if (s) return s.complete && result.status !== 'invalid' ? 0 : 4;
    return result.status === 'complete' ? 0 : 4;
  }
  throw refuse(usage(sub ? `unknown subcommand ${sub}` : 'a subcommand is required'));
}

if (import.meta.main) {
  try { process.exit(await main(process.argv.slice(2))); }
  catch (e) {
    if (e instanceof ScoreboardError) { process.stderr.write(renderMessage(e.op) + '\n'); process.exit(exitCodeOf(e.op)); }
    if (e instanceof DecideError) { process.stderr.write(renderOperatorMessage(e.op) + '\n'); process.exit(e.op.fix.next === 'ask_user' ? 3 : 2); }
    throw e;
  }
}
