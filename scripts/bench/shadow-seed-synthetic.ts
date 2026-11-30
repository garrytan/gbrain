#!/usr/bin/env bun
/**
 * Shadow-seed synthetic bench: seeds a Rust shadow store from a synthetic Postgres brain and measures the copy.
 *
 *   bun scripts/bench/shadow-seed-synthetic.ts --profile small|large --variant <name|a,b|all> \
 *     --transport direct|delay|pgbouncer [--seed 1] [--database-url <admin url>] [--keep] [--budget-minutes <n>]
 *
 * Synthetic data only: the fixture (`shadow-seed-synthetic-fixture.ts`) is generated here, with a skewed body-size
 * distribution, odd bytes in text, 1536-dimension embeddings and no real text. The fixture database is built once
 * per (profile, seed) and reused; it is the one resource this script leaves behind on purpose and names in `retained`.
 *
 * Variants (equal work: the same fixture, the same relations, 500-row store import calls unless the name says -bN):
 *   baseline          `runSeed`, the snapshot path, 500-row batches, one REPEATABLE READ transaction for the whole seed
 *   pieces-500|2k|5k|10k   `runPieceSeed` with fixed piece sizes of that many rows (the byte budget still applies)
 *   pieces-default    `runPieceSeed` with adaptive pieces and the default import calls (10000 rows, 16 MiB); -b500 passes 500 as the CLI does today
 *   pieces-10k-b2k|b10k    10K-row pieces with 2000- or 10000-row store import calls
 *
 * Transports: `direct`; `delay` (a TCP proxy that holds every chunk rtt/2 each way, default 70 ms round trip);
 * `pgbouncer` (transaction mode, in docker, named by the run id, prepared statements off).
 *
 * Output: ONE JSON document on stdout; progress lines go to stderr. A failed stage writes a redacted failure record
 * (stage, a safe cause code, retained resources, the private trace path) and exits nonzero; the raw error goes only to
 * the 0600 trace file. `--inject-driver-error-sentinel` is the self-test of that rule.
 *
 * Longest piece transaction is reported twice: from the client clock (BEGIN to commit, around each transaction) and from
 * the backend (`pg_stat_activity.xact_start` sampled every 250 ms on a direct connection: a lower bound within 250 ms).
 * Peak RSS is the kernel's VmHWM after a reset right before the seed; the Rust store runs in this process, so it counts.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import postgres from '#postgres';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { openRustStore, type RustStore, type SeedPlan } from '../../src/core/rust-engine/store.ts';
import { readKeysetRows } from '../../src/core/persistence/graduation-digest.ts';
import { rowDigest, sortKey } from '../../src/shadow/follow-digest.ts';
import { relationRead, runSeed, SeedBudgetError, type SeedTarget } from '../../src/shadow/seed.ts';
import { runPieceSeed, SeedStop, type PieceTarget } from '../../src/shadow/seed-pieces.ts';
import { createFixtureDatabase, fixtureDbName, loadFixture, PROFILES, probeFixture, urlForDatabase, withFixtureBuildLock, copiedRows, type Profile } from './shadow-seed-synthetic-fixture.ts';
import { startBackendSampler, startDelayProxy, startMemorySampler, startPgbouncer, type BackendSample, type MemorySample } from './shadow-seed-synthetic-net.ts';
import { claimRunDir, ownedDirAt, refusalOf, removeOwnedDir, resolveWorkDir, writeTrace, type Refusal } from './shadow-seed-run-dir.ts';

const BENCH_VERSION = 1;
const DEFAULT_ADMIN_URL = 'postgresql://postgres@127.0.0.1:5545/postgres';
const DEFAULT_RTT_MS = 70;
const SAFE_CODE = /^[A-Za-z0-9_]{1,40}$/;

type Transport = 'direct' | 'delay' | 'pgbouncer';
type Stage = 'args' | 'setup' | 'fixture' | 'transport' | 'primary' | 'store' | 'seed' | 'measure' | 'cleanup';

interface VariantSpec { mode: 'snapshot' | 'pieces'; pieceRows?: number; adaptive?: boolean; batchRows?: number; callRows?: number; callBytes?: number; about: string }

const VARIANTS: Record<string, VariantSpec> = {
  baseline: { mode: 'snapshot', batchRows: 500, about: 'runSeed, 500-row batches, one transaction' },
  'pieces-500': { mode: 'pieces', pieceRows: 500, batchRows: 500, about: 'pieces of 500 rows' },
  'pieces-2k': { mode: 'pieces', pieceRows: 2_000, batchRows: 500, about: 'pieces of 2000 rows' },
  'pieces-5k': { mode: 'pieces', pieceRows: 5_000, batchRows: 500, about: 'pieces of 5000 rows' },
  'pieces-10k': { mode: 'pieces', pieceRows: 10_000, batchRows: 500, about: 'pieces of 10000 rows' },
  'pieces-default': { mode: 'pieces', adaptive: true, about: 'adaptive pieces (start 2000, up to 10000) and the new default import calls (10000 rows, 16 MiB)' },
  'pieces-default-c64': { mode: 'pieces', adaptive: true, callBytes: 64 * 1024 * 1024, about: 'adaptive pieces, import calls of 10000 rows or 64 MiB' },
  'pieces-default-b500': { mode: 'pieces', adaptive: true, batchRows: 500, about: 'adaptive pieces with 500-row import calls (what the CLI passes today)' },
  'pieces-10k-b2k': { mode: 'pieces', pieceRows: 10_000, batchRows: 2_000, about: '10000-row pieces, 2000-row import calls' },
  'pieces-10k-b5k': { mode: 'pieces', pieceRows: 10_000, batchRows: 5_000, about: '10000-row pieces, 5000-row import calls' },
  'pieces-10k-b10k': { mode: 'pieces', pieceRows: 10_000, batchRows: 10_000, about: '10000-row pieces, 10000-row import calls' },
};

interface Args {
  profile: Profile['name']; variants: string[]; transport: Transport; seed: number; adminUrl: string; keep: boolean; rttMs: number;
  budgetMs: number | null; relations: string[] | null; rebuildFixture: boolean; setupOnly: boolean; out: string | null; workDir: string;
  addon: string | null; sentinel: boolean; runId: string; child: boolean;
}

/** Everything this script prints is also kept here, so the sentinel self-test can search it. */
const printed: string[] = [];
const log = (line: string): void => { printed.push(line); process.stderr.write(`${line}\n`); };

function fail(code: string): never {
  throw Object.assign(new Error(code), { code, stage: 'args' as Stage });
}

function flag(argv: string[], name: string, fallback: string | null): string | null {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : fallback;
}

function parseArgs(argv: string[]): Args {
  const profile = flag(argv, 'profile', 'small');
  if (profile !== 'small' && profile !== 'large') fail('bad_profile');
  const transport = flag(argv, 'transport', 'direct');
  if (transport !== 'direct' && transport !== 'delay' && transport !== 'pgbouncer') fail('bad_transport');
  const raw = flag(argv, 'variant', 'baseline')!;
  const variants = raw === 'all' ? Object.keys(VARIANTS) : raw.split(',');
  if (variants.some(v => !VARIANTS[v])) fail('bad_variant');
  const budget = flag(argv, 'budget-minutes', null);
  const runId = flag(argv, 'run-id', null) ?? `${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  if (!/^[a-z0-9-]{1,40}$/.test(runId)) fail('bad_run_id');
  return {
    profile, variants, transport, seed: Number(flag(argv, 'seed', '1')), adminUrl: flag(argv, 'database-url', null) ?? process.env.DATABASE_URL ?? DEFAULT_ADMIN_URL,
    keep: argv.includes('--keep'), rttMs: Number(flag(argv, 'rtt-ms', String(DEFAULT_RTT_MS))), budgetMs: budget === null ? null : Number(budget) * 60_000,
    relations: flag(argv, 'relations', null)?.split(',') ?? null, rebuildFixture: argv.includes('--rebuild-fixture'), setupOnly: argv.includes('--setup-only'),
    out: flag(argv, 'out', null), workDir: flag(argv, 'work-dir', '/var/tmp/seedbench/runs')!, addon: flag(argv, 'addon', null),
    sentinel: argv.includes('--inject-driver-error-sentinel'), runId, child: argv.includes('--child'),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Failure records: redacted, with the raw error only in a private trace file.

interface Retained { kind: string; name: string; note: string }
interface FailureRecord { ok: false; bench_version: number; run_id: string; stage: Stage; cause: string; refusal?: Refusal; retained: Retained[]; trace: string | null }

function safeCause(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && SAFE_CODE.test(code) ? code : 'unexpected_error';
}

// ---------------------------------------------------------------------------------------------------------------------
// Instrumentation of the primary engine and the store.

interface Timers { readMs: number; readCalls: number; importMs: number; importCalls: number; txMax: number; txCount: number; rows: number }
interface RelTime { rows: number; firstStart: number; lastEnd: number }

function instrumentEngine<T extends BrainEngine>(engine: T, acc: Timers, inject: ((sql: string) => void) | null): T {
  return new Proxy(engine, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === 'executeRaw') {
        return async (sql: string, ...rest: unknown[]) => {
          inject?.(sql);
          const t = performance.now();
          try { return await (value as (...a: unknown[]) => Promise<unknown>).call(target, sql, ...rest); } finally { acc.readMs += performance.now() - t; acc.readCalls += 1; }
        };
      }
      if (prop === 'transaction') {
        return async (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => {
          const t = performance.now();
          try { return await (value as (...a: unknown[]) => Promise<unknown>).call(target, (tx: BrainEngine) => fn(instrumentEngine(tx, acc, inject)), opts); } finally {
            acc.txMax = Math.max(acc.txMax, performance.now() - t); acc.txCount += 1;
          }
        };
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function instrumentStore<T extends SeedTarget>(store: T, acc: Timers, rels: Map<string, RelTime>, only: Set<string> | null): T {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === 'seedPlan' && only) {
        return async (): Promise<SeedPlan> => { const plan = await target.seedPlan(); return { ...plan, relations: plan.relations.filter(r => only.has(r.relation)) }; };
      }
      if (prop === 'importRelation') {
        return async (seedId: string, relation: string, rows: unknown[], digests?: unknown) => {
          const t = performance.now();
          try { return await (value as (...a: unknown[]) => Promise<unknown>).call(target, seedId, relation, rows, digests); } finally {
            const end = performance.now();
            acc.importMs += end - t; acc.importCalls += 1; acc.rows += rows.length;
            const r = rels.get(relation) ?? { rows: 0, firstStart: t, lastEnd: end };
            r.rows += rows.length; r.lastEnd = end; rels.set(relation, r);
          }
        };
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** A primary engine whose first keyset read fails with a message that carries `sentinel` (driver error text can). */
function sentinelInjector(sentinel: string): (sql: string) => void {
  let thrown = false;
  return sql => {
    if (thrown || !/ORDER BY/.test(sql) || !/LIMIT/.test(sql) || !/"pages"|"content_chunks"|"links"/.test(sql)) return;
    thrown = true;
    throw new Error(`connection failed: postgresql://bench:${sentinel}@10.9.8.7:5432/brain password=${sentinel}`);
  };
}

function storeBytes(dir: string): { allocated: number; apparent: number } {
  let allocated = 0;
  let apparent = 0;
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const st = lstatSync(join(d, name));
      if (st.isDirectory()) walk(join(d, name));
      else { allocated += st.blocks * 512; apparent += st.size; }
    }
  };
  if (existsSync(dir)) walk(dir);
  return { allocated, apparent };
}

// ---------------------------------------------------------------------------------------------------------------------
// One variant run.

interface RunContext { a: Args; stage: Stage; variant: string; spec: VariantSpec; fixtureUrl: string; cleanups: Array<() => Promise<void>>; retained: Retained[] }

async function ensureFixture(c: RunContext): Promise<Profile> {
  const p = PROFILES[c.a.profile];
  const name = fixtureDbName(p.name, c.a.seed);
  const url = urlForDatabase(c.a.adminUrl, name);
  const probeNow = async (): Promise<boolean> => {
    if (c.a.rebuildFixture) return false;
    const probe = await probeFixture(url);
    // A read that failed for any reason but "no such database" or "no meta" says nothing about the fixture: never rebuild on it.
    if (probe.state === 'unreadable') throw Object.assign(new Error(`fixture_unreadable:${probe.code}`), { code: 'fixture_unreadable' });
    return probe.state === 'ready';
  };
  if (!(await probeNow())) {
    // One builder per fixture: the meta row appears only after loading and indexing, so a second builder that saw no meta
    // would drop the database the first one is filling. It stops instead, and the holder re-checks under the lock.
    await withFixtureBuildLock(c.a.adminUrl, name, async () => {
      if (await probeNow()) return;
      const admin = postgres(c.a.adminUrl, { max: 1, onnotice: () => undefined, prepare: false });
      try { await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await admin.end(); }
      log(`building fixture ${name} (profile ${p.name}, ${copiedRows(p)} copied rows); this runs once and the database is kept`);
      const built = await createFixtureDatabase(c.a.adminUrl, name);
      await loadFixture(built, p, c.a.seed, log);
    });
  }
  c.retained.push({ kind: 'postgres_database', name, note: 'synthetic fixture, kept on purpose; DROP DATABASE to remove' });
  return p;
}

async function startTransport(c: RunContext): Promise<string> {
  const direct = new URL(c.fixtureUrl);
  if (c.a.transport === 'direct') return c.fixtureUrl;
  const target = { host: direct.hostname, port: Number(direct.port || 5432) };
  const via = new URL(c.fixtureUrl);
  via.hostname = '127.0.0.1';
  if (c.a.transport === 'delay') {
    const proxy = await startDelayProxy(target, c.a.rttMs);
    c.cleanups.push(() => proxy.close());
    via.port = String(proxy.port);
    return via.toString();
  }
  const bouncer = await startPgbouncer(c.a.runId, { ...target, user: decodeURIComponent(direct.username || 'postgres') });
  c.retained.push({ kind: 'docker_container', name: bouncer.container, note: 'pgbouncer; removed at cleanup' });
  c.cleanups.push(async () => {
    const r = await bouncer.stop();
    if (r.removed) c.retained.splice(c.retained.findIndex(x => x.name === bouncer.container), 1);
  });
  via.port = String(bouncer.port);
  via.searchParams.set('prepare', 'false');
  process.env.GBRAIN_PREPARE = 'false';
  return via.toString();
}

async function digestMicro(engine: BrainEngine): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [relation, key] of [['pages', ['id']], ['content_chunks', ['id']]] as const) {
    const rows = await engine.transaction(async tx => {
      const read = await relationRead(tx, relation, key);
      return { read, rows: await readKeysetRows(tx, read, null, 5_000) };
    }, { readOnly: true });
    const t = performance.now();
    for (const r of rows.rows) { sortKey(rows.read.key, r.key); rowDigest(r.values); }
    out[`${relation}_us_per_row`] = Math.round(((performance.now() - t) * 1000) / Math.max(1, rows.rows.length) * 10) / 10;
  }
  return out;
}

interface SeedOutcome { capped: boolean; pieces: { count: number; longest_ms: number } | null; events: { count: number; longest_read_ms: number; byte_budget_cuts: number; max_piece_rows: number; rows_of_longest_read: number } }

async function seedOnce(c: RunContext, engine: BrainEngine, target: PieceTarget, dir: string, storePath: string): Promise<SeedOutcome> {
  const { spec, a } = c;
  const outcome: SeedOutcome = { capped: false, pieces: null, events: { count: 0, longest_read_ms: 0, byte_budget_cuts: 0, max_piece_rows: 0, rows_of_longest_read: 0 } };
  try {
    if (spec.mode === 'snapshot') {
      await runSeed(engine, target, { primaryEngine: 'postgres', batchRows: spec.batchRows ?? 500, budgetMs: a.budgetMs });
      return outcome;
    }
    const { record } = await runPieceSeed(engine, target, {
      dir, storePath, brain: `bench-${a.runId}`, primaryEngine: 'postgres', addonBuild: 'bench', ...(spec.batchRows === undefined ? {} : { batchRows: spec.batchRows }), budgetMs: a.budgetMs,
      ...(spec.adaptive ? {} : { pieceStartRows: spec.pieceRows, pieceMaxRows: spec.pieceRows }),
      ...(spec.callRows === undefined ? {} : { importCallRows: spec.callRows }), ...(spec.callBytes === undefined ? {} : { importCallBytes: spec.callBytes }),
      onEvent: ev => {
        if (ev.kind !== 'piece') return;
        outcome.events.count += 1;
        if ((ev.ms ?? 0) > outcome.events.longest_read_ms) outcome.events.rows_of_longest_read = ev.rows ?? 0;
        outcome.events.longest_read_ms = Math.max(outcome.events.longest_read_ms, ev.ms ?? 0);
        outcome.events.max_piece_rows = Math.max(outcome.events.max_piece_rows, ev.rows ?? 0);
        if (ev.detail === 'byte_budget') outcome.events.byte_budget_cuts += 1;
      },
    });
    outcome.pieces = { count: record.copy.pieces, longest_ms: record.copy.longest_piece_ms };
  } catch (e) {
    if (e instanceof SeedBudgetError || (e instanceof SeedStop && e.code === 'seed_budget')) { outcome.capped = true; return outcome; }
    throw e;
  }
  return outcome;
}

const r1 = (n: number): number => Math.round(n * 10) / 10;

const runDirOf = (a: Args, variant: string): string => join(a.workDir, `${a.runId}-${variant}`);

/** Created exclusively before its cleanup is registered: a run never removes a directory it did not create. A run directory that exists is refused before the fixture is touched. */
function claimVariantDir(c: RunContext): void {
  // The work directory is resolved to its real path first, and the run directory is created under it. Its identity is taken at once, so the cleanup removes it only while it is still that directory.
  c.a.workDir = resolveWorkDir(c.a.workDir);
  const runDir = runDirOf(c.a, c.variant);
  claimRunDir(runDir);
  const owned = ownedDirAt(runDir, c.a.workDir);
  if (!owned) throw Object.assign(new Error(`${runDir} was replaced right after it was made; nothing was removed`), { code: 'unsafe_dir' });
  c.cleanups.push(async () => {
    if (c.a.keep) { c.retained.push({ kind: 'directory', name: runDir, note: 'store and progress, kept by --keep' }); return; }
    const out = removeOwnedDir(owned);
    if (out.refused) c.retained.push({ kind: 'directory', name: runDir, note: `not removed (${out.refused}): it is no longer the directory this run made, or it cannot be checked, so it was left as it is` });
  });
}

async function runVariant(c: RunContext): Promise<Record<string, unknown>> {
  const { a, spec } = c;
  const runDir = runDirOf(a, c.variant);
  const storePath = join(runDir, 'store');
  c.stage = 'transport';
  const url = await startTransport(c);
  const sampler = await startBackendSampler(c.fixtureUrl, new URL(c.fixtureUrl).pathname.slice(1));
  let backend: BackendSample | null = null;
  c.cleanups.push(async () => { backend ??= await sampler.stop(); });
  c.stage = 'primary';
  const primary = new PostgresEngine();
  await primary.connect({ database_url: url, poolSize: 4 });
  c.cleanups.push(() => primary.disconnect());
  c.stage = 'store';
  const addonPath = a.addon ?? resolve(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${detectAddonTarget() ?? 'unsupported'}.node`);
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } });
  const store: RustStore = await openRustStore(addon, storePath);
  c.cleanups.push(() => store.close());
  const acc: Timers = { readMs: 0, readCalls: 0, importMs: 0, importCalls: 0, txMax: 0, txCount: 0, rows: 0 };
  const rels = new Map<string, RelTime>();
  const sentinel = a.sentinel ? `SENTINEL-${randomBytes(6).toString('hex')}` : null;
  const engine = instrumentEngine(primary as BrainEngine, acc, sentinel ? sentinelInjector(sentinel) : null);
  const only = a.relations ? new Set(a.relations) : null;
  const wrapped = instrumentStore(store as unknown as PieceTarget, acc, rels, only);
  c.stage = 'seed';
  const mem = startMemorySampler();
  const t0 = performance.now();
  let outcome: SeedOutcome;
  let memory!: MemorySample;
  try { outcome = await seedOnce(c, engine, wrapped, join(runDir, 'shadow'), storePath); } finally { memory = mem.stop(); }
  const seconds = (performance.now() - t0) / 1000;
  c.stage = 'measure';
  backend = await sampler.stop();
  const disk = storeBytes(storePath);
  const micro = await digestMicro(primary as BrainEngine);
  const rows = acc.rows;
  return {
    ok: true, bench_version: BENCH_VERSION, run_id: a.runId, variant: c.variant, about: spec.about, profile: a.profile, transport: a.transport,
    rtt_ms: a.transport === 'delay' ? a.rttMs : null, seed: a.seed, capped: outcome.capped, budget_minutes: a.budgetMs === null ? null : a.budgetMs / 60_000,
    config: { mode: spec.mode, piece_rows: spec.adaptive ? 'adaptive' : (spec.pieceRows ?? null), import_batch_rows: spec.batchRows ?? 'default', import_call_bytes: spec.callBytes ?? 'default', relations: a.relations },
    rows, seconds: r1(seconds), rows_per_min: Math.round(rows / (seconds / 60)),
    stages: {
      primary_read_s: r1(acc.readMs / 1000), primary_statements: acc.readCalls, store_import_s: r1(acc.importMs / 1000), store_import_calls: acc.importCalls,
      other_s: r1(seconds - acc.readMs / 1000 - acc.importMs / 1000), digest_us_per_row: micro,
      note: 'primary_read_s and store_import_s are cumulative; other_s covers shaping, digests, fsynced checkpoints and counts.',
    },
    longest_tx: { client_ms: Math.round(acc.txMax), backend_ms: backend.longest_ms, transactions: acc.txCount, backend_sampler: backend },
    pieces: outcome.pieces, piece_events: outcome.events,
    memory, store: { allocated_bytes: disk.allocated, apparent_bytes: disk.apparent },
    per_relation: Object.fromEntries([...rels].map(([k, v]) => [k, { rows: v.rows, seconds: r1((v.lastEnd - v.firstStart) / 1000) }])),
    sentinel: sentinel ? { injected: true } : null,
    retained: c.retained,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Orchestration

async function runCleanups(c: RunContext): Promise<string[]> {
  const left: string[] = [];
  for (const fn of c.cleanups.reverse()) {
    try { await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('cleanup_timeout')), 90_000))]); } catch { left.push('a cleanup step did not finish; see retained'); }
  }
  return left;
}

async function runOne(a: Args, variant: string): Promise<Record<string, unknown>> {
  const c: RunContext = { a, stage: 'fixture', variant, spec: VARIANTS[variant]!, fixtureUrl: '', cleanups: [], retained: [] };
  try {
    if (!a.setupOnly) claimVariantDir(c);
    await ensureFixture(c);
    c.fixtureUrl = urlForDatabase(a.adminUrl, fixtureDbName(a.profile, a.seed));
    if (a.setupOnly) return { ok: true, bench_version: BENCH_VERSION, run_id: a.runId, setup_only: true, retained: c.retained };
    return await runVariant(c);
  } catch (e) {
    const refusal = refusalOf(e, a.runId);
    const trace = refusal ? null : writeTrace(a.workDir, a.runId, c.stage, e);
    const rec: FailureRecord = { ok: false, bench_version: BENCH_VERSION, run_id: a.runId, stage: c.stage, cause: safeCause(e), ...(refusal ? { refusal } : {}), retained: c.retained, trace };
    if (trace) rec.retained.push({ kind: 'file', name: trace, note: 'private trace (0600), holds the raw error' });
    return rec as unknown as Record<string, unknown>;
  } finally {
    c.stage = 'cleanup';
    const left = await runCleanups(c);
    for (const l of left) log(l);
  }
}

/** Runs each variant in its own process (a clean RSS peak each time) and merges the JSON they print. */
async function runChildren(a: Args, argv: string[]): Promise<Array<Record<string, unknown>>> {
  const results: Array<Record<string, unknown>> = [];
  for (const variant of a.variants) {
    const args = argv.filter((x, i) => !(x === '--variant' || argv[i - 1] === '--variant' || x === '--out' || argv[i - 1] === '--out' || x === '--run-id' || argv[i - 1] === '--run-id'));
    const out = await new Promise<string>(res => {
      const child = spawn(process.execPath, [process.argv[1]!, ...args, '--variant', variant, '--run-id', `${a.runId}-${variant}`.slice(0, 40), '--child'], { stdio: ['ignore', 'pipe', 'inherit'] });
      let text = '';
      child.stdout.on('data', d => { text += String(d); });
      child.on('close', () => res(text));
    });
    try { results.push(JSON.parse(out) as Record<string, unknown>); } catch { results.push({ ok: false, variant, cause: 'child_output_unparseable', stage: 'seed' }); }
  }
  return results;
}

function leaked(a: Args, sentinelTexts: string[], results: Array<Record<string, unknown>>): Record<string, unknown> {
  const hay = [...printed, JSON.stringify(results)].join('\n');
  const marker = /SENTINEL-[0-9a-f]{12}/;
  const trace = results[0]?.trace;
  const inTrace = typeof trace === 'string' && existsSync(trace) ? marker.test(readFileSync(trace, 'utf8')) : false;
  return { check: 'driver_error_sentinel', leaked_in_output: marker.test(hay), present_in_private_trace: inTrace, cause: results[0]?.cause ?? null, stage: results[0]?.stage ?? null, ok: !marker.test(hay) && inTrace, scanned_lines: printed.length + sentinelTexts.length, run_id: a.runId };
}

async function main(): Promise<number> {
  let a: Args;
  try { a = parseArgs(process.argv.slice(2)); } catch (e) {
    process.stdout.write(`${JSON.stringify({ ok: false, bench_version: BENCH_VERSION, stage: 'args', cause: safeCause(e), retained: [], trace: null })}\n`);
    return 2;
  }
  const results = a.variants.length > 1 && !a.child ? await runChildren(a, process.argv.slice(2)) : [await runOne(a, a.variants[0]!)];
  const doc = a.sentinel ? leaked(a, [], results) : results.length === 1 ? results[0]! : { ok: results.every(r => r.ok === true), bench_version: BENCH_VERSION, run_id: a.runId, results };
  const text = `${JSON.stringify(doc)}\n`;
  if (a.out) writeFileSync(a.out, text);
  process.stdout.write(text);
  return doc.ok === true ? 0 : 1;
}

process.exitCode = await main();
