/**
 * The ontology-sql runner for the agent arms (C2, GB, GB+): one dataset, one arm (or all three for the CI slice), one
 * model, a seeded unit order, NVIDIA's scorer afterwards and a receipt (docs/benchmarks/2026-11-29-ontology-sql-
 * preregistration.md). C1 and AO run in NVIDIA's own harness and are not started here.
 *
 *   bun eval/runner/ontology-sql/run.ts --dataset <id> --arm C2|GB|GBPLUS --model <id> --output <dir>
 *     [--evidence with-evidence|no-evidence] [--limit n] [--seed s] [--leaked-only] [--concurrency n]
 *     [--cache <dir>] [--dsn <url>] [--db-root <dir>] [--paid --budget-run-id <id> [--budget-ledger <path>]]
 *   bun eval/runner/ontology-sql/run.ts --ci-slice --output <dir>
 *
 * Without `--paid` the run is hermetic (`withHermeticEnv`: every provider key stripped, a throwaway GBRAIN_HOME) and
 * runs only the scripted fake model `fake:scripted`; every fetch is refused and counted, so a hermetic run that tried
 * the network says so in its receipt. A model under test needs `--paid --budget-run-id <id>`: `requirePaidArm` checks the
 * ledger run, `startPaidRun` joins it, the provider keys move out of the process environment into the metering proxy
 * (eval/runner/harness-metering-proxy.ts, label `agent`), and the model's client gets only the proxy's loopback base
 * URLs and tokens. gbrain searches as shipped in a paid run: its default embedder and reranker (Voyage) go through the
 * same proxy under the label `gbrain`, with the proxy's Voyage base URL and that label's token, so pages are embedded at
 * import and search uses vectors and the reranker (query expansion stays off). A paid GB or GB+ run refuses
 * (GBRAIN_NOT_METERED) when the proxy cannot serve Voyage, and the load refuses when gbrain's gateway would reach Voyage
 * any other way. The hermetic run and the CI slice keep gbrain keyword-only, and the receipt says which one ran.
 *
 * `--ci-slice` is the keyless CI check: the committed synthetic slice, all three arms, the scripted model (it runs the
 * gold query and submits it; a plumbing control, never capability evidence), real gbrain tool calls over the
 * exported pages and the real scorer. Its gates: every unit answered, each arm's pilot check, every GB and GB+ unit
 * read an exported page through gbrain, every prediction scored, every scored row correct, and no network request.
 *
 * Units run in an order shuffled by `--seed` (default 1). A unit that ends in a transport or harness error is retried
 * once; particle-1 only when the failure is proven to have happened before anything was sent. A `budget_refused`
 * unit stops scheduling (the run pauses at that boundary) and writes no prediction, so rerunning the same command with
 * the same `--output` resumes: units with a prediction are skipped. Outputs in `--output`:
 *
 *   predictions.jsonl  one Prediction per finished unit (its final attempt)
 *   attempts.jsonl     every attempt, retries and paused units included
 *   traces/            one trace per attempt: every model turn and tool call with its result
 *   pages/<db_id>/     the gbrain pages the GB arms read
 *   tasks.jsonl, databases.json, scored.jsonl   score.py's inputs and output
 *   receipt.json       gbrain pin, runner commit, dataset and page hashes, prompt hashes, models, settings, counts
 */
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { budgetOptionsFrom, receiptCost, startPaidRun } from '../budget-ledger.ts';
import { gbrainPin, gbrainVersion } from '../gbrain-version.ts';
import { DECIDE_OFF, enterHermeticEnv, redactUrlPasswords, withHermeticEnv } from '../hermetic-env.ts';
import { METERED_PROVIDERS, startMeteringProxy, type MeteringProxy, type RequestLogLine } from '../harness-metering-proxy.ts';
import { PaidArmRefusal, requirePaidArm } from '../paid-arm.ts';
import { BENCHMARK_VERSION, RECEIPT_SCHEMA_VERSION, noModelSpend, sourceTreeIdentity, productIdentity, verdictFromGates, writeReceipt, type GateOutcome, type Receipt } from '../receipt.ts';
import {
  AGENT_ARMS, ANTHROPIC_MAX_TOKENS, CHAT_MAX_COMPLETION_TOKENS, GBRAIN_RESULT_MAX_CHARS, GBRAIN_TOOLS, RUN_SQL_BUDGET, TOOL_CALL_BUDGET,
  gbrainTools, providerClient, runUnit, scriptedClient, sha256, systemPromptHashes,
  type AgentArm, type GbrainTools, type ModelClient, type ModelRequest, type ScriptStep, type UnitTrace,
} from './agent-loop.ts';
import { DATASET_IDS, DatasetError, loadDataset } from './datasets.ts';
import { CONFIRMATORY_MODEL, MODELS_UNDER_TEST, REASONING_SETTING } from './models.ts';
import { RUN_SQL_MAX_ROWS, RUN_SQL_TIMEOUT_MS } from './sql.ts';
import { GbrainNotMetered, exportPages, introspectSchema, loadIntoGbrain, writeExport, type GbrainSearch, type LoadedBrain } from './to-pages.ts';
import type { DatasetId, EvidenceCondition, OsqlDatabase, OsqlTask, Prediction, UnitOutcome } from './types.ts';

export const CATEGORY = 'ontology-sql';
export const FAKE_MODEL = 'fake:scripted';
export const SCORE_PY = resolve(import.meta.dir, 'score.py');
const REPO_ROOT = resolve(import.meta.dir, '../../..');
/** Upstream commits NVIDIA's arms run at, recorded in every receipt so the two halves of a comparison can be matched. */
export const UPSTREAM_PINS = {
  'NVIDIA/auto-ontology-eval': '871bb9244ae8efc57a950721e4496dbb4c3adbb5',
  'NVIDIA/auto-ontology': 'e83ea37c74408bf1babdc6a2f75a0abd9f85f7a7',
  'NVIDIA-NeMo/Gym': '5d6429f5b1362af47954d8cf72f03cbe443ff941',
} as const;
/** The preregistration's pilot bound: no more than this share of an arm's units may end with no output. */
export const PILOT_MAX_NO_OUTPUT = 0.05;

export type RunRefusalCode = 'USAGE' | 'MODEL_NOT_ALLOWED' | 'ARM_NOT_ALLOWED' | 'SCORER_MISSING' | 'DATASET' | 'GBRAIN_NOT_METERED';

/** A refusal before anything runs, with a stable code and the step that clears it. */
export class RunRefusal extends Error {
  constructor(readonly code: RunRefusalCode, readonly what: string, readonly fix: string) {
    super(`${code}: ${what}`);
    this.name = 'RunRefusal';
  }
}

export interface RunOptions {
  dataset: DatasetId;
  arms: AgentArm[];
  model: string;
  evidence: EvidenceCondition;
  limit: number | null;
  seed: number;
  output: string;
  paid: boolean;
  ciSlice: boolean;
  leakedOnly: boolean;
  concurrency: number;
  cacheDir: string | null;
  dsn: string | null;
  dbRoot: string | null;
  /** The scorer script; tests pass a stand-in. */
  scorer: string;
  argv: string[];
}

function flag(argv: readonly string[], name: string): string | undefined {
  const eq = argv.find(a => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1] : undefined;
}

const KNOWN_FLAGS = new Set(['--dataset', '--arm', '--model', '--evidence', '--limit', '--seed', '--output', '--paid', '--budget-run-id', '--budget-ledger', '--ci-slice', '--leaked-only', '--concurrency', '--cache', '--dsn', '--db-root', '--scorer']);

function positiveInt(raw: string | undefined, name: string, fallback: number | null): number | null {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new RunRefusal('USAGE', `${name} must be a positive whole number (got ${JSON.stringify(raw)})`, `pass ${name} <n>`);
  return n;
}

/** Parse and check the command line; nothing runs and nothing is written on a refusal. */
export function parseArgs(argv: string[]): RunOptions {
  for (const a of argv) if (a.startsWith('--') && !KNOWN_FLAGS.has(a.split('=')[0]!)) throw new RunRefusal('USAGE', `unknown flag ${a}`, 'see the usage at the top of eval/runner/ontology-sql/run.ts');
  const output = flag(argv, '--output');
  if (!output) throw new RunRefusal('USAGE', '--output <dir> is required', 'pass --output eval/reports/ontology-sql/<run>');
  const ciSlice = argv.includes('--ci-slice');
  const paid = argv.includes('--paid');
  const base = { output: resolve(output), paid, ciSlice, argv, scorer: resolve(flag(argv, '--scorer') ?? SCORE_PY), cacheDir: flag(argv, '--cache') ?? null, dsn: flag(argv, '--dsn') ?? null, dbRoot: flag(argv, '--db-root') ?? null };
  if (ciSlice) {
    for (const f of ['--dataset', '--arm', '--model', '--paid', '--budget-run-id', '--evidence', '--limit', '--leaked-only']) if (argv.some(a => a === f || a.startsWith(`${f}=`))) throw new RunRefusal('USAGE', `--ci-slice fixes the dataset, arms, model and evidence; ${f} does not apply`, 'drop it, or run without --ci-slice');
    return { ...base, dataset: 'ci-slice', arms: [...AGENT_ARMS], model: FAKE_MODEL, evidence: 'with-evidence', limit: null, seed: 1, leakedOnly: false, concurrency: 3 };
  }
  const dataset = flag(argv, '--dataset') as DatasetId | undefined;
  if (!dataset || !DATASET_IDS.includes(dataset)) throw new RunRefusal('USAGE', `--dataset must be one of ${DATASET_IDS.join(', ')}`, 'pass --dataset <id>');
  const arm = flag(argv, '--arm') as AgentArm | undefined;
  if (!arm || !AGENT_ARMS.includes(arm)) throw new RunRefusal('USAGE', `--arm must be one of ${AGENT_ARMS.join(', ')} (C1 and AO run in NVIDIA's harness)`, 'pass --arm C2, GB or GBPLUS');
  const model = flag(argv, '--model');
  if (!model || (model !== FAKE_MODEL && !(MODELS_UNDER_TEST as readonly string[]).includes(model))) throw new RunRefusal('MODEL_NOT_ALLOWED', `--model must be one of ${[...MODELS_UNDER_TEST, FAKE_MODEL].join(', ')} (got ${JSON.stringify(model ?? null)})`, 'the models under test are fixed in eval/runner/ontology-sql/models.ts');
  if (arm === 'GBPLUS' && model !== CONFIRMATORY_MODEL && model !== FAKE_MODEL) throw new RunRefusal('ARM_NOT_ALLOWED', `GB+ runs on ${CONFIRMATORY_MODEL} only (preregistration, "Arms")`, `pass --model ${CONFIRMATORY_MODEL}`);
  if (model === FAKE_MODEL && paid) throw new RunRefusal('USAGE', 'the scripted fake model spends nothing, so it never runs with --paid', 'drop --paid and --budget-run-id');
  const evidence = (flag(argv, '--evidence') ?? 'with-evidence') as EvidenceCondition;
  if (evidence !== 'with-evidence' && evidence !== 'no-evidence') throw new RunRefusal('USAGE', '--evidence must be with-evidence or no-evidence', 'pass --evidence no-evidence for the BIRD no-evidence run');
  return {
    ...base, dataset, arms: [arm], model, evidence,
    limit: positiveInt(flag(argv, '--limit'), '--limit', null), seed: positiveInt(flag(argv, '--seed'), '--seed', 1)!,
    leakedOnly: argv.includes('--leaked-only'), concurrency: positiveInt(flag(argv, '--concurrency'), '--concurrency', 4)!,
  };
}

/** Deterministic shuffle (mulberry32 + Fisher-Yates): the same seed always gives the same order. */
export function seededOrder<T>(items: readonly T[], seed: number): T[] {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}

/** The preregistered retry rule: one retry for a transport or harness error; particle-1 only when proven before sending. */
export function shouldRetry(model: string, p: Pick<Prediction, 'outcome' | 'attempt' | 'proven_pre_send' | 'usage'>): boolean {
  if (p.attempt !== 1 || (p.outcome !== 'transport_error' && p.outcome !== 'harness_error')) return false;
  return model.startsWith('particle:') ? p.proven_pre_send === true && p.usage.input_tokens + p.usage.output_tokens === 0 : true;
}

export interface PilotCheck {
  arm: AgentArm;
  pass: boolean;
  units: number;
  submitted: number;
  with_run_sql: number;
  with_gbrain_pages: number;
  no_output_rate: number;
  reasons: string[];
}

/** A gbrain result shows an exported page when it names one of the exported slugs. */
export function gbrainReadPage(trace: UnitTrace, slugs: ReadonlySet<string>): boolean {
  return trace.events.some(e => (GBRAIN_TOOLS as readonly string[]).includes(e.tool) && [...slugs].some(slug => e.result.includes(`"${slug}"`)));
}

/**
 * The preregistered pilot check on an arm's traces: C2 shows run_sql calls and a submit; GB and GB+ also show gbrain
 * returning exported pages; every arm ends with no output on at most 5% of its units.
 */
export function pilotCheck(arm: AgentArm, traces: readonly UnitTrace[], slugs: ReadonlySet<string>): PilotCheck {
  const units = traces.length;
  const submitted = traces.filter(t => t.outcome === 'answered').length;
  const withRunSql = traces.filter(t => t.events.some(e => e.tool === 'run_sql')).length;
  const withPages = traces.filter(t => gbrainReadPage(t, slugs)).length;
  const noOutput = units ? traces.filter(t => t.outcome === 'no_output').length / units : 0;
  const reasons = [
    ...(units === 0 ? ['no units ran'] : []),
    ...(withRunSql === 0 ? ['no trace shows a run_sql call'] : []),
    ...(submitted === 0 ? ['no trace shows a submit'] : []),
    ...(arm !== 'C2' && withPages === 0 ? ['no trace shows gbrain returning an exported page'] : []),
    ...(noOutput > PILOT_MAX_NO_OUTPUT ? [`${(noOutput * 100).toFixed(1)}% of units ended with no output (bound ${PILOT_MAX_NO_OUTPUT * 100}%)`] : []),
  ];
  return { arm, pass: reasons.length === 0, units, submitted, with_run_sql: withRunSql, with_gbrain_pages: withPages, no_output_rate: noOutput, reasons };
}

/** The first page slug a gbrain JSON result names, for the scripted model. */
function firstSlug(text: string): string | null {
  return /"slug":"([^"]+)"/.exec(text)?.[1] ?? null;
}

/**
 * The CI slice's scripted model: C2 runs the gold query and submits it; GB and GB+ first read gbrain (query with the
 * question, get_page and get_links on the first page it names), then do the same. It proves the plumbing only.
 */
export function ciSliceScript(arm: AgentArm, task: OsqlTask): (request: ModelRequest, turn: number) => ScriptStep {
  const lastResult = (request: ModelRequest) => {
    const last = request.messages.at(-1);
    return last?.role === 'tool' ? last.results.map(r => r.content).join('\n') : '';
  };
  const sqlSteps: ScriptStep[] = [{ calls: [{ name: 'run_sql', input: { sql: task.gold_sql } }] }, { calls: [{ name: 'submit', input: { sql: task.gold_sql } }] }];
  if (arm === 'C2') return (_request, turn) => sqlSteps[turn] ?? { text: 'done' };
  let slug: string | null = null;
  return (request, turn) => {
    if (turn === 0) return { calls: [{ name: 'query', input: { query: task.question } }] };
    if (turn === 1) {
      slug = firstSlug(lastResult(request));
      return slug ? { calls: [{ name: 'get_page', input: { slug } }] } : { calls: [{ name: 'search', input: { query: task.question.split(/\W+/).sort((a, b) => b.length - a.length)[0] ?? 'table' } }] };
    }
    if (turn === 2) return { calls: [{ name: 'get_links', input: { slug: slug ?? firstSlug(lastResult(request)) ?? 'tables/unknown' } }] };
    return sqlSteps[turn - 3] ?? { text: 'done' };
  };
}

const unitKey = (arm: string, model: string, taskId: string) => `${arm}\0${model}\0${taskId}`;

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
}

function gitHead(): { commit: string | null; dirty: boolean | null } {
  const run = (args: string[]) => { const r = Bun.spawnSync(['git', ...args], { cwd: REPO_ROOT }); return r.exitCode === 0 ? r.stdout.toString().trim() : null; };
  const commit = run(['rev-parse', 'HEAD']);
  const status = run(['status', '--porcelain', '--', 'eval/runner/ontology-sql']);
  return { commit, dirty: status === null ? null : status.length > 0 };
}

interface Context {
  /** The environment provider clients read: the proxy's slot in a paid run, empty in a hermetic one. */
  clientEnv: Record<string, string | undefined>;
  hermetic: boolean;
  /** The metered spend so far; null in a hermetic run, which spends nothing. */
  cost: (() => NonNullable<Receipt['cost']>) | null;
  paused: () => boolean;
  proxyStats?: () => unknown;
  /** How gbrain searches: keyword-only in a hermetic run, as shipped through the proxy in a paid one. */
  gbrainSearch: GbrainSearch;
  /** The provider requests gbrain sent through the proxy, by provider, path and model; paid runs only. */
  gbrainRequests?: () => Record<string, number>;
}

const usesGbrain = (arms: readonly AgentArm[]) => arms.some(a => a !== 'C2');

/** gbrain's shipped search through the run's metering proxy: its Voyage base URL and the `gbrain` label's token. */
export function gbrainSearchFor(proxy: Pick<MeteringProxy, 'url' | 'baseUrls' | 'envFor'>): GbrainSearch {
  const voyageKey = proxy.envFor('gbrain').VOYAGE_API_KEY;
  if (!voyageKey) throw new RunRefusal('GBRAIN_NOT_METERED', 'the metering proxy serves no Voyage route, so gbrain could not embed or rerank through it', 'set VOYAGE_API_KEY for the paid run; the proxy holds it and gbrain gets only a proxy token');
  return { kind: 'shipped', proxyUrl: proxy.url, voyageBaseUrl: proxy.baseUrls.voyage, voyageKey };
}

/** Counts of the proxy's request-log lines for `label`, keyed "provider path model". */
function requestsByLabel(requestLogPath: string, label: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of readJsonl<RequestLogLine>(requestLogPath)) {
    if (line.label !== label) continue;
    const key = `${line.provider} ${line.path} ${line.response_model ?? line.model ?? 'unknown'}${line.refused ? ' (refused)' : ''}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export interface RunSummary { receiptPath: string; verdict: Receipt['verdict']; counts: Record<string, Record<UnitOutcome, number>>; paused: boolean; gates: GateOutcome[] }

/** Score predictions with score.py (the sibling scorer's contract), in a minimal environment with no keys. */
function score(opts: RunOptions, files: { tasks: string; databases: string; predictions: string; scored: string }): { exit_code: number | null; stderr: string; rows: number } {
  if (!existsSync(opts.scorer)) throw new RunRefusal('SCORER_MISSING', `the scorer ${relative(REPO_ROOT, opts.scorer)} is not in this checkout`, 'merge the ontology-sql scorer (score.py) or pass --scorer <path>');
  rmSync(files.scored, { force: true });
  const r = Bun.spawnSync(['python3', opts.scorer, '--tasks', files.tasks, '--databases', files.databases, '--predictions', files.predictions, '--out', files.scored], { cwd: REPO_ROOT, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdout: 'pipe', stderr: 'pipe' });
  return { exit_code: r.exitCode, stderr: r.stderr.toString().slice(-2_000), rows: readJsonl(files.scored).length };
}

async function execute(opts: RunOptions, ctx: Context): Promise<RunSummary> {
  const started = new Date();
  const out = opts.output;
  mkdirSync(out, { recursive: true });
  let loaded;
  try {
    loaded = await loadDataset(opts.dataset, { workDir: join(out, 'work'), cacheDir: opts.cacheDir ?? undefined, dsn: opts.dsn ?? undefined, evidence: opts.evidence, ...(opts.dbRoot ? { fdabenchDbRoot: opts.dbRoot } : {}) } as Parameters<typeof loadDataset>[1]);
  } catch (error) {
    if (error instanceof DatasetError) throw new RunRefusal('DATASET', error.what, error.fix);
    throw error;
  }
  const dbs = new Map(loaded.databases.map(d => [d.db_id, d]));
  const selected = loaded.tasks.filter(t => !opts.leakedOnly || t.leaked === true);
  for (const t of selected) if (!dbs.has(t.db_id)) throw new RunRefusal('DATASET', `task ${t.id} names database ${t.db_id}, which the dataset did not load`, 'check the dataset cache');
  const tasks = seededOrder(selected, opts.seed).slice(0, opts.limit ?? undefined);
  const units = seededOrder(opts.arms.flatMap(arm => tasks.map(task => ({ arm, task }))), opts.seed);

  const brains = new Map<string, Promise<{ brain: LoadedBrain; tools: GbrainTools; slugs: Set<string>; sha256: string }>>();
  const brainFor = (db: OsqlDatabase) => {
    let pending = brains.get(db.db_id);
    if (!pending) {
      pending = (async () => {
        const exp = exportPages(db, await introspectSchema(db));
        writeExport(exp, join(out, 'pages', db.db_id));
        const brain = await loadIntoGbrain(exp, ctx.gbrainSearch);
        if (brain.skipped.length) throw new Error(`gbrain did not import ${brain.skipped.length} exported pages of ${db.db_id}: ${JSON.stringify(brain.skipped).slice(0, 500)}`);
        return { brain, tools: gbrainTools(brain.engine), slugs: new Set(exp.pages.map(p => p.slug)), sha256: sha256(JSON.stringify(exp)) };
      })();
      brains.set(db.db_id, pending);
    }
    return pending;
  };

  const predictionsPath = join(out, 'predictions.jsonl');
  const done = new Set(readJsonl<Prediction>(predictionsPath).map(p => unitKey(p.arm, p.model, p.task_id)));
  const traces = new Map<AgentArm, UnitTrace[]>(opts.arms.map(a => [a, []]));
  let paused = false;
  let retries = 0;
  const makeClient = (arm: AgentArm, task: OsqlTask): ModelClient => opts.model === FAKE_MODEL ? scriptedClient(FAKE_MODEL, ciSliceScript(arm, task)) : providerClient(opts.model, ctx.clientEnv);
  if (opts.model !== FAKE_MODEL) providerClient(opts.model, ctx.clientEnv);

  const runOne = async ({ arm, task }: { arm: AgentArm; task: OsqlTask }) => {
    if (paused || ctx.paused() || done.has(unitKey(arm, opts.model, task.id))) return;
    const db = dbs.get(task.db_id)!;
    const gb = arm === 'C2' ? null : await brainFor(db);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const { prediction, trace } = await runUnit({ arm, task, db, client: makeClient(arm, task), gbrain: gb?.tools ?? null, evidence: opts.evidence, attempt, traceDir: join(out, 'traces') });
      prediction.trace_path = prediction.trace_path ? relative(out, prediction.trace_path) : undefined;
      appendFileSync(join(out, 'attempts.jsonl'), JSON.stringify(prediction) + '\n');
      traces.get(arm)!.push(trace);
      if (prediction.outcome === 'budget_refused') { paused = true; return; }
      if (shouldRetry(opts.model, prediction)) { retries++; continue; }
      appendFileSync(predictionsPath, JSON.stringify(prediction) + '\n');
      return;
    }
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, Math.max(units.length, 1)) }, async () => {
    while (next < units.length) await runOne(units[next++]!);
  }));
  const loadedBrains = await Promise.all([...brains.values()]);
  await Promise.all(loadedBrains.map(b => b.brain.close()));

  const files = { tasks: join(out, 'tasks.jsonl'), databases: join(out, 'databases.json'), predictions: predictionsPath, scored: join(out, 'scored.jsonl') };
  writeFileSync(files.tasks, tasks.map(t => JSON.stringify(t)).join('\n') + '\n');
  writeFileSync(files.databases, JSON.stringify([...dbs.values()], null, 2) + '\n', { mode: 0o600 });
  chmodSync(files.databases, 0o600);
  const predictions = readJsonl<Prediction>(predictionsPath);
  const scored = paused || predictions.length === 0 ? null : score(opts, files);
  const scoredRows = scored ? readJsonl<{ task_id: string; arm: string; correct: boolean | null }>(files.scored) : [];

  const counts: RunSummary['counts'] = {};
  for (const p of predictions) {
    counts[p.arm] ??= { answered: 0, no_output: 0, model_refusal: 0, transport_error: 0, harness_error: 0, budget_refused: 0 };
    counts[p.arm]![p.outcome]++;
  }
  const slugs = new Set(loadedBrains.flatMap(b => [...b.slugs]));
  const pilots = opts.arms.map(arm => pilotCheck(arm, traces.get(arm)!, slugs));
  const planned = units.length;
  const denominators = (scoredN: number, errors = 0) => ({ planned, attempted: predictions.length, scored: scoredN, errors });
  const gate = (name: string, ok: boolean, threshold: string, observed: number | null, scoredN: number, reason?: string): GateOutcome => ({
    gate: name, outcome: ok ? 'pass' : 'fail', threshold, observed, denominators: denominators(scoredN), ...(ok ? {} : { failed_threshold: threshold, ...(reason ? { reason } : {}) }),
  });
  const gates: GateOutcome[] = pilots.map(p => gate(`pilot-${p.arm.toLowerCase()}`, p.pass, p.arm === 'C2' ? 'traces show run_sql calls and a submit; no output on at most 5% of units' : 'traces show run_sql, a submit and gbrain returning exported pages; no output on at most 5% of units', p.units, p.units, p.reasons.join('; ')));
  if (!paused) gates.push(gate('every-prediction-scored', scored !== null && scored.exit_code === 0 && scored.rows === predictions.length, 'score.py exits 0 and writes one row per prediction', scored?.rows ?? null, scored?.rows ?? 0, scored?.stderr));
  if (ctx.hermetic) gates.push(gate('no-network-request', blockedFetches.count === 0, 'a hermetic run sends no network request', blockedFetches.count, planned, blockedFetches.urls.slice(0, 5).join(', ')));
  if (opts.ciSlice) {
    const answered = predictions.filter(p => p.outcome === 'answered').length;
    const gbUnits = [...traces.entries()].filter(([arm]) => arm !== 'C2').flatMap(([, t]) => t);
    const correct = scoredRows.filter(r => r.correct === true).length;
    gates.push(
      gate('every-unit-answered', answered === planned, `all ${planned} units answered`, answered, answered),
      gate('gbrain-pages-every-gb-unit', gbUnits.length > 0 && gbUnits.every(t => gbrainReadPage(t, slugs)), 'every GB and GB+ unit read an exported page through gbrain', gbUnits.filter(t => gbrainReadPage(t, slugs)).length, gbUnits.length),
      gate('scripted-gold-scores-correct', scoredRows.length === planned && correct === planned, 'the scripted model submits the gold query, so every scored row is correct', correct, scoredRows.length),
    );
  }

  const pageHashes: Record<string, string> = Object.fromEntries(await Promise.all([...brains.entries()].map(async ([dbId, p]) => [dbId, (await p).sha256] as const)));
  const searchByDb = Object.fromEntries(await Promise.all([...brains.entries()].map(async ([dbId, p]) => [dbId, (await p).brain.search] as const)));
  const head = gitHead();
  const finished = new Date();
  const errors = predictions.filter(p => p.outcome === 'transport_error' || p.outcome === 'harness_error').map(p => ({ probe_id: `${p.arm}/${p.task_id}`, origin: p.outcome === 'harness_error' ? 'harness' as const : 'dependency' as const, message: p.error ?? p.outcome }));
  const userHashes = Object.fromEntries(opts.arms.map(arm => [arm, sha256(traces.get(arm)!.map(t => t.prompt.user_sha256).sort().join('\n'))]));
  const receipt: Receipt = {
    ...(ctx.cost ? { cost: ctx.cost(), delivered_tokens: null } : noModelSpend('hermetic: the scripted fake model, provider keys stripped, gbrain keyword-only (no embedder, reranker off); no paid request')),
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: CATEGORY,
    run_status: paused ? 'not_run' : 'completed',
    ...(paused ? {} : { verdict: verdictFromGates(gates) }),
    ...(paused ? { skip_reason: 'paused at a unit boundary by a budget refusal; rerun the same command with the same --output to resume' } : {}),
    n_total: planned,
    n_scored: scoredRows.length,
    completion_rate: planned ? predictions.length / planned : 0,
    errors,
    publishable: opts.model !== FAKE_MODEL && !paused && gates.every(g => g.outcome === 'pass'),
    gbrain_version: gbrainVersion(),
    gbrain_pin: gbrainPin(),
    execution: { source_tree: sourceTreeIdentity(), product: productIdentity() },
    hashes: { ...loaded.hashes, ...Object.fromEntries(Object.entries(pageHashes).map(([dbId, h]) => [`pages/${dbId}`, h])) },
    resolved_config: {
      decide: ctx.hermetic ? DECIDE_OFF : 'off (gbrain holds only its Voyage proxy token; the metering proxy holds the keys)',
      dataset: opts.dataset, arms: opts.arms, model: opts.model, evidence: opts.evidence, seed: opts.seed, limit: opts.limit, leaked_only: opts.leakedOnly, concurrency: opts.concurrency,
      dsn: opts.dsn ? redactUrlPasswords(opts.dsn) : null,
      budgets: { tool_calls: TOOL_CALL_BUDGET, run_sql: RUN_SQL_BUDGET, run_sql_max_rows: RUN_SQL_MAX_ROWS, run_sql_timeout_ms: RUN_SQL_TIMEOUT_MS },
      gbrain: { tools: GBRAIN_TOOLS, query_expand: 'stripped from the schema and forced off (tool-bridge.ts)', search: !usesGbrain(opts.arms) ? 'not used (C2 has no gbrain tools)' : ctx.gbrainSearch.kind === 'keyword-only'
        ? 'keyword-only (hermetic run): no provider, pages imported with importFromFile (noEmbed), reranker off; not gbrain\'s shipped search'
        : 'shipped: pages embedded at import with importFromFile, vector and keyword search with the reranker, through the metering proxy (label gbrain); query expansion off',
        search_by_database: searchByDb, result_max_chars: GBRAIN_RESULT_MAX_CHARS },
      model_settings: opts.model === FAKE_MODEL ? { scripted: 'runs the gold query and submits it (plumbing control)' } : { reasoning: REASONING_SETTING[opts.model as keyof typeof REASONING_SETTING], anthropic_max_tokens: ANTHROPIC_MAX_TOKENS, chat_max_completion_tokens: CHAT_MAX_COMPLETION_TOKENS },
    },
    started_at: started.toISOString(),
    finished_at: finished.toISOString(),
    gates,
    data: {
      runner_commit: head.commit, runner_dirty: head.dirty, upstream_pins: UPSTREAM_PINS,
      models: [{ model: opts.model, role: opts.model === FAKE_MODEL ? 'scripted fake (CI plumbing)' : 'under test' }],
      dataset_hashes: loaded.hashes,
      page_export_sha256: pageHashes,
      prompt_hashes: { system: systemPromptHashes(), user_by_arm: userHashes },
      counts_by_outcome: counts,
      retries,
      paused,
      pilot: pilots,
      scorer: scored ? { script: relative(REPO_ROOT, opts.scorer), exit_code: scored.exit_code, rows: scored.rows } : null,
      elapsed_ms: finished.getTime() - started.getTime(),
      ...(ctx.proxyStats ? { proxy: ctx.proxyStats() } : {}),
      ...(ctx.gbrainRequests ? { gbrain_provider_requests: ctx.gbrainRequests() } : {}),
    },
  };
  const receiptPath = join(out, 'receipt.json');
  writeReceipt(receiptPath, receipt);
  return { receiptPath, verdict: receipt.verdict, counts, paused, gates };
}

/** Fetches a hermetic run refused; the receipt's no-network gate reads it. */
const blockedFetches = { count: 0, urls: [] as string[] };

async function hermetic<T>(fn: () => Promise<T>): Promise<T> {
  const previous = globalThis.fetch;
  blockedFetches.count = 0;
  blockedFetches.urls = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (/^(file|data|blob):/.test(url)) return previous(input, init);
    blockedFetches.count++;
    blockedFetches.urls.push(new URL(url).origin);
    throw new Error(`ontology-sql hermetic run: network request to ${new URL(url).origin} refused`);
  }, { preconnect: () => {} }) as typeof fetch;
  try { return await fn(); } finally { globalThis.fetch = previous; }
}

/** Run with the options' mode: hermetic and scripted without --paid, metered through the proxy with it. */
export async function runOntologySql(opts: RunOptions): Promise<RunSummary> {
  if (!opts.paid) {
    if (opts.model !== FAKE_MODEL) requirePaidArm(opts.argv, { arm: `ontology-sql ${opts.arms.join('+')} on ${opts.model}`, estimateUsd: null });
    return withHermeticEnv('ontology-sql', () => hermetic(() => execute(opts, { clientEnv: {}, hermetic: true, cost: null, paused: () => false, gbrainSearch: { kind: 'keyword-only' } })));
  }
  const { budgetRunId } = requirePaidArm(opts.argv, { arm: `ontology-sql ${opts.arms.join('+')} on ${opts.model}`, estimateUsd: null });
  const keyNames = [...new Set(Object.values(METERED_PROVIDERS).flatMap(p => p.keyEnv))];
  const realKeys = Object.fromEntries(keyNames.map(k => [k, process.env[k]]));
  if (usesGbrain(opts.arms) && !realKeys.VOYAGE_API_KEY) throw new RunRefusal('GBRAIN_NOT_METERED', `${opts.arms.join('+')} runs gbrain's shipped search, which embeds and reranks with Voyage, and VOYAGE_API_KEY is not set`, 'set VOYAGE_API_KEY for the paid run; the metering proxy holds it and gbrain gets only a proxy token');
  const { run, guard } = startPaidRun(CATEGORY, { ...budgetOptionsFrom(opts.argv), runId: budgetRunId, estimateUsd: null });
  const env = enterHermeticEnv('ontology-sql-paid');
  try {
    const requestLogPath = join(opts.output, 'proxy/requests.jsonl');
    const proxy = await startMeteringProxy({
      run, cellId: `ontology-sql:${opts.dataset}:${opts.arms.join('+')}:${opts.model}`, labels: ['agent', 'gbrain'], realKeys,
      requestLogPath, bodiesDir: join(opts.output, 'proxy/bodies'),
    });
    try {
      const gbrainSearch: GbrainSearch = usesGbrain(opts.arms) ? gbrainSearchFor(proxy) : { kind: 'keyword-only' };
      return await execute(opts, {
        clientEnv: proxy.envFor('agent'), hermetic: false, cost: () => receiptCost(run.summary()), paused: () => proxy.exhausted || guard.exhausted, proxyStats: () => proxy.stats(),
        gbrainSearch, gbrainRequests: () => requestsByLabel(requestLogPath, 'gbrain'),
      });
    } finally {
      await proxy.close();
    }
  } finally {
    env.restore();
    guard.uninstall();
    run.close();
  }
}

if (import.meta.main) {
  try {
    const summary = await runOntologySql(parseArgs(process.argv.slice(2)));
    console.log(`verdict: ${summary.paused ? 'paused (budget refusal; rerun to resume)' : summary.verdict}`);
    for (const g of summary.gates) console.log(`  ${g.outcome.padEnd(4)} ${g.gate}: ${g.observed ?? '-'}${g.reason ? ` (${g.reason})` : ''}`);
    for (const [arm, c] of Object.entries(summary.counts)) console.log(`  ${arm}: ${Object.entries(c).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ')}`);
    console.log(`receipt: ${relative(process.cwd(), summary.receiptPath)}`);
    process.exit(summary.paused || summary.verdict === 'pass' ? 0 : 1);
  } catch (error) {
    if (error instanceof RunRefusal) { console.error(`[ontology-sql] STOP ${error.code}: ${error.what}\n  fix: ${error.fix}`); process.exit(2); }
    if (error instanceof GbrainNotMetered) { console.error(`[ontology-sql] STOP GBRAIN_NOT_METERED: ${error.what}`); process.exit(2); }
    if (error instanceof PaidArmRefusal) { console.error(`[ontology-sql] STOP PAID_ARM: ${error.message}`); process.exit(2); }
    throw error;
  }
}
