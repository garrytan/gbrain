#!/usr/bin/env bun
/**
 * Nightly engine pre-gate: a small correctness check that each storage engine (PGLite, Postgres, Rust) still works
 * from a fresh `gbrain init`, so the counted engine-bench wave in gbrain-evals is never the first place a Rust engine
 * break shows up. It sets no pass/fail threshold on quality. Expected-pass failures and unlisted refusals fail the run;
 * exact listed refusals remain visible and must disappear from the list when the case passes.
 *
 * Per engine, from a fresh GBRAIN_HOME:
 *   1. `gbrain init` (`--pglite`, `--url <fresh database>` or `--rust`) with the init defaults and the local Ollama
 *      embedder (`--embedding-model ollama:all-minilm`). No config file is edited. When init refuses (master has no
 *      `--rust` yet), the engine's report holds the refusal and its other steps do not run. The steps below work
 *      whether or not init set up managed storage.
 *   2. Import smoke: `gbrain import` of test/fixtures/rust-cli-parity-brain, then `get`, `search` and `list`.
 *   3. The 32 MEMORY_VERBS conformance checks of src/core/verbs/conformance.ts (8 tools/list checks and the 24 cases of
 *      conformance-fixtures.ts), run unchanged through runConformance, once
 *      over the CLI (`gbrain call <op> '<json>'`) and once over MCP (stdio `gbrain serve`). Each case is pass,
 *      refuse (the call returned an error: its text is kept), differ (it answered, but not what the case expects),
 *      expected-difference (the one fence case written for remote callers, run over the trusted CLI) or skip.
 *   4. LongMemEval-S retrieval: a seeded stratified sample (default 8 per question type, 48 questions). Each question
 *      starts from the engine's freshly initialized brain (restored in place from a snapshot), imports its haystack
 *      sessions with `gbrain import`, and runs keyword, vector and hybrid search at top 5. P@5, R@5, MRR and nDCG@5 at session level, abstention
 *      questions excluded, compared with scripts/engine-pregate-baseline.json. Report only.
 *
 * Reused from gbrain-evals (pass its checkout with --evals): eval/runner/metrics.ts (the cat13 and LongMemEval metric
 * primitives) and eval/runner/longmemeval-cache.ts (the content-addressed embedding cache). The sampling, session
 * rendering and per-question loop follow eval/runner/longmemeval.ts and eval/runner/engine-bench/lme-recall.ts.
 *
 * Session pages get neutral names (a hash of the question and session id, see pageName), and the gold session ids
 * stay in this process, so search cannot find a gold page by its name.
 *
 * Cost: $0. Embeddings come from a local Ollama all-minilm (384 dimensions). A loopback proxy in this process answers
 * from a SQLite cache shared by every engine and kept between nights, and sends only misses to Ollama. The run
 * refuses an OLLAMA_BASE_URL that is not on this machine. No paid provider key is read or passed to any child.
 *
 *   bun scripts/engine-pregate.ts --evals <gbrain-evals checkout> [--pg-url <admin url>] [--dataset <path>]
 *     [--out <dir>] [--cache <path>] [--per-type 8] [--engines pglite,postgres,rust] [--write-baseline]
 */
import expectedRefusals from './engine-pregate-expected-refusals.json';
import { FENCE_CASE, FENCE_SEEN_PRIVATE, TRUSTED_CLI, assessEngines, isListedRefusal, retrievalProblem } from './lib/engine-pregate-outcomes.ts';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SQL } from 'bun';
import { Database } from 'bun:sqlite';
import type { BrainEngine } from '../src/core/engine.ts';
import type { EngineConfig } from '../src/core/types.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { hybridSearch } from '../src/core/search/hybrid.ts';
import { embedQuery } from '../src/core/embedding.ts';
import { configureGateway } from '../src/core/ai/gateway.ts';
import { buildGatewayConfig } from '../src/core/ai/build-gateway-config.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { runConformance, type ConformanceClient } from '../src/core/verbs/conformance.ts';
import { CONFORMANCE_CASES } from '../src/core/verbs/conformance-fixtures.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { affectsRecall, type HybridSearchMeta, type VectorPoolMeta } from '../src/core/types.ts';

const REPO = resolve(import.meta.dir, '..');
const CLI = join(REPO, 'src/cli.ts');
const FIXTURE = join(REPO, 'test/fixtures/rust-cli-parity-brain');
const BASELINE = join(REPO, 'scripts/engine-pregate-baseline.json');
const EMBED_MODEL = 'ollama:all-minilm';
const EMBED_DIMS = 384;
/** Seconds the embedding proxy keeps a connection open while it waits for Ollama. */
export const PROXY_IDLE_S = 120;
/** Environment names that could point the in-process embedding at another model or a paid provider. */
export const PAID_ENV = /^GBRAIN_(EMBEDDING|CHAT|EXPANSION)_|_API_KEY$|_API_TOKEN$|_ACCESS_KEY|^AWS_|^AZURE_|^GOOGLE_APPLICATION_CREDENTIALS$/;
const TOP_K = 5;
const ARMS = ['keyword', 'vector', 'hybrid'] as const;
const ENGINES = ['pglite', 'postgres', 'rust'] as const;
export const CALL_TIMEOUT_MS = 180_000;
const QUESTION_TIMEOUT_MS = 600_000;
/** How long a timed-out question may keep running, after it is cancelled, before the engine's run stops. */
const DRAIN_TIMEOUT_MS = 120_000;
/** The most one engine's LongMemEval questions may take in all; a normal run takes about 3 min per engine. */
export const LME_BUDGET_MS = 15 * 60_000;
/** After this long, an engine that has not started is not run, so the report and the Rust check are written inside the 90-minute step. */
export const RUN_BUDGET_MS = 60 * 60_000;
/**
 * The run deadline, counted from the start of the run. Every gbrain call (init, the import smoke, both verb suites,
 * the retrieval imports) and every question ends by it, so a run of slow calls that each stay under CALL_TIMEOUT_MS
 * can not use up the 90-minute step before the report and the Rust check are written.
 */
export const RUN_DEADLINE_MS = RUN_BUDGET_MS + LME_BUDGET_MS;
/** One engine's question budget when the run is `elapsedMs` old: never past RUN_DEADLINE_MS. */
export function lmeBudgetMs(elapsedMs: number): number {
  return Math.max(0, Math.min(LME_BUDGET_MS, RUN_DEADLINE_MS - elapsedMs));
}
/** How long one cleanup step (a snapshot dispose, a database drop, closing the admin connection) may take. */
export const CLEANUP_TIMEOUT_MS = 30_000;
/** How long one CREATE or DROP DATABASE on the admin connection may take before it is cancelled and the engine fails. */
export const ADMIN_DDL_TIMEOUT_MS = 120_000;
/** The error a question throws when its search connection did not close; the engine's run stops on it. */
export const STORE_CLOSE_FAILED = 'store_close_failed';
/** The error a database setup statement throws past ADMIN_DDL_TIMEOUT_MS; the engine's run stops on it, since every restore would wait the same. */
export const ADMIN_DDL_TIMEOUT = 'admin_ddl_timeout';
/** The error a gbrain call throws when it runs past CALL_TIMEOUT_MS and is killed; that engine's checks stop on it. */
export const CLI_TIMEOUT = 'cli_timeout';
/** How LongMemEval session pages are named. Part of the baseline key: a baseline taken with other names is not compared. */
export const PAGE_NAMES = 'hashed-v1';
/** SHA-256 of longmemeval_s_cleaned.json, the file every published LongMemEval-S run in gbrain-evals used. */
const LME_S_SHA256 = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';

type Arm = (typeof ARMS)[number];
type EngineKind = (typeof ENGINES)[number];
type Metrics = { p_at_5: number; r_at_5: number; mrr: number; ndcg_at_5: number };
type Run = { stdout: string; stderr: string; code: number; ms: number };
type Step = { status: 'pass' | 'refuse' | 'fail'; detail: string };
type CaseRow = { case: string; verb: string; status: 'pass' | 'refuse' | 'differ' | 'expected-difference' | 'skip'; detail: string };
/** Whether init set up managed storage (a content root). Information only: engines differ here, pending a product decision. */
export type ManagedStorage = { present: boolean; detail: string };

/** The gbrain-evals modules this script reuses (both have no imports outside Bun and Node). */
interface EvalsModules {
  metrics: {
    uniqueInOrder(ids: readonly string[]): string[];
    precisionAtK(ids: readonly string[], rel: ReadonlySet<string>, k: number): number;
    recallAtK(ids: readonly string[], rel: ReadonlySet<string>, k: number): number;
    reciprocalRank(ids: readonly string[], rel: ReadonlySet<string>): number;
    ndcgAtK(ids: readonly string[], grades: ReadonlyMap<string, number>, k: number): number;
  };
  cache: { EmbeddingCache: new (path: string, model: string) => EmbedCacheLike };
}

/** The part of gbrain-evals' EmbeddingCache this script uses. */
export interface EmbedCacheLike {
  get(text: string, inputType: 'query' | 'document'): number[] | null;
  put(text: string, vector: number[], inputType: 'query' | 'document'): void;
  stats: { hits: number; misses: number; inserts: number };
}

// ─── Arguments ─────────────────────────────────────────────────────

/** An option's value, or null when the option is absent. An option with no value is refused, never read as absent. */
function flag(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value`);
  return value;
}

export interface Options {
  evals: string;
  pgUrl: string | null;
  dataset: string;
  out: string;
  cache: string;
  perType: number;
  seed: number;
  engines: EngineKind[];
  ollamaUrl: string;
  addon: string | null;
  writeBaseline: boolean;
}

export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env): Options {
  const evals = flag(argv, '--evals');
  if (!evals) throw new Error('--evals <gbrain-evals checkout> is required (metrics.ts and longmemeval-cache.ts come from it)');
  const engines = (flag(argv, '--engines') ?? ENGINES.join(',')).split(',').map(s => s.trim()).filter(Boolean);
  if (engines.length === 0) throw new Error(`--engines names no engine; use ${ENGINES.join(',')}`);
  for (const e of engines) if (!(ENGINES as readonly string[]).includes(e)) throw new Error(`unknown engine ${e}; use ${ENGINES.join(',')}`);
  const target = detectAddonTarget();
  const built = target ? join(REPO, 'rust/target/addon', `gbrain_engine.${target}.node`) : null;
  const addon = env.GBRAIN_RUST_ENGINE_ADDON?.trim() || built;
  return {
    evals: resolve(evals),
    pgUrl: flag(argv, '--pg-url') ?? env.ENGINE_PREGATE_PG_URL ?? null,
    dataset: resolve(flag(argv, '--dataset') ?? join(homedir(), 'datasets/longmemeval/longmemeval_s_cleaned.json')),
    out: resolve(flag(argv, '--out') ?? join(REPO, '.context/engine-pregate')),
    cache: resolve(flag(argv, '--cache') ?? join(homedir(), '.cache/gbrain-engine-pregate/embed-all-minilm-384.sqlite')),
    perType: Number(flag(argv, '--per-type') ?? 8),
    seed: Number(flag(argv, '--seed') ?? 42),
    engines: engines as EngineKind[],
    ollamaUrl: localEndpoint(env.OLLAMA_BASE_URL?.trim() || 'http://localhost:11434/v1'),
    addon: addon && existsSync(addon) ? addon : null,
    writeBaseline: argv.includes('--write-baseline'),
  };
}

/**
 * The Ollama endpoint, only when it is on this machine. Every cache miss sends benchmark text there, and the report
 * says the run cost $0: an endpoint on another host could be a paid or shared service, so the run refuses it.
 */
export function localEndpoint(url: string): string {
  let host: string;
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch { throw new Error(`OLLAMA_BASE_URL is not a URL: ${endpointLabel(url)}`); }
  if (host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)) return url;
  throw new Error(`OLLAMA_BASE_URL points at ${endpointLabel(url)}, not this machine. The pre-gate sends benchmark text to it and reports $0, so it runs only against a local Ollama (localhost, 127.0.0.0/8 or ::1).`);
}

// ─── Child processes ───────────────────────────────────────────────

/** A child environment built from nothing: no provider key, no DATABASE_URL, no inherited GBRAIN_* setting. */
function childEnv(home: string, o: Options, rust: boolean, pgPassword?: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    GBRAIN_HOME: home,
    TZ: 'UTC',
    NO_COLOR: '1',
    OLLAMA_BASE_URL: o.ollamaUrl,
    GBRAIN_SELF_UPGRADE_MODE: 'off',
    GBRAIN_NO_ONBOARD_NUDGE: '1',
    GBRAIN_SWEEP: '0',
    ...(rust && o.addon ? { GBRAIN_RUST_ENGINE_ADDON: o.addon } : {}),
    // postgres.js takes a password the URL leaves out from PGPASSWORD, so it never appears in a child's argv or config.
    ...(pgPassword ? { PGPASSWORD: pgPassword } : {}),
  };
}

/**
 * Runs one child process. A cancel (signal) kills it and resolves with its output, as a refusal. A child still running
 * after timeoutMs is killed and this rejects with `cli_timeout: ...`, so the caller can never read a killed call as an
 * answer: main records it as the error that stopped that engine, and the other engines and the report still run.
 */
export function spawnBounded(argv: string[], label: string, o: { env: Record<string, string>; cwd: string; signal?: AbortSignal; timeoutMs: number; group?: boolean; graceMs?: number }): Promise<Run> {
  const t0 = performance.now();
  o.signal?.throwIfAborted();
  return new Promise((res, rej) => {
    // group: the child leads its own process group and a kill reaches every process in it, so a forked worker (rsync
    // forks two) can neither hold the output pipes open past the limit nor keep running after it.
    const p = spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'], detached: o.group === true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    p.stdout.on('data', d => { stdout += d; });
    p.stderr.on('data', d => { stderr += d; });
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const settle = (code: number | null, err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      o.signal?.removeEventListener('abort', kill);
      if (err) rej(err);
      else if (timedOut) rej(new Error(`${CLI_TIMEOUT}: ${label} ran over ${o.timeoutMs / 1000} s and was killed`));
      else res({ stdout, stderr, code: code ?? -1, ms: performance.now() - t0 });
    };
    const kill = () => {
      // A killed process can still hold the output pipes (a worker stuck in uninterruptible I/O, or one that left the
      // group), and then 'close' never comes: a hard deadline after the kill settles the call anyway.
      grace ??= setTimeout(() => { p.stdout.destroy(); p.stderr.destroy(); p.unref(); settle(null); }, o.graceMs ?? KILL_GRACE_MS);
      if (o.group && p.pid) try { process.kill(-p.pid, 'SIGKILL'); return; } catch { /* the group is gone: kill the child alone */ }
      p.kill('SIGKILL');
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, o.timeoutMs);
    o.signal?.addEventListener('abort', kill, { once: true });
    // A child that cannot start (a missing binary, EAGAIN) emits 'error', not 'close': reject so the caller sees it.
    p.on('error', err => settle(null, new Error(`${label} could not start: ${err.message}`)));
    p.on('close', code => settle(code));
  });
}

/** How long a killed child may take to close its output pipes before its call settles without waiting for them. */
export const KILL_GRACE_MS = 5_000;

/**
 * How long one gbrain call may take: CALL_TIMEOUT_MS, cut to what is left before the run deadline (a
 * performance.now() time). Past the deadline it throws `cli_timeout`, which stops that engine like a killed call does.
 */
export function callBudgetMs(deadline: number, label: string, now = performance.now()): number {
  const left = Math.floor(deadline - now);
  if (left <= 0) throw new Error(`${CLI_TIMEOUT}: the run deadline passed before ${label}`);
  return Math.min(CALL_TIMEOUT_MS, left);
}

function runCli(env: Record<string, string>, cwd: string, args: string[], deadline: number, signal?: AbortSignal): Promise<Run> {
  const label = `gbrain ${args[0] === 'call' ? `call ${args[1]}` : args[0]}`;
  return spawnBounded([process.execPath, CLI, ...args], label, { env, cwd, signal, timeoutMs: callBudgetMs(deadline, label) });
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** The error a gbrain call printed: code and message from its JSON error body, else the last stderr lines. */
export function errorText(r: { stdout: string; stderr: string; code?: number }): string {
  const body = parseJson(r.stdout.trim()) as { code?: string; error?: string; message?: string } | undefined;
  if (body && (body.code || body.error)) return `${body.code ?? body.error}: ${body.message ?? ''}`.trim();
  const lines = r.stderr.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('[gbrain') && !l.startsWith('['));
  return (lines.slice(-3).join(' | ') || r.stdout.trim().slice(0, 300) || `exit ${r.code}`).slice(0, 500);
}

function isRefusal(r: Run): boolean {
  const body = parseJson(r.stdout.trim()) as { error?: string } | undefined;
  return r.code !== 0 || !!body?.error;
}

// ─── Fresh brains ──────────────────────────────────────────────────

export interface Brain {
  kind: EngineKind;
  home: string;
  env: Record<string, string>;
  config: GBrainConfig & Record<string, unknown>;
  /** The init command that made the brain. */
  init_path: string;
  init: Step;
  managed_storage?: ManagedStorage;
  /** No embedding model: import runs with --no-embed (as gbrain asks) and only the keyword arm runs. */
  keyless?: boolean;
  pgDatabase?: string;
  /** The run deadline (a performance.now() time) every gbrain call on this brain ends by. */
  deadline: number;
}

/**
 * The URL of one scratch database on the admin URL's server, without its password (returned apart, for PGPASSWORD).
 * The URL's database query parameters go too: postgres.js reads `database` or `dbname` over the path, and either
 * would point init at the admin database instead of the fresh one.
 */
export function databaseUrlFor(serverUrl: string, database: string): { url: string; password: string } {
  const u = new URL(serverUrl);
  const password = decodeURIComponent(u.password) || u.searchParams.get('password') || '';
  u.password = '';
  for (const k of ['database', 'dbname', 'db', 'password']) u.searchParams.delete(k);
  u.pathname = '/' + database;
  return { url: u.toString(), password };
}

/**
 * How a fresh Rust brain is made today. gbrain has no `init --rust`: a config.json with `"engine": "rust"` and an
 * absolute `database_path` selects the engine (a hand edit, docs/reference/engines-internals.md "The Rust engine shell"),
 * and `gbrain init` then keeps that brain and reports `engine: "rust"`. The store is created on the first open.
 */
export function rustInitPlan(home: string): { config: Record<string, unknown>; args: string[]; init_path: string } {
  return {
    config: { engine: 'rust', database_path: join(home, '.gbrain', 'brain.rust'), embedding_model: EMBED_MODEL, embedding_dimensions: EMBED_DIMS },
    args: ['init', '--non-interactive', '--json'],
    init_path: 'config.json with engine "rust", then gbrain init',
  };
}

/** The init refusal when `gbrain init` did not keep the hand-written Rust config (another engine, a rewritten config). */
export function rustInitProblem(stdout: string, config: Record<string, unknown> | null, want: Record<string, unknown>): string | null {
  const body = parseJson(stdout.trim()) as { engine?: string } | undefined;
  if (body?.engine !== 'rust') return `gbrain init reported engine ${JSON.stringify(body?.engine ?? null)}, not "rust"`;
  if (config?.engine !== 'rust' || config.database_path !== want.database_path) return 'gbrain init rewrote the Rust config';
  return null;
}

async function initBrain(kind: EngineKind, o: Options, work: string, admin: SQL | null, tag: string, deadline: number): Promise<Brain> {
  const home = join(work, kind, 'home');
  mkdirSync(home, { recursive: true });
  const pg = kind === 'postgres' && o.pgUrl ? databaseUrlFor(o.pgUrl, `pregate_${tag}_pg`) : null;
  const env = childEnv(home, o, kind === 'rust', pg?.password);
  const common = ['--non-interactive', '--embedding-model', EMBED_MODEL, '--json'];
  const brain: Brain = { kind, home, env, config: {} as Brain['config'], init_path: 'gbrain init --pglite', init: { status: 'pass', detail: '' }, deadline };
  let r: Run;
  if (kind === 'postgres') {
    if (!admin || !pg) throw new Error('postgres needs --pg-url');
    brain.pgDatabase = `pregate_${tag}_pg`;
    await adminDdl(admin, `CREATE DATABASE "${brain.pgDatabase}"`, Math.min(ADMIN_DDL_TIMEOUT_MS, callBudgetMs(deadline, 'CREATE DATABASE')));
    brain.init_path = 'gbrain init --url <fresh database>';
    r = await runCli(env, work, ['init', '--url', pg.url, ...common], deadline);
  } else if (kind === 'rust') {
    const plan = rustInitPlan(home);
    brain.init_path = plan.init_path;
    mkdirSync(join(home, '.gbrain'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(plan.config, null, 2) + '\n', { mode: 0o600 });
    r = await runCli(env, work, plan.args, deadline);
    if (r.code === 0) {
      const kept = existsSync(join(home, '.gbrain', 'config.json')) ? JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) : null;
      const problem = rustInitProblem(r.stdout, kept, plan.config);
      if (problem) { brain.init = { status: 'fail', detail: problem }; return brain; }
    }
  } else {
    r = await runCli(env, work, ['init', '--pglite', ...common], deadline);
  }
  if (r.code !== 0) {
    brain.init = { status: isRefusal(r) ? 'refuse' : 'fail', detail: errorText(r) };
    return brain;
  }
  const content = (parseJson(r.stdout.trim()) as { content?: { root?: string | null; repository_kind?: string } } | undefined)?.content;
  const root = typeof content?.root === 'string' ? content.root : null;
  brain.managed_storage = root && existsSync(root)
    ? { present: true, detail: `${content?.repository_kind ?? 'content root'} at <home>${root.slice(home.length)}` }
    : { present: false, detail: content?.repository_kind ?? 'init reported no content root' };
  const configPath = join(home, '.gbrain', 'config.json');
  brain.config = JSON.parse(readFileSync(configPath, 'utf8'));
  brain.keyless = brain.config.embedding_disabled === true;
  return brain;
}

// ─── Import smoke ──────────────────────────────────────────────────

export interface ImportSmoke { import: Step; get: Step; search: Step; list: Step; pages_listed: number | null; ms: number }

async function importSmoke(b: Brain, work: string): Promise<ImportSmoke> {
  const t0 = performance.now();
  const dir = join(work, b.kind, 'fixture');
  cpSync(FIXTURE, dir, { recursive: true });
  const step = (r: Run, ok: (body: unknown) => string | null): Step => {
    if (isRefusal(r)) return { status: 'refuse', detail: errorText(r) };
    const problem = ok(parseJson(r.stdout.trim()) ?? r.stdout);
    return problem ? { status: 'fail', detail: problem } : { status: 'pass', detail: '' };
  };
  const imp = await runCli(b.env, work, ['import', dir, ...(b.keyless ? ['--no-embed'] : []), '--json'], b.deadline);
  const get = await runCli(b.env, work, ['get', 'people/alice-example'], b.deadline);
  const search = await runCli(b.env, work, ['search', 'Acme', '--json'], b.deadline);
  const list = await runCli(b.env, work, ['list', '--json', '--limit', '100'], b.deadline);
  const listed = parseJson(list.stdout.trim());
  const pages = Array.isArray(listed) ? listed.length : null;
  return {
    import: step(imp, () => null),
    get: step(get, body => (typeof body === 'string' && body.includes('alice') ? null : 'get printed no page text')),
    search: step(search, body => (Array.isArray(body) && body.length > 0 ? null : 'search for "Acme" returned no rows')),
    list: step(list, () => (pages === 20 ? null : `expected 20 pages, listed ${pages}`)),
    pages_listed: pages,
    ms: performance.now() - t0,
  };
}

// ─── MEMORY_VERBS conformance over CLI and MCP ─────────────────────

type CallRecord = { name: string; isError: boolean; text: string };

/** Each `gbrain call` is one CLI process; isError is a non-zero exit or a JSON error body. */
function cliClient(b: Brain, work: string): ConformanceClient & { close(): Promise<void> } {
  let tools: Array<{ name: string; description?: string }> | null = null;
  return {
    async listTools() {
      if (!tools) {
        const r = await runCli(b.env, work, ['--tools-json'], b.deadline);
        const parsed = parseJson(r.stdout.trim());
        tools = Array.isArray(parsed) ? (parsed as Array<{ name: string; description?: string }>) : [];
      }
      return tools.map(t => ({ name: t.name, description: t.description }));
    },
    async callTool(name, args) {
      const r = await runCli(b.env, work, ['call', name, JSON.stringify(args)], b.deadline);
      return { isError: isRefusal(r), text: r.stdout.trim() || JSON.stringify({ error: 'no_output', message: errorText(r) }) };
    },
    async close() {},
  };
}

/** One stdio `gbrain serve` per brain, as `gbrain protocol conformance` spawns it. */
async function mcpClient(b: Brain, work: string): Promise<ConformanceClient & { close(): Promise<void> }> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'gbrain-engine-pregate', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'serve'], env: b.env, cwd: work, stderr: 'ignore' });
  // Each request gets the same bound a CLI call has, cut to the run deadline; the SDK's request timeout becomes cli_timeout.
  const bounded = async <T>(label: string, call: (timeout: number) => Promise<T>): Promise<T> => {
    const timeout = callBudgetMs(b.deadline, label);
    try { return await call(timeout); } catch (e) {
      if (/request timed out/i.test(e instanceof Error ? e.message : String(e))) throw new Error(`${CLI_TIMEOUT}: ${label} ran over ${timeout / 1000} s`);
      throw e;
    }
  };
  try {
    await bounded('MCP connect', timeout => client.connect(transport, { timeout }));
  } catch (e) {
    await client.close().catch(() => {});
    throw e;
  }
  return {
    async listTools() {
      const { tools } = await bounded('MCP tools/list', timeout => client.listTools(undefined, { timeout }));
      return tools.map(t => ({ name: t.name, description: t.description }));
    },
    async callTool(name, args) {
      const res = (await bounded(`MCP ${name}`, timeout => client.callTool({ name, arguments: args }, undefined, { timeout }))) as { isError?: boolean; content?: Array<{ text?: string }> };
      const first = res.content?.[0];
      return { isError: !!res.isError, text: typeof first?.text === 'string' ? first.text : '' };
    },
    async close() { await client.close().catch(() => {}); },
  };
}

/**
 * Run the 32 checks and classify each: runConformance gives pass/fail/skip; a failed case whose call returned an
 * error is a refusal (its error text kept), and a failed case that answered is a difference (the check's detail kept).
 */
// FENCE_CASE and FENCE_SEEN_PRIVATE (the one CLI fence answer that is expected; any other detail stays a difference)
// live in scripts/lib/engine-pregate-outcomes.ts, so the validator accepts only what this classifier writes.

export function classifyCases(results: Array<{ name: string; verb: string; status: string; detail: string }>, calls: CallRecord[], surface: 'cli' | 'mcp'): CaseRow[] {
  const caseNames = new Set(CONFORMANCE_CASES.map(c => c.name));
  let next = 0;
  // Every check the suite reports, in its order: the tools/list checks (no call of their own), then the fixture cases.
  return results.map(r => {
    const row = { case: r.name, verb: r.verb };
    if (r.status === 'skip') return { ...row, status: 'skip', detail: r.detail } as CaseRow;
    const call = caseNames.has(r.name) ? calls[next++] : undefined;
    if (r.status === 'pass') return { ...row, status: 'pass', detail: '' } as CaseRow;
    if (call?.isError) return { ...row, status: 'refuse', detail: errorText({ stdout: call.text, stderr: '' }) } as CaseRow;
    // The CLI is a trusted local caller (OperationContext.remote=false): the fence case is written for remote callers, so
    // the CLI seeing the private fact is the expected answer there. Over MCP the same case is a real check.
    if (surface === 'cli' && FENCE_CASE.test(r.name) && FENCE_SEEN_PRIVATE.test(r.detail)) return { ...row, status: 'expected-difference', detail: `${TRUSTED_CLI}${r.detail}` } as CaseRow;
    return { ...row, status: 'differ', detail: r.detail } as CaseRow;
  });
}

/** `seed_error`: why the conformance entity seed (its first call, put_page) failed, when it did. */
export interface SurfaceResult { cases: CaseRow[]; seeded: boolean; seed_error?: string; error?: string; ms: number }

/**
 * Whether the conformance run's entity seed (its first call, put_page) went through, and if not, why. The checks that
 * need the entity skip the same way whatever made the seed fail, so the report keeps the seed's own error for the
 * issue router to tell the known refusal from a new one.
 */
export function seedOutcome(calls: CallRecord[]): { seeded: boolean; seed_error?: string } {
  const seed = calls[0]?.name === 'put_page' ? calls[0] : null;
  if (!seed) return { seeded: false, seed_error: 'no put_page seed call was recorded' };
  return seed.isError ? { seeded: false, seed_error: seed.text.slice(0, 500) } : { seeded: true };
}

/**
 * Wraps a conformance client so a call past its timeout stops the whole surface. runConformance catches each call's
 * error and goes on, which would let ~30 more calls wait their full timeout and then report the rest as refusals.
 * After the first `cli_timeout` every later call throws it at once, and `timedOut()` returns it for the caller to rethrow.
 */
export function stopOnTimeout(inner: ConformanceClient): ConformanceClient & { timedOut(): Error | null } {
  let stop: Error | null = null;
  const guard = async <T>(call: () => Promise<T>): Promise<T> => {
    if (stop) throw stop;
    try { return await call(); } catch (e) {
      if (e instanceof Error && e.message.startsWith(CLI_TIMEOUT)) stop ??= e;
      throw e;
    }
  };
  return {
    listTools: () => guard(() => inner.listTools()),
    callTool: (name, args) => guard(() => inner.callTool(name, args)),
    timedOut: () => stop,
  };
}

async function conformance(b: Brain, work: string, surface: 'cli' | 'mcp'): Promise<SurfaceResult> {
  const t0 = performance.now();
  let inner: (ConformanceClient & { close(): Promise<void> }) | null = null;
  let guarded: ReturnType<typeof stopOnTimeout> | null = null;
  try {
    inner = surface === 'cli' ? cliClient(b, work) : await mcpClient(b, work);
    guarded = stopOnTimeout(inner);
    const calls: CallRecord[] = [];
    const recorded: ConformanceClient = {
      listTools: () => guarded!.listTools(),
      async callTool(name, args) {
        try {
          const res = await guarded!.callTool(name, args);
          calls.push({ name, isError: !!res.isError, text: res.text });
          return res;
        } catch (e) {
          calls.push({ name, isError: true, text: JSON.stringify({ error: 'transport', message: e instanceof Error ? e.message : String(e) }) });
          throw e;
        }
      },
    };
    // synthesize: true runs the two synthesize cases; keyless, they pass only through the `unavailable` refusal.
    const report = await runConformance(recorded, { marker: `pregate-${surface}`, synthesize: true });
    const timedOut = guarded.timedOut();
    if (timedOut) throw timedOut;
    const seed = calls[0]?.name === 'put_page';
    return {
      cases: classifyCases(report.results, seed ? calls.slice(1) : calls, surface),
      ...seedOutcome(calls),
      ms: performance.now() - t0,
    };
  } catch (e) {
    // A call past its timeout stops this engine's checks (main records it); any other error is this surface's alone.
    if (e instanceof Error && e.message.startsWith(CLI_TIMEOUT)) throw e;
    return { cases: [], seeded: false, error: e instanceof Error ? e.message : String(e), ms: performance.now() - t0 };
  } finally {
    await inner?.close();
  }
}

// ─── LongMemEval-S retrieval ───────────────────────────────────────

interface Turn { role: string; content: string }
interface Question {
  question_id: string;
  question_type: string;
  question: string;
  answer_session_ids: string[];
  haystack_session_ids?: string[];
  haystack_dates?: string[];
  haystack_sessions: Turn[][];
}

/** mulberry32 and fnv1a as in gbrain-evals eval/runner/longmemeval.ts, so the same seed draws the same sample. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** gbrain-evals stratifiedSample: N per question_type by a seeded Fisher-Yates shuffle per type, in dataset order. */
export function stratifiedSample<Q extends { question_type: string }>(questions: Q[], perType: number, seed: number): Q[] {
  const buckets: Record<string, Array<{ q: Q; idx: number }>> = {};
  questions.forEach((q, idx) => { (buckets[q.question_type] ??= []).push({ q, idx }); });
  const picked: Array<{ q: Q; idx: number }> = [];
  for (const t of Object.keys(buckets).sort()) {
    const rand = mulberry32((seed ^ fnv1a(t)) >>> 0);
    const pool = [...buckets[t]];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    picked.push(...pool.slice(0, perType));
  }
  return picked.sort((a, b) => a.idx - b.idx).map(p => p.q);
}

/**
 * A neutral page name for one session: a hash of the question id and the session id. LongMemEval-S gold session ids
 * start with `answer_`, so a name or frontmatter field built from the id would let search find gold pages by name.
 * The same session listed twice in one haystack gets one name, as it did before.
 */
export function pageName(questionId: string, session: string): string {
  return 's' + createHash('sha256').update(`${questionId}\0${session}`).digest('hex').slice(0, 16);
}

/** One page per haystack session, rendered as gbrain-evals renderSession does, with no session id in the page. */
export function sessionPages(q: Question): Array<{ slug: string; session: string; content: string }> {
  return q.haystack_sessions.map((turns, i) => {
    const session = q.haystack_session_ids?.[i] ?? `lme_${q.question_id}_${i}`;
    const date = q.haystack_dates?.[i];
    const fm = ['---', 'type: note', ...(date ? [`date: ${date}`] : []), '---', ''];
    const body = turns.flatMap(t => [`**${t.role}:** ${t.content}`, '']);
    return { slug: `chat/${pageName(q.question_id, session)}`, session, content: fm.join('\n') + body.join('\n') };
  });
}
const isAbs = (id: string) => id.includes('_abs');

/**
 * A fresh store per question without a fresh init per question: the engine's freshly initialized home (and, for
 * Postgres, its database) is snapshotted once, and restored in place before each question, so the paths and the
 * directory stamps `gbrain init` recorded stay valid. Questions run one at a time.
 */
export interface Snapshot { restore(signal?: AbortSignal): Promise<void>; dispose(): Promise<void> }

/**
 * The error a snapshot restore throws when its file copy runs past its limit (CALL_TIMEOUT_MS, cut to the run
 * deadline) and is killed; the engine's run stops on it, since every later restore would wait the same.
 */
export const RESTORE_TIMEOUT = 'restore_timeout';

/** `restoreMs`, `graceMs` and `rsync` exist for tests: smaller limits and a stand-in copy program. */
export async function snapshotBrain(b: Brain, admin: Pick<SQL, 'unsafe'> | null, o: { restoreMs?: number; graceMs?: number; rsync?: string } = {}): Promise<Snapshot> {
  const snap = `${b.home}.snapshot`;
  const cp = (from: string, to: string) => {
    const r = Bun.spawnSync(['cp', '-a', from, to]);
    if (!r.success) throw new Error(`cp -a ${from} ${to}: ${r.stderr.toString().trim()}`);
  };
  rmSync(snap, { recursive: true, force: true });
  cp(b.home, snap);
  const db = b.pgDatabase;
  if (db) await adminDdl(admin!, `CREATE DATABASE "${db}_snap" TEMPLATE "${db}"`);
  return {
    async restore(signal) {
      // In place, never remove-and-copy: the content root's own directory (its inode and birth time) is stamped at
      // init, and a recreated directory is refused as a relocated root. rsync keeps every directory that exists in both.
      // --checksum compares content: by default rsync skips a file whose size and whole-second time match, so a store
      // file the last question changed in the same second as the snapshot copy would carry its data into this one.
      // Bounded and asynchronous: a synchronous copy that hung would also block the question timer, so the run would
      // never reach its report. A cancelled question kills the copy.
      const label = 'snapshot restore (rsync)';
      const limit = o.restoreMs ?? CALL_TIMEOUT_MS;
      let r: Run;
      try {
        r = await spawnBounded([o.rsync ?? 'rsync', '-a', '--delete', '--checksum', `${snap}/`, `${b.home}/`], label,
          { env: { PATH: process.env.PATH ?? '' }, cwd: dirname(b.home), signal, group: true, graceMs: o.graceMs, timeoutMs: b.deadline === undefined ? limit : Math.min(limit, callBudgetMs(b.deadline, label)) });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new Error(msg.startsWith(CLI_TIMEOUT) ? `${RESTORE_TIMEOUT}: ${msg.slice(CLI_TIMEOUT.length + 2)}` : msg);
      }
      signal?.throwIfAborted();
      if (r.code !== 0) throw new Error(`rsync ${snap} -> ${b.home}: ${r.stderr.trim()}`);
      if (db) {
        await adminDdl(admin!, `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
        await adminDdl(admin!, `CREATE DATABASE "${db}" TEMPLATE "${db}_snap"`);
      }
    },
    async dispose() {
      rmSync(snap, { recursive: true, force: true });
      // No catch: the caller's cleanup() bounds this drop and records its error in cleanup_errors.
      if (db) await admin!.unsafe(`DROP DATABASE IF EXISTS "${db}_snap" WITH (FORCE)`);
    },
  };
}

/** One arm's result for one question. `mode_ran` is the search that actually ran; `degraded` lists what fell back. */
export type ArmRow = { retrieved: string[]; mode_ran: Arm | 'unknown'; degraded: string[] } & Metrics;
export interface QuestionRow { question_id: string; question_type: string; arms: Partial<Record<Arm, ArmRow>>; error?: string; ms: { restore: number; import: number; embed: number; search: number } }
export interface LmeResult { questions: number; scored: number; answered: number; scoreable: number; all_arms: number; errors: number; first_error?: string; stopped_early?: string; cleanup_errors?: string[]; degraded: Partial<Record<Arm, number>>; arms: Partial<Record<Arm, Metrics>>; rows: QuestionRow[]; ms: number }

/**
 * Which search a keyword or hybrid call actually ran, from hybridSearch's meta. A hybrid call whose vector arm did not
 * run (no query embedding, a failed or timed-out vector arm) ran as keyword search; any other stage that lost recall
 * marks the arm degraded. The keyword arm opts out of embedding on purpose, so its `embed_unavailable` stamp is expected.
 * A search whose keyword arm found nothing (`keyword_zero`) is whole: it scores 0 and counts in the mean.
 * No meta at all is degraded too: the run cannot show which search ran.
 */
export function armOutcome(arm: Arm, meta: Pick<HybridSearchMeta, 'vector_enabled' | 'degraded'> | null, pool?: Pick<VectorPoolMeta, 'incomplete' | 'reason'> | null): { mode_ran: Arm | 'unknown'; degraded: string[] } {
  // The vector arm calls searchVector directly; a candidate scan that stopped before it proved the top results whole is degraded.
  if (arm === 'vector') return { mode_ran: 'vector', degraded: pool?.incomplete ? [`vector_pool:${pool.reason ?? 'incomplete'}`] : [] };
  if (!meta) return { mode_ran: 'unknown', degraded: ['no_search_meta'] };
  // keyword_zero is the keyword arm finding nothing: a true answer that scores 0, not a fallback to leave out.
  const lost = (meta.degraded ?? []).filter(d => affectsRecall(d) && d.stage !== 'keyword_zero').map(d => d.reason ? `${d.stage}:${d.reason}` : d.stage);
  if (arm === 'keyword') return { mode_ran: 'keyword', degraded: lost.filter(d => !d.startsWith('embed_unavailable')) };
  const vectorLost = !meta.vector_enabled || lost.some(d => /^(vector_arm_failed|embed_timeout|embed_unavailable)/.test(d));
  return vectorLost ? { mode_ran: 'keyword', degraded: lost.length ? lost : ['vector_arm_not_run'] } : { mode_ran: 'hybrid', degraded: lost };
}

/** An arm result counts toward its arm's mean only when that search ran, whole. */
export const armScored = (arm: Arm, a: ArmRow | undefined): a is ArmRow => !!a && a.mode_ran === arm && a.degraded.length === 0;

/** True when the promise settles (either way) within ms. */
export async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = p.then(() => true, () => true);
  const late = new Promise<boolean>(res => { timer = setTimeout(() => res(false), ms); });
  return Promise.race([done, late]).finally(() => clearTimeout(timer));
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => { timer = setTimeout(() => rej(new Error(`timeout ${ms} ms: ${what}`)), ms); })]).finally(() => clearTimeout(timer));
}

/**
 * Runs one CREATE or DROP DATABASE on the admin connection within ms. Past the deadline the query is cancelled and
 * this throws `timeout <ms> ms: <statement>`, so a lock held elsewhere fails this engine and the other engines and
 * the report still run.
 */
export async function adminDdl(admin: Pick<SQL, 'unsafe'>, statement: string, ms = ADMIN_DDL_TIMEOUT_MS): Promise<void> {
  const q = admin.unsafe(statement) as unknown as PromiseLike<unknown> & { cancel?: () => unknown };
  try {
    await withTimeout(Promise.resolve(q), ms, statement);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('timeout ')) {
      try { q.cancel?.(); } catch { /* already finished */ }
      throw new Error(`${ADMIN_DDL_TIMEOUT}: ${e.message}`);
    }
    throw e;
  }
}

/** Runs one cleanup step within CLEANUP_TIMEOUT_MS. Returns its error text, or null; never throws and never hangs. */
export async function cleanup(what: string, step: () => Promise<unknown>, ms = CLEANUP_TIMEOUT_MS): Promise<string | null> {
  try { await withTimeout(Promise.resolve().then(step), ms, what); return null; } catch (e) { return `${what}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300); }
}

/** Why a question's error stops its engine's run: a store that may still be open, database setup or a gbrain call that timed out. */
function stopCause(msg: string): string | undefined {
  if (msg.startsWith(STORE_CLOSE_FAILED)) return `its store did not close (${msg.slice(0, 300)}), so no restore runs over it`;
  if (msg.startsWith(ADMIN_DDL_TIMEOUT)) return `its database setup timed out (${msg.slice(0, 300)}), and every later restore would wait the same`;
  if (msg.startsWith(RESTORE_TIMEOUT)) return `its snapshot restore timed out (${msg.slice(0, 300)}), and every later restore would wait the same`;
  if (msg.startsWith(CLI_TIMEOUT)) return `a gbrain call timed out (${msg.slice(0, 300)})`;
  return undefined;
}

/**
 * Runs the questions one at a time. A question past its deadline is cancelled (its signal aborts: child processes are
 * killed and its search connection closed) and then waited for, so the next restore never overwrites a store it still
 * uses. A question that still has not finished after the drain wait stops the run; the caller's cleanup and the report
 * still run, because nothing here waits without a bound.
 */
export async function runQuestions<Q, R>(
  items: Q[],
  run: (q: Q, signal: AbortSignal) => Promise<R>,
  failed: (q: Q, error: string) => R,
  opts: { questionMs: number; drainMs: number; totalMs?: number; onProgress?: (done: number) => void },
): Promise<{ rows: R[]; stopped?: string }> {
  const rows: R[] = [];
  const start = performance.now();
  for (const [i, q] of items.entries()) {
    // One budget for all the questions, so a search that is slow on every question can not use up the step.
    const left = opts.totalMs === undefined ? opts.questionMs : opts.totalMs - (performance.now() - start);
    if (left <= 0) return { rows, stopped: `stopped before question ${i + 1}: the ${opts.totalMs! / 1000} s budget for all questions ran out` };
    const ac = new AbortController();
    const pending = run(q, ac.signal);
    try {
      rows.push(await withTimeout(pending, Math.min(opts.questionMs, left), 'question'));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      rows.push(failed(q, msg.slice(0, 500)));
      let cause = stopCause(msg);
      if (msg.startsWith('timeout ')) {
        ac.abort(new Error('question timed out'));
        const drained = pending.then(() => {}, (late: unknown) => {
          cause ??= stopCause(late instanceof Error ? late.message : String(late));
        });
        if (!(await settlesWithin(drained, opts.drainMs))) {
          return { rows, stopped: `stopped after question ${i + 1}: it was still running ${(opts.questionMs + opts.drainMs) / 1000} s after it started, after it was cancelled` };
        }
      }
      // A store that did not close may still hold its lock and close work; restoring over it could corrupt it. A setup
      // statement that timed out would time out again on every later restore and use up the step before the report.
      if (cause) return { rows, stopped: `stopped after question ${i + 1}: ${cause}` };
      // A capability refusal repeats on every question; one is enough to report it.
      if (/engine_capability_missing|does not support/.test(msg)) return { rows, stopped: `stopped after question ${i + 1}: the engine refused the import` };
    }
    opts.onProgress?.(i + 1);
  }
  return { rows };
}

/** The engine config the brain's own config.json names, opened in this process for the search calls. */
function engineConfigOf(b: Brain): EngineConfig {
  const c = JSON.parse(readFileSync(join(b.home, '.gbrain', 'config.json'), 'utf8')) as Record<string, string>;
  return b.kind === 'postgres' ? { engine: 'postgres', database_url: c.database_url, pool_max: 2 } : { engine: b.kind, database_path: c.database_path };
}

/**
 * Connects the engine, runs body, then closes the connection once. A cancelled question closes the connection, which
 * ends a search still waiting on the store. The connect runs inside this guard: a PGLite open that fails but keeps its
 * datastore lock makes the close fail too. When the close fails or times out (PGLite gives up after its own close
 * budget while its close work and datastore lock stay live), this throws store_close_failed and runQuestions stops,
 * so no restore copies over that store.
 */
export async function withStore<T>(engine: Pick<BrainEngine, 'connect' | 'disconnect'>, config: EngineConfig, signal: AbortSignal, body: () => Promise<T>): Promise<T> {
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= engine.disconnect());
  const closeOnAbort = () => { close().catch(() => { /* reported by the await in finally */ }); };
  signal.addEventListener('abort', closeOnAbort, { once: true });
  try {
    await engine.connect(config);
    return await body();
  } finally {
    signal.removeEventListener('abort', closeOnAbort);
    try { await close(); } catch (e) { throw new Error(`${STORE_CLOSE_FAILED}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)); }
  }
}

/**
 * One question: restore the fresh brain, import the question's haystack sessions with `gbrain import` and
 * `gbrain embed --stale` (the path a user takes), then run the three arms in process with the calls lme-recall.ts makes.
 */
async function lmeQuestion(b: Brain, snap: Snapshot, q: Question, work: string, m: EvalsModules['metrics'], signal: AbortSignal): Promise<QuestionRow> {
  const row: QuestionRow = { question_id: q.question_id, question_type: q.question_type, arms: {}, ms: { restore: 0, import: 0, embed: 0, search: 0 } };
  let t = performance.now();
  await snap.restore(signal);
  signal.throwIfAborted();
  row.ms.restore = performance.now() - t;
  const pages = sessionPages(q);
  const dir = join(work, 'lme-import');
  rmSync(dir, { recursive: true, force: true });
  for (const p of pages) {
    mkdirSync(join(dir, 'chat'), { recursive: true });
    writeFileSync(join(dir, `${p.slug}.md`), p.content);
  }
  t = performance.now();
  const imp = await runCli(b.env, work, ['import', dir, ...(b.keyless ? ['--no-embed'] : []), '--json'], b.deadline, signal);
  row.ms.import = performance.now() - t;
  if (isRefusal(imp)) throw new Error(`gbrain import: ${errorText(imp)}`);
  const impBody = parseJson(imp.stdout.trim()) as { imported?: number; errors?: number } | undefined;
  // One LongMemEval-S haystack lists a session id twice; both name one page, so count files, not sessions.
  const files = new Set(pages.map(p => p.slug)).size;
  if ((impBody?.errors ?? 0) > 0 || impBody?.imported !== files) throw new Error(`gbrain import: ${impBody?.imported ?? '?'} of ${files} session pages imported, ${impBody?.errors ?? '?'} errors: ${errorText(imp)}`);
  // A managed brain's import writes pages and chunks; the vectors come from the embed pass, as on a user's brain.
  if (!b.keyless) {
    t = performance.now();
    const emb = await runCli(b.env, work, ['embed', '--stale', '--json'], b.deadline, signal);
    row.ms.embed = performance.now() - t;
    if (isRefusal(emb)) throw new Error(`gbrain embed --stale: ${errorText(emb)}`);
  }
  const bySlug = new Map(pages.map(p => [p.slug, p.session]));
  const relevant = new Set(q.answer_session_ids);
  const grades = new Map(q.answer_session_ids.map(id => [id, 1]));
  t = performance.now();
  const config = engineConfigOf(b);
  signal.throwIfAborted();
  const engine = await createEngine(config);
  // No timeout of its own: the caller's question timeout covers this search, and it waits for this whole function to
  // settle before the next restore, so a search still running never shares a store with the next question.
  await withStore(engine, config, signal, async () => {
    for (const arm of b.keyless ? (['keyword'] as const) : ARMS) {
      signal.throwIfAborted();
      let meta: HybridSearchMeta | null = null;
      let pool: VectorPoolMeta | null = null;
      const onMeta = (mm: HybridSearchMeta) => { meta = mm; };
      // The vector arm calls searchVector with the query embedding: a failed embedding fails the question, never
      // falls back. The keyword and hybrid arms report the search that ran through onMeta (see armOutcome).
      const results = arm === 'keyword'
        ? await hybridSearch(engine, q.question, { limit: TOP_K, expansion: false, anyWordFill: true, _embeddingOptedOut: true, onMeta })
        : arm === 'vector'
          ? await engine.searchVector(await embedQuery(q.question), { limit: TOP_K, onVectorPoolMeta: pm => { pool = pm; } })
          : await hybridSearch(engine, q.question, { limit: TOP_K, expansion: false, onMeta });
      const retrieved = m.uniqueInOrder(results.map(r => bySlug.get(r.slug) ?? r.slug));
      row.arms[arm] = {
        retrieved: retrieved.slice(0, TOP_K),
        ...armOutcome(arm, meta, pool),
        p_at_5: m.precisionAtK(retrieved, relevant, TOP_K),
        r_at_5: m.recallAtK(retrieved, relevant, TOP_K),
        mrr: m.reciprocalRank(retrieved.slice(0, TOP_K), relevant),
        ndcg_at_5: m.ndcgAtK(retrieved, grades, TOP_K),
      };
    }
  });
  row.ms.search = performance.now() - t;
  return row;
}

/** Questions scored on every arm: no error, not an abstention, and each arm ran whole and was scored. */
export function allArmsCount(rows: readonly QuestionRow[]): number {
  return rows.filter(r => !r.error && !isAbs(r.question_id) && ARMS.every(arm => armScored(arm, r.arms[arm]))).length;
}

/** Questions that count as scored: no error, not an abstention, and at least one arm that ran whole and was scored. */
export function scoredCount(rows: readonly QuestionRow[]): number {
  return rows.filter(r => !r.error && !isAbs(r.question_id) && ARMS.some(arm => armScored(arm, r.arms[arm]))).length;
}

export function meanMetrics(rows: QuestionRow[], arm: Arm): Metrics | undefined {
  const scored = rows.filter(r => !r.error && !isAbs(r.question_id) && armScored(arm, r.arms[arm]));
  if (scored.length === 0) return undefined;
  // A non-finite score stays non-finite in the mean, so the validator rejects the arm instead of averaging in a 0.
  const mean = (k: keyof Metrics) => scored.reduce((s, r) => s + r.arms[arm]![k], 0) / scored.length;
  return { p_at_5: mean('p_at_5'), r_at_5: mean('r_at_5'), mrr: mean('mrr'), ndcg_at_5: mean('ndcg_at_5') };
}

async function lmeRetrieval(b: Brain, questions: Question[], admin: SQL | null, o: Options, work: string, mods: EvalsModules, log: (s: string) => void, budgetMs: number): Promise<LmeResult> {
  const t0 = performance.now();
  // gbrain reads GBRAIN_HOME and OLLAMA_BASE_URL when it builds the gateway for the in-process query embedding.
  process.env.GBRAIN_HOME = b.home;
  process.env.OLLAMA_BASE_URL = b.env.OLLAMA_BASE_URL;
  // The brain's database URL holds no password; the in-process search connection takes it from PGPASSWORD, as the children do.
  if (b.env.PGPASSWORD) process.env.PGPASSWORD = b.env.PGPASSWORD;
  if (b.env.GBRAIN_RUST_ENGINE_ADDON) process.env.GBRAIN_RUST_ENGINE_ADDON = b.env.GBRAIN_RUST_ENGINE_ADDON;
  configureGateway(buildGatewayConfig(b.config));
  const snap = await snapshotBrain(b, admin);
  let run: { rows: QuestionRow[]; stopped?: string } = { rows: [] };
  const cleanupErrors: string[] = [];
  try {
    run = await runQuestions(questions, (q, signal) => lmeQuestion(b, snap, q, work, mods.metrics, signal),
      (q, error) => ({ question_id: q.question_id, question_type: q.question_type, arms: {}, error, ms: { restore: 0, import: 0, embed: 0, search: 0 } }),
      { questionMs: QUESTION_TIMEOUT_MS, drainMs: DRAIN_TIMEOUT_MS, totalMs: Math.max(0, budgetMs - (performance.now() - t0)), onProgress: n => { if (n % 8 === 0) log(`  ${b.kind}: ${n}/${questions.length} questions`); } });
  } finally {
    const err = await cleanup('snapshot dispose', () => snap.dispose());
    if (err) cleanupErrors.push(err);
  }
  const { rows, stopped } = run;
  const errors = rows.filter(r => r.error);
  const arms: LmeResult['arms'] = {};
  const degraded: LmeResult['degraded'] = {};
  for (const arm of ARMS) {
    const mm = meanMetrics(rows, arm);
    if (mm) arms[arm] = mm;
    const n = rows.filter(r => !r.error && r.arms[arm] && !armScored(arm, r.arms[arm])).length;
    if (n > 0) degraded[arm] = n;
  }
  return {
    questions: questions.length,
    scored: scoredCount(rows),
    answered: rows.length,
    scoreable: questions.filter(q => !isAbs(q.question_id)).length,
    all_arms: allArmsCount(rows),
    errors: errors.length,
    ...(errors[0] ? { first_error: errors[0].error } : {}),
    ...(stopped ? { stopped_early: stopped } : {}),
    ...(cleanupErrors.length ? { cleanup_errors: cleanupErrors } : {}),
    degraded, arms, rows, ms: performance.now() - t0,
  };
}

// ─── Local embedding cache in front of Ollama ──────────────────────

const isRedirect = (res: Response) => res.status >= 300 && res.status < 400;
/** The proxy's answer to an upstream redirect: a 502 that names it. The redirect is not followed and its body is dropped. */
function redirectRefused(res: Response): Response {
  void res.body?.cancel().catch(() => {});
  return Response.json({ error: { message: `the local Ollama answered ${res.status} (a redirect); the embedding proxy does not follow redirects` } }, { status: 502 });
}

/**
 * The digest of the model the local Ollama serves under `model`, as `sha256:<hex>` from GET /api/tags. A tag such as
 * all-minilm can move to other weights; the digest keys the embedding cache and the baseline, so vectors or numbers
 * from other weights are never reused or compared.
 */
export async function ollamaModelDigest(ollamaUrl: string, model: string): Promise<string> {
  const base = ollamaUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const res = await fetch(`${base}/api/tags`, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`the local Ollama answered ${res.status} to GET /api/tags, so the ${model} digest is unknown`);
  const tags = (await res.json()) as { models?: Array<{ name?: string; model?: string; digest?: string }> };
  const found = (tags.models ?? []).find(m => [m.name, m.model].some(n => n === model || n === `${model}:latest`));
  if (!found?.digest || !/^[0-9a-f]{64}$/.test(found.digest)) throw new Error(`the local Ollama does not list ${model} with a digest (pull it first)`);
  return `sha256:${found.digest}`;
}

/**
 * Why an upstream embedding response cannot be cached, or null when it can: it must hold exactly one vector for each
 * of the `count` inputs (each index once), every vector the same width (`width` when given), all finite numbers.
 */
export function embedResponseProblem(got: unknown, count: number, width?: number): string | null {
  const data = (got as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return 'no data array';
  if (data.length !== count) return `${data.length} vectors for ${count} inputs`;
  const seen = new Set<number>();
  let want = width;
  for (const d of data as Array<{ index?: unknown; embedding?: unknown }>) {
    const i = d?.index;
    if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= count) return `index ${String(i)} is not an input position`;
    if (seen.has(i)) return `index ${i} appears twice`;
    seen.add(i);
    const v = d.embedding;
    if (!Array.isArray(v) || v.length === 0) return `index ${i} has no vector`;
    want ??= v.length;
    if (v.length !== want) return `index ${i} has width ${v.length}, not ${want}`;
    if (!v.every(x => typeof x === 'number' && Number.isFinite(x))) return `index ${i} has a value that is not a finite number`;
  }
  return null;
}

/**
 * The cached vector for `text`, or null (a miss, embedded again and stored over the bad row) when the cache cannot
 * read it or it is not `width` finite numbers. A restored cache is checked before the run, so this is the last guard.
 */
export function cachedVector(cache: EmbedCacheLike, text: string, width?: number): number[] | null {
  let v: number[] | null;
  try { v = cache.get(text, 'document'); } catch { return null; }
  if (!v || v.length === 0 || (width !== undefined && v.length !== width)) return null;
  return v.every(x => Number.isFinite(x)) ? v : null;
}

/**
 * How many rows the embedding cache at `path` holds, read while the pre-gate's writer is still open so the count takes
 * the writer's WAL index and not SQLite's recovery scan, or null when it cannot be read. The count goes to the step
 * output `cache_rows`, and the save step refuses a cache that reads fewer: a damaged frame in the live WAL makes SQLite
 * drop it and every later frame without an error, and the save check cannot tell it from an old frame.
 */
export function recordCacheRows(path: string, outputFile = process.env.GITHUB_OUTPUT): number | null {
  let db: Database | null = null;
  let rows: number | null = null;
  try {
    db = new Database(path, { readonly: true });
    rows = (db.query('SELECT count(*) AS n FROM embeddings').get() as { n: number }).n;
  } catch {
    rows = null;
  } finally {
    db?.close();
  }
  if (rows !== null && outputFile) appendFileSync(outputFile, `cache_rows=${rows}\n`);
  return rows;
}

/**
 * An OpenAI-compatible /v1/embeddings endpoint on loopback that answers from the shared embedding cache and sends
 * only misses to the local Ollama. Every gbrain child (init's embedding check, import, serve) and the in-process
 * query embedding go through it as OLLAMA_BASE_URL, so a text is embedded once across engines and nights.
 * Given the model's digest, it checks that digest before and after each miss batch and refuses the batch, caching
 * nothing, when the local model changed during the run: the cache namespace names that digest. It checks the whole
 * upstream response before it caches any vector (embedResponseProblem); a malformed response caches nothing. A cached
 * vector that is the wrong width or not finite is a miss (cachedVector).
 */
export function startEmbedProxy(ollamaUrl: string, cache: EmbedCacheLike, model?: string, digest?: string, width?: number): { url: string; stop(): void; misses(): number; dims(): number[] } {
  const upstream = ollamaUrl.replace(/\/+$/, '');
  const modelMoved = async (): Promise<string | null> => {
    if (!digest || !model) return null;
    try {
      const now = await ollamaModelDigest(ollamaUrl, model);
      return now === digest ? null : `the local Ollama's ${model} is now ${now.slice(0, 19)}, not ${digest.slice(0, 19)}; the embedding proxy caches nothing from a changed model`;
    } catch (e) { return `could not confirm the local Ollama's ${model} digest: ${e instanceof Error ? e.message : String(e)}`; }
  };
  let misses = 0;
  const widths = new Set<number>();
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    // Bun closes a connection idle for 10 s by default; a cache-miss batch on a CPU runner can take longer. The gateway
    // waits 60 s for an embedding, so the proxy waits longer than that and bounds its own upstream call below it.
    idleTimeout: PROXY_IDLE_S,
    async fetch(req) {
      const path = new URL(req.url).pathname.replace(/^\/v1/, '');
      if (req.method !== 'POST' || path !== '/embeddings') {
        // Never follow a redirect: a 3xx could send the request, and the benchmark text in it, to another host.
        const res = await fetch(upstream + path, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : await req.arrayBuffer(), redirect: 'manual' });
        return isRedirect(res) ? redirectRefused(res) : res;
      }
      const body = (await req.json()) as { model: string; input: string | string[] } & Record<string, unknown>;
      // The cache holds one model's vectors; a request for another model must not get them.
      if (model && body.model !== model && body.model !== `${model}:latest`) {
        return Response.json({ error: { message: `this proxy serves only ${model}, not ${body.model}` } }, { status: 400 });
      }
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const vectors = inputs.map(text => cachedVector(cache, text, width));
      const missing = inputs.map((_, i) => i).filter(i => vectors[i] === null);
      if (missing.length > 0) {
        misses += missing.length;
        const movedBefore = await modelMoved();
        if (movedBefore) return Response.json({ error: { message: movedBefore } }, { status: 502 });
        const res = await fetch(upstream + '/embeddings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, input: missing.map(i => inputs[i]) }), signal: AbortSignal.timeout((PROXY_IDLE_S - 10) * 1000), redirect: 'manual' });
        if (isRedirect(res)) return redirectRefused(res);
        if (!res.ok) return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } });
        const got = (await res.json()) as { data: Array<{ embedding: number[]; index: number }> };
        const malformed = embedResponseProblem(got, missing.length, width);
        if (malformed) return Response.json({ error: { message: `the local Ollama sent a malformed embedding response (${malformed}); the embedding proxy caches nothing from it` } }, { status: 502 });
        const movedAfter = await modelMoved();
        if (movedAfter) return Response.json({ error: { message: movedAfter } }, { status: 502 });
        for (const d of got.data) {
          const i = missing[d.index];
          vectors[i] = d.embedding;
          cache.put(inputs[i], d.embedding, 'document');
        }
      }
      for (const v of vectors) if (v) widths.add(v.length);
      return Response.json({ object: 'list', model: body.model, data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })), usage: { prompt_tokens: 0, total_tokens: 0 } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, stop: () => server.stop(true), misses: () => misses, dims: () => [...widths].sort((a, b) => a - b) };
}

// ─── Baseline and report ───────────────────────────────────────────

export type BaselineFile = { schema: string; recorded: Record<string, unknown>; sample: Record<string, unknown>; engines: Partial<Record<EngineKind, Partial<Record<Arm, Metrics>>>> };

/**
 * Where the scratch brains go: outside any Git worktree. gbrain init refuses to create a content directory inside
 * another repository (local_conflict), and the report directory is inside the gbrain checkout in CI.
 */
export function workParent(env: Record<string, string | undefined> = process.env): string {
  return env.RUNNER_TEMP?.trim() || tmpdir();
}

/** The fields that make two samples the same questions. */
const SAMPLE_KEYS = ['dataset_sha256', 'per_type', 'seed', 'questions'] as const;
/** The settings two runs must share for their numbers to compare: embedding model, its weights digest and width, top-k and page names. */
const SETTING_KEYS = ['embedding', 'embedding_digest', 'embedding_dimensions', 'top_k', 'page_names'] as const;

/** Why a stored baseline cannot be compared with this run, or null when it can. A missing setting is a mismatch. */
export function baselineMismatch(base: Record<string, unknown> | undefined, run: Record<string, unknown>): string | null {
  if (!base) return 'no stored baseline';
  for (const k of [...SAMPLE_KEYS, ...SETTING_KEYS]) {
    if (base[k] !== run[k]) return `${k} differs: baseline ${JSON.stringify(base[k] ?? null)}, this run ${JSON.stringify(run[k] ?? null)}`;
  }
  return null;
}
export function sameSample(a: Record<string, unknown> | undefined, b: Record<string, unknown>): boolean {
  return baselineMismatch(a, b) === null;
}

/**
 * The settings one engine's retrieval actually ran with: the embedding model and width its init wrote to config.json,
 * and the vector widths the proxy returned, which overrule the config when they differ.
 */
export function engineSettings(sample: Record<string, unknown>, config: { embedding_model?: unknown; embedding_dimensions?: unknown }, seenDims: number[]): Record<string, unknown> {
  const configured = typeof config.embedding_dimensions === 'number' ? config.embedding_dimensions : null;
  const seen = seenDims.length === 0 ? configured : seenDims.length === 1 ? seenDims[0] : seenDims.join(',');
  return { ...sample, embedding: typeof config.embedding_model === 'string' ? config.embedding_model : null, embedding_dimensions: seen === configured ? configured : seen };
}

/** The baseline metrics for one engine, only when the baseline was recorded on the same sample as this run. */
export function baselineFor(file: BaselineFile | undefined, sample: Record<string, unknown>, kind: EngineKind): Partial<Record<Arm, Metrics>> | undefined {
  return file && sameSample(file.sample, sample) ? file.engines[kind] : undefined;
}

/** A new baseline keeps the engines this run did not measure, when the old one has the same sample. */
export function nextBaseline(old: BaselineFile | undefined, recorded: Record<string, unknown>, sample: Record<string, unknown>, measured: BaselineFile['engines']): BaselineFile {
  return { schema: 'engine-pregate-baseline/1', recorded, sample, engines: { ...(old && sameSample(old.sample, sample) ? old.engines : {}), ...measured } };
}

type Completeness = { questions: number; answered: number; errors: number; stopped_early?: string; degraded?: Partial<Record<Arm, number>>; arms: Partial<Record<Arm, Metrics>> };
/**
 * Why a run's means do not cover the whole sample, or null when they do. A sample the question budget cut short
 * (stopped early, or fewer rows than questions) is incomplete even with no error row: it gets no delta and never
 * becomes the baseline.
 */
export function lmeIncomplete(l: Completeness): string | null {
  if (l.questions <= 0) return 'the sample has no question';
  if (l.stopped_early) return `the run stopped early (${l.stopped_early})`;
  if (l.answered !== l.questions) return `only ${l.answered} of ${l.questions} questions ran`;
  if (l.errors > 0) return 'this run has an errored question';
  if (Object.keys(l.degraded ?? {}).length > 0) return 'this run has a degraded question';
  if (Object.keys(l.arms).length === 0) return 'no arm was scored';
  return null;
}

/** Every selected question ran whole without an error, so the means cover the whole sample. */
export function lmeComplete(l: Completeness): boolean {
  return lmeIncomplete(l) === null;
}

/**
 * The engines whose results may become the baseline: complete by the nightly validator's own retrieval rule (every arm
 * scored on every scoreable question, finite metrics), and measured with this run's settings.
 */
export function baselineCandidates<E extends { lme?: Completeness & { settings?: Record<string, unknown> } }>(engines: readonly E[], sample: Record<string, unknown>): E[] {
  return engines.filter(e => e.lme && lmeComplete(e.lme) && retrievalProblem(e.lme, sample.questions) === null && e.lme.settings && baselineMismatch(sample, e.lme.settings) === null);
}

/** The embedding endpoint as scheme, host and port: user information, path and query can hold a credential. */
export function endpointLabel(url: string): string {
  try { const u = new URL(url); return `${u.protocol}//${u.host}`; } catch { return 'unparsed URL'; }
}

export function compareToBaseline(now: Partial<Record<Arm, Metrics>>, base: Partial<Record<Arm, Metrics>> | undefined) {
  const out: Partial<Record<Arm, Partial<Record<keyof Metrics, { now: number; baseline: number | null; delta: number | null }>>>> = {};
  for (const arm of ARMS) {
    const m = now[arm];
    if (!m) continue;
    out[arm] = {};
    for (const k of Object.keys(m) as Array<keyof Metrics>) {
      const b = base?.[arm]?.[k];
      out[arm]![k] = { now: m[k], baseline: typeof b === 'number' ? b : null, delta: typeof b === 'number' ? m[k] - b : null };
    }
  }
  return out;
}

export interface EngineReport {
  engine: EngineKind;
  ran: boolean;
  not_run_reason?: string;
  /** An error that stopped this engine's checks; the other engines still run and report. */
  error?: string;
  init_path?: string;
  init?: Step;
  managed_storage?: ManagedStorage;
  import_smoke?: ImportSmoke;
  verbs?: { cli: SurfaceResult; mcp: SurfaceResult };
  lme?: Omit<LmeResult, 'rows'> & { settings?: Record<string, unknown>; baseline_refused?: string; vs_baseline: ReturnType<typeof compareToBaseline> };
  ms: number;
}

/**
 * Runs each engine's checks in order. An error (a gbrain call past its timeout, a database statement past its bound)
 * stops that engine only: it is recorded as the engine's `error`, and the next engine and the report still run.
 */
export async function checkEngines(kinds: readonly EngineKind[], check: (rep: EngineReport) => Promise<void>, log: (s: string) => void = () => {}): Promise<EngineReport[]> {
  const engines: EngineReport[] = [];
  for (const kind of kinds) {
    const te = performance.now();
    const rep: EngineReport = { engine: kind, ran: false, ms: 0 };
    engines.push(rep);
    try {
      await check(rep);
    } catch (e) {
      rep.error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      log(`${kind}: error: ${rep.error}`);
    }
    rep.ms = performance.now() - te;
    log(`${kind}: done in ${(rep.ms / 1000).toFixed(0)} s`);
  }
  return engines;
}

export type RustStatus = { status: 'pass' | 'fail' | 'not_requested'; detail: string; expected?: string };

/** The known gap on master: the Rust engine has no persistence_journal yet, so every import refuses. */
export const RUST_IMPORT_GAP = 'Rust: import refused on master (engine_capability_missing persistence_journal) — expected until the Rust engine parts land';

/**
 * Whether the Rust engine was really checked. It passes only when it ran, its init passed, no error stopped it, the
 * import smoke wrote and read back a page, and LongMemEval retrieval scored at least one question without stopping
 * early. A Rust arm that never got a working brain can not read as a quiet pass. The workflow's last step fails
 * unless this is `pass`. Quality numbers and verb differences stay report-only.
 */
const isKnownRefusal = (s?: string | null) => !!s && /engine_capability_missing/.test(s) && /persistence_journal/.test(s);

/**
 * What else failed in a Rust run whose import smoke shows the known persistence_journal refusal. Only the refusal's own
 * consequences are expected: retrieval stops at its first import with that same refusal, and the verb suites ran. A
 * retrieval error of another kind, more than that one error, another stop, a cleanup error or a verb suite that did not
 * run or stopped on another error is a separate failure.
 */
export function besidesKnownGap(e: EngineReport): string[] {
  const out: string[] = [];
  const l = e.lme;
  if (!l) out.push('LongMemEval retrieval did not run');
  else {
    if (!isKnownRefusal(l.first_error)) out.push(`retrieval failed: ${l.first_error ?? 'no error recorded'}`);
    if (l.errors !== 1) out.push(`retrieval had ${l.errors} errored questions, not only the refused import`);
    if (l.stopped_early && !/the engine refused the import$/.test(l.stopped_early)) out.push(`retrieval stopped early: ${l.stopped_early}`);
    if (l.cleanup_errors?.length) out.push(`retrieval cleanup failed: ${l.cleanup_errors.join('; ')}`);
  }
  for (const surface of ['cli', 'mcp'] as const) {
    const v = e.verbs?.[surface];
    if (!v) out.push(`the ${surface} verb suite did not run`);
    else if (v.error && !isKnownRefusal(v.error)) out.push(`the ${surface} verb suite stopped: ${v.error}`);
  }
  return out;
}

export function rustStatus(engines: readonly EngineReport[]): RustStatus {
  const e = engines.find(x => x.engine === 'rust');
  if (!e) return { status: 'not_requested', detail: 'the rust engine was not in --engines' };
  if (!e.ran) return { status: 'fail', detail: `not run: ${e.not_run_reason ?? e.error ?? 'unknown reason'}` };
  if (e.init?.status !== 'pass') return { status: 'fail', detail: `${e.init?.status === 'refuse' ? 'not supported: init refused' : 'init failed'} (${e.init_path}): ${e.init?.detail ?? ''}` };
  if (e.error) return { status: 'fail', detail: `stopped: ${e.error}` };
  // Init only keeps the config; it never opens the store. A working brain is one that took the import and read it back.
  const smoke = e.import_smoke;
  if (!smoke) return { status: 'fail', detail: 'the import smoke did not run' };
  for (const k of ['import', 'get'] as const) {
    if (smoke[k].status === 'pass') continue;
    const detail = `the brain did not work: ${k} ${smoke[k].status}: ${smoke[k].detail}`;
    // Still a failure: the note only says this red is the known gap, not a new regression. It is the known gap only
    // when nothing else in the Rust run failed; any other failure is named and the run is not marked expected.
    // The label follows the exact policy: only the listed import refusal, in its nothing-ran wording, is the known gap.
    const listed = k === 'import' && expectedRefusals.some(r => r.engine === 'rust' && r.surface === 'import_smoke' && r.case === 'import' && isListedRefusal(r, smoke[k].detail));
    if (!listed) return { status: 'fail', detail };
    const others = besidesKnownGap(e);
    return others.length ? { status: 'fail', detail: `${detail}; and, besides the known gap: ${others.join('; ')}` } : { status: 'fail', detail, expected: RUST_IMPORT_GAP };
  }
  if (!e.lme) return { status: 'fail', detail: 'LongMemEval retrieval did not run' };
  if (e.lme.scored === 0) return { status: 'fail', detail: `LongMemEval retrieval scored no question: ${e.lme.first_error ?? 'no error recorded'}` };
  if (e.lme.stopped_early) return { status: 'fail', detail: `LongMemEval retrieval stopped early: ${e.lme.stopped_early}` };
  // A question counts as scored only with a scored arm; an engine with no arm mean has no usable score, so it fails.
  if (Object.keys(e.lme.arms).length === 0) return { status: 'fail', detail: 'LongMemEval retrieval gave no usable score: every search arm was degraded or unscored' };
  // A pass needs the whole sample: no error, no degraded arm, and every arm scored on every question.
  const gap = lmeIncomplete(e.lme);
  if (gap) return { status: 'fail', detail: `LongMemEval retrieval was not whole: ${gap}` };
  const missingArms = ARMS.filter(arm => !e.lme!.arms[arm]);
  if (missingArms.length || e.lme.all_arms !== e.lme.scoreable) {
    return { status: 'fail', detail: `LongMemEval retrieval scored every arm on ${e.lme.all_arms} of ${e.lme.scoreable} questions${missingArms.length ? ` (no ${missingArms.join(', ')} score)` : ''}` };
  }
  return { status: 'pass', detail: `init, import, get and retrieval passed (${e.init_path}); ${e.lme.scored} question(s) scored` };
}

const fmt = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? 'n/a' : n.toFixed(3));
const fmtDelta = (n: number | null) => (n === null ? 'no baseline' : (n >= 0 ? '+' : '') + n.toFixed(3));
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 300);

export function renderMarkdown(r: { started_at: string; gbrain: Record<string, unknown>; addon: Record<string, unknown>; embedding: Record<string, unknown>; sample: Record<string, unknown>; baseline?: { comparable: boolean; refused?: string }; engines: EngineReport[]; rust?: RustStatus; ms: number }): string {
  const L: string[] = [];
  L.push('# Engine pre-gate', '');
  L.push(`Run ${r.started_at}, gbrain ${r.gbrain.version} at ${String(r.gbrain.commit).slice(0, 12)}, ${(r.ms / 60000).toFixed(1)} min. Report only: no quality threshold.`, '');
  L.push(`Rust addon: ${r.addon.present ? `present (${r.addon.path})` : '**missing**'}. Embedding: ${r.embedding.model}${r.embedding.digest ? ` (${String(r.embedding.digest).slice(0, 19)})` : ''}, ${r.embedding.cost}.`, '');
  if (r.rust?.status === 'fail' && r.rust.expected) L.push(`**${r.rust.expected}.** Rust engine: FAIL, so this run fails. ${cell(r.rust.detail)}`, '');
  else if (r.rust?.status === 'fail') L.push(`**Rust engine: FAIL.** ${cell(r.rust.detail)}. This run fails.`, '');
  else if (r.rust?.status === 'pass') L.push(`Rust engine: ${cell(r.rust.detail)}.`, '');
  for (const e of r.engines) if (e.error) L.push(`**${e.engine}: FAIL.** Its checks stopped: ${cell(e.error)}`, '');
  L.push('## Summary', '', '| Engine | Init | Managed storage (information) | Import smoke | Verbs CLI (pass/refuse/differ/expected-difference/skip) | Verbs MCP | LME scored | LME errors |', '|---|---|---|---|---|---|---|---|');
  for (const e of r.engines) {
    if (!e.ran) { L.push(`| ${e.engine} | not run: ${cell(e.not_run_reason ?? e.error ?? '')} | | | | | | |`); continue; }
    const smoke = e.import_smoke ? (['import', 'get', 'search', 'list'] as const).map(k => `${k} ${e.import_smoke![k].status}`).join(', ') : 'not run';
    const tally = (s?: SurfaceResult) => s ? (s.error ? `error: ${cell(s.error)}` : (['pass', 'refuse', 'differ', 'expected-difference', 'skip'] as const).map(st => s.cases.filter(c => c.status === st).length).join('/')) : 'not run';
    L.push(`| ${e.engine} | ${e.init?.status} | ${e.managed_storage ? (e.managed_storage.present ? 'yes' : 'none') : 'n/a'} | ${smoke} | ${tally(e.verbs?.cli)} | ${tally(e.verbs?.mcp)} | ${e.lme ? `${e.lme.scored}/${e.lme.questions}` : 'not run'} | ${e.lme?.errors ?? ''} |`);
  }
  L.push('');
  L.push('## LongMemEval-S retrieval (top 5, session level, abstention questions excluded)', '');
  L.push(`Sample: ${r.sample.questions} questions (${r.sample.per_type} per type, seed ${r.sample.seed}), dataset sha256 ${String(r.sample.dataset_sha256).slice(0, 16)}.${r.baseline && !r.baseline.comparable ? ` The stored baseline does not match this run (${r.baseline.refused}), so no delta is shown.` : ''}`, '');
  L.push('| Engine | Arm | P@5 | R@5 | MRR | nDCG@5 | vs baseline (P@5 / R@5 / MRR / nDCG@5) |', '|---|---|---|---|---|---|---|');
  for (const e of r.engines) {
    if (!e.lme) continue;
    if (Object.keys(e.lme.arms).length === 0) L.push(`| ${e.engine} | all | n/a | n/a | n/a | n/a | ${cell(e.lme.first_error ?? 'no scored question')} |`);
    for (const arm of ARMS) {
      const m = e.lme.arms[arm];
      if (!m) continue;
      const v = e.lme.vs_baseline[arm]!;
      L.push(`| ${e.engine} | ${arm} | ${fmt(m.p_at_5)} | ${fmt(m.r_at_5)} | ${fmt(m.mrr)} | ${fmt(m.ndcg_at_5)} | ${(['p_at_5', 'r_at_5', 'mrr', 'ndcg_at_5'] as const).map(k => fmtDelta(v[k]!.delta)).join(' / ')} |`);
    }
  }
  L.push('');
  for (const e of r.engines) {
    for (const [arm, n] of Object.entries(e.lme?.degraded ?? {})) L.push(`**${e.engine} ${arm}: ${n} question(s) ran degraded or as another search** (see mode_ran in lme-rows-${e.engine}.json). They are left out of the ${arm} means, and the engine gets no delta.`, '');
    if (e.lme?.baseline_refused && r.baseline?.comparable) L.push(`${e.engine}: no delta, the baseline does not match this engine's run (${cell(e.lme.baseline_refused)}).`, '');
  }
  for (const e of r.engines) {
    if (!e.ran) continue;
    L.push(`## ${e.engine}`, '', `Init path: ${e.init_path}.${e.init?.detail ? ` Init: ${e.init.status}: ${cell(e.init.detail)}` : ''}`, '');
    if (e.error) L.push(`Error that stopped this engine's checks: ${cell(e.error)}`, '');
    if (e.managed_storage) L.push(`Managed storage (information, not a check): ${e.managed_storage.present ? 'yes' : 'none'}, ${cell(e.managed_storage.detail)}.`, '');
    if (e.import_smoke) {
      L.push('| Import smoke step | Result | Detail |', '|---|---|---|');
      for (const k of ['import', 'get', 'search', 'list'] as const) L.push(`| ${k} | ${e.import_smoke[k].status} | ${cell(e.import_smoke[k].detail)} |`);
      L.push('');
    }
    if (e.lme?.first_error) L.push(`LongMemEval: ${e.lme.errors} question(s) errored. First error: ${cell(e.lme.first_error)}${e.lme.stopped_early ? ` (${e.lme.stopped_early})` : ''}`, '');
    if (e.lme?.cleanup_errors) L.push(`LongMemEval cleanup: ${cell(e.lme.cleanup_errors.join('; '))}`, '');
    if (e.verbs) {
      L.push('| Verb check | Verb | CLI | MCP | Error or difference |', '|---|---|---|---|---|');
      const cli = new Map(e.verbs.cli.cases.map(c => [c.case, c]));
      const mcp = new Map(e.verbs.mcp.cases.map(c => [c.case, c]));
      for (const name of new Set([...cli.keys(), ...mcp.keys()])) {
        const a = cli.get(name);
        const b = mcp.get(name);
        const detail = a?.detail && a.detail === b?.detail ? `CLI and MCP: ${a.detail}`
          : [a?.detail && `CLI: ${a.detail}`, b?.detail && `MCP: ${b.detail}`].filter(Boolean).join(' / ');
        L.push(`| ${cell(name)} | ${(a ?? b)!.verb} | ${a?.status ?? 'n/a'} | ${b?.status ?? 'n/a'} | ${cell(detail)} |`);
      }
      for (const s of ['cli', 'mcp'] as const) if (e.verbs[s].error) L.push('', `${s.toUpperCase()} surface error: ${cell(e.verbs[s].error!)}`);
      L.push('');
    }
  }
  return L.join('\n') + '\n';
}

// ─── Main ──────────────────────────────────────────────────────────

function git(args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd: REPO });
  return r.success ? r.stdout.toString().trim() : 'unknown';
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const o = parseArgs(argv);
  if (!Number.isInteger(o.perType) || o.perType < 1) throw new Error(`--per-type must be a whole number of at least 1, not ${o.perType}`);
  // The in-process query embedding reads this process's environment. Keep it on the local model at $0: drop any
  // embedding-model override and every provider key, so no benchmark text can reach a paid provider.
  for (const k of Object.keys(process.env)) if (PAID_ENV.test(k)) delete process.env[k];
  const started = new Date();
  const t0 = performance.now();
  const log = (s: string) => process.stderr.write(`[pregate] ${s}\n`);
  mkdirSync(o.out, { recursive: true });
  // Every exit, a thrown error included, removes the scratch brains and dataset copies.
  return withWorkDir(workParent(), work => runInWork(o, work, started, t0, log));
}

/** Runs `fn` in a fresh scratch directory under `root` and removes it afterwards, also when `fn` throws. */
export async function withWorkDir<T>(root: string, fn: (work: string) => Promise<T>): Promise<T> {
  const work = mkdtempSync(join(root, 'engine-pregate-'));
  try {
    return await fn(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function runInWork(o: Options, work: string, started: Date, t0: number, log: (s: string) => void): Promise<number> {
  // Random enough that two runs on one Postgres server never share a database name.
  const tag = randomUUID().replace(/-/g, '').slice(0, 16);

  const mods: EvalsModules = {
    metrics: await import(join(o.evals, 'eval/runner/metrics.ts')),
    cache: await import(join(o.evals, 'eval/runner/longmemeval-cache.ts')),
  };
  const ollamaUpstream = o.ollamaUrl;
  const modelName = EMBED_MODEL.replace(/^ollama:/, '');
  // Read before the proxy starts: the cache and the baseline are keyed on the weights, not on the movable tag.
  const embedDigest = await ollamaModelDigest(ollamaUpstream, modelName);
  log(`${modelName} digest ${embedDigest}`);
  const cache = new mods.cache.EmbeddingCache(o.cache, `${EMBED_MODEL}@${embedDigest}:${EMBED_DIMS}`);
  const proxy = startEmbedProxy(ollamaUpstream, cache, modelName, embedDigest, EMBED_DIMS);
  o.ollamaUrl = proxy.url;

  const bytes = readFileSync(o.dataset);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const questions = stratifiedSample(JSON.parse(bytes.toString('utf8')) as Question[], o.perType, o.seed);
  log(`dataset sha256 ${sha256.slice(0, 16)}, ${questions.length} questions; rust addon ${o.addon ?? 'missing'}`);

  // Two connections: a drop or close at cleanup still gets one when a cancelled question holds the other.
  const admin = o.pgUrl ? new SQL(o.pgUrl, { max: 2 }) : null;
  let engines: EngineReport[] = [];
  const sample = { per_type: o.perType, seed: o.seed, questions: questions.length, dataset_sha256: sha256, matches_published_sha256: sha256 === LME_S_SHA256, embedding: EMBED_MODEL, embedding_digest: embedDigest, embedding_dimensions: EMBED_DIMS, top_k: TOP_K, page_names: PAGE_NAMES };
  const baselineFile = existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, 'utf8')) as BaselineFile) : undefined;
  const baselineRefused = baselineMismatch(baselineFile?.sample, sample);
  // Every gbrain call and question ends by this, so the report and the Rust check are written inside the step.
  const deadline = t0 + RUN_DEADLINE_MS;
  try {
    engines = await checkEngines(o.engines, async rep => {
      const kind = rep.engine;
      if (kind === 'postgres' && !admin) { rep.not_run_reason = 'no Postgres server (--pg-url)'; return; }
      if (kind === 'rust' && !o.addon) { rep.not_run_reason = 'the Rust addon is missing (build it with bun run rust:build)'; return; }
      if (performance.now() - t0 > RUN_BUDGET_MS) { rep.not_run_reason = `the run's ${RUN_BUDGET_MS / 60_000} min budget ran out before this engine started`; return; }
      try {
        log(`${kind}: gbrain init`);
        const b = await initBrain(kind, o, work, admin, tag, deadline);
        rep.ran = true;
        rep.init_path = b.init_path;
        rep.init = b.init;
        if (b.managed_storage) rep.managed_storage = b.managed_storage;
        if (b.init.status === 'pass') {
          log(`${kind}: import smoke`);
          rep.import_smoke = await importSmoke(b, work);
          log(`${kind}: verb cases over CLI and MCP`);
          rep.verbs = { cli: await conformance(b, work, 'cli'), mcp: await conformance(b, work, 'mcp') };
          log(`${kind}: LongMemEval-S retrieval`);
          // A second fresh init for retrieval, so the smoke and verb writes never reach the LongMemEval stores.
          const lmeBrain = await initBrain(kind, o, join(work, 'lme'), admin, `${tag}_lme`, deadline);
          if (lmeBrain.init.status !== 'pass') {
            rep.lme = { questions: questions.length, scored: 0, answered: 0, scoreable: questions.filter(q => !isAbs(q.question_id)).length, all_arms: 0, errors: questions.length, first_error: `init: ${lmeBrain.init.detail}`, degraded: {}, arms: {}, ms: 0, vs_baseline: {} };
          } else {
            const lme = await lmeRetrieval(lmeBrain, questions, admin, o, work, mods, log, lmeBudgetMs(performance.now() - t0));
            const { rows, ...rest } = lme;
            writeFileSync(join(o.out, `lme-rows-${kind}.json`), JSON.stringify(rows, null, 1));
            // A run with a failed or degraded question averages other questions than the baseline did, and a run with
            // other settings than the baseline's measures something else: neither gets a delta.
            const settings = engineSettings(sample, lmeBrain.config, proxy.dims());
            const refused = baselineMismatch(baselineFile?.sample, settings) ?? lmeIncomplete(lme);
            rep.lme = { ...rest, settings, ...(refused ? { baseline_refused: refused } : {}), vs_baseline: compareToBaseline(lme.arms, refused ? undefined : baselineFor(baselineFile, settings, kind)) };
          }
          if (lmeBrain.pgDatabase) await cleanup('drop the LongMemEval database', () => admin!.unsafe(`DROP DATABASE IF EXISTS "${lmeBrain.pgDatabase}" WITH (FORCE)`));
        }
      } finally {
        // initBrain names the databases from the tag; drop both even when an error skipped the drops above.
        if (kind === 'postgres' && admin) {
          for (const db of [`pregate_${tag}_pg`, `pregate_${tag}_lme_pg`, `pregate_${tag}_pg_snap`, `pregate_${tag}_lme_pg_snap`]) {
            const err = await cleanup(`drop ${db}`, () => admin.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`));
            if (err) log(`${kind}: cleanup: ${err}`);
          }
        }
      }
    }, log);
  } finally {
    if (admin) { const err = await cleanup('close the admin connection', () => admin.close({ timeout: 5 })); if (err) log(err); }
    proxy.stop();
  }
  const cacheRows = recordCacheRows(o.cache);

  const report = {
    schema: 'engine-pregate/1',
    started_at: started.toISOString(),
    gbrain: { version: readFileSync(join(REPO, 'VERSION'), 'utf8').trim(), commit: git(['rev-parse', 'HEAD']) },
    gbrain_evals: { commit: Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: o.evals }).stdout.toString().trim() || 'unknown', files: ['eval/runner/metrics.ts', 'eval/runner/longmemeval-cache.ts'] },
    addon: { present: !!o.addon, path: o.addon, target: detectAddonTarget() },
    embedding: { model: EMBED_MODEL, digest: embedDigest, dimensions: EMBED_DIMS, endpoint: `local Ollama at ${endpointLabel(ollamaUpstream)}`, cost: '$0 (local model, cached)', cache: { path: o.cache, ...cache.stats, sent_to_ollama: proxy.misses(), rows: cacheRows }, dimensions_seen: proxy.dims() },
    sample,
    baseline: { path: 'scripts/engine-pregate-baseline.json', comparable: baselineRefused === null, ...(baselineRefused ? { refused: baselineRefused } : {}) },
    engines,
    rust: rustStatus(engines),
    validation: assessEngines(engines, expectedRefusals, o.engines, sample.questions),
    ms: performance.now() - t0,
  };
  writeFileSync(join(o.out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(o.out, 'report.md'), renderMarkdown(report));
  // Only an engine that ran every question whole, with this run's settings, can become the baseline.
  const complete = baselineCandidates(engines, sample);
  if (o.writeBaseline && complete.length === 0) log('baseline not written: no engine ran every question whole, without an error or an early stop');
  if (o.writeBaseline && complete.length > 0) {
    const baseline = nextBaseline(baselineFile,
      { at: report.started_at, gbrain_version: report.gbrain.version, gbrain_commit: report.gbrain.commit },
      report.sample,
      Object.fromEntries(complete.map(e => [e.engine, e.lme!.arms])));
    writeFileSync(BASELINE, JSON.stringify(baseline, null, 2) + '\n');
  }
  log(`report: ${join(o.out, 'report.md')} (${(report.ms / 60000).toFixed(1)} min)`);
  if (report.rust.status === 'fail') log(`rust: FAIL: ${report.rust.expected ?? report.rust.detail}`);
  for (const problem of report.validation.problems) log(`FAIL: ${problem}`);
  return report.validation.problems.length ? 1 : 0;
}

if (import.meta.main) {
  main().then(code => process.exit(code), e => { console.error(e); process.exit(1); });
}
