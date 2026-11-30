#!/usr/bin/env bun
/**
 * Shadow-seed time-to-coverage bench: seed, `start --yes`, the serving owner's first full reconcile, valid coverage, with a
 * synthetic writer running the whole time (plan "Bench", decision 9).
 *
 *   bun scripts/bench/shadow-seed-coverage.ts --profile small|large [--mode coverage|refusal|sentinel] [--seed 1]
 *     [--writes-per-sec 20] [--writer-until coverage|start] [--budget-minutes 120] [--seed-budget-minutes 30] [--database-url <admin url>] [--keep] [--out <file>]
 *
 * Modes:
 *   coverage  (default) copies the fixture database, runs the real CLI `engine shadow seed` and `start --plan` / `start --yes`
 *             as child processes, then serves the brain from this process (`createEngine`, so the follower and the
 *             reconciler run as they do in a serving owner) and waits for valid coverage with no open obligation. The writer
 *             runs from before the first seed call to that point: through a plain engine until `start --yes`, through the
 *             shadow-wrapped engine after it. Supported writes only: inserts, updates, deletes (a tail of the largest ids
 *             included), natural-key collisions (a page deleted and written again), a moved link, a re-chunked page.
 *   refusal   small profile, never part of a timed run: a source deleted after the seed must make `reconcile` refuse with a
 *             sanitized error that carries no row value.
 *   sentinel  no database: a driver error that carries a sentinel string, thrown in a primary read and in the store call
 *             of a reconcile pass, must reach neither the pass record, the printed pass, nor this script's output.
 *
 * Output: ONE JSON document on stdout (progress on stderr). A failed stage writes a redacted record (stage, safe cause,
 * retained resources, private trace path) and exits nonzero. The run database and the home directory are removed unless
 * `--keep`; whatever stays is named in `retained`. The time cap is reported as `capped`, never as a pass.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import postgres from '#postgres';
import { createEngine } from '../../src/core/engine-factory.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import type { EngineConfig } from '../../src/core/types.ts';
import { buildFollowStatus, readPasses, passesPath, type PassRecord } from '../../src/shadow/follow-status.ts';
import { safePass } from '../../src/shadow/pass-error.ts';
import { Reconciler } from '../../src/shadow/reconcile.ts';
import { readSeedRecord } from '../../src/shadow/seed.ts';
import { readShadowState, shadowBrainKey, shadowDirFor } from '../../src/shadow/state.ts';
import { coverageFromStatus, type Coverage } from './shadow-seed-coverage-gate.ts';
import { claimRunOwner, createOwnedDir, ownedDirAt, refusalOf, removeOwnedDir, resolveWorkDir, scanWorkersOfHome, writeTrace, type OwnedDir } from './shadow-seed-run-dir.ts';
import { fixtureDbName, urlForDatabase } from './shadow-seed-synthetic-fixture.ts';

const BENCH_VERSION = 1;
const DEFAULT_ADMIN_URL = 'postgresql://postgres@127.0.0.1:5545/postgres';
const SAFE_CODE = /^[A-Za-z0-9_]{1,40}$/;
const CLI = resolve(import.meta.dir, '..', '..', 'src', 'cli.ts');
const ADDON = resolve(import.meta.dir, '..', '..', 'rust', 'target', 'addon', 'gbrain_engine.linux-x64-glibc.node');
const SOURCE = 'default';

type Mode = 'coverage' | 'refusal' | 'sentinel';
type Stage = 'args' | 'setup' | 'writer' | 'seed' | 'start' | 'serve' | 'coverage' | 'refusal' | 'sentinel' | 'cleanup';
interface Args { profile: 'small' | 'large'; mode: Mode; seed: number; adminUrl: string; writesPerSec: number; budgetMs: number; seedBudgetMinutes: number; writerUntil: 'coverage' | 'start'; resumeHome: string | null; resumeDatabase: string | null; keep: boolean; out: string | null; workDir: string; runId: string }
interface Retained { kind: string; name: string; note: string }

const printed: string[] = [];
const log = (line: string): void => { printed.push(line); process.stderr.write(`${line}\n`); };
const fail = (code: string): never => { throw Object.assign(new Error(code), { code, stage: 'args' as Stage }); };
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const r1 = (n: number): number => Math.round(n * 10) / 10;

function flag(argv: string[], name: string, fallback: string | null): string | null {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : fallback;
}

function parseArgs(argv: string[]): Args {
  const profile = flag(argv, 'profile', 'small');
  if (profile !== 'small' && profile !== 'large') fail('bad_profile');
  const mode = flag(argv, 'mode', 'coverage');
  if (mode !== 'coverage' && mode !== 'refusal' && mode !== 'sentinel') fail('bad_mode');
  const runId = flag(argv, 'run-id', null) ?? `${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  if (!/^[a-z0-9-]{1,40}$/.test(runId)) fail('bad_run_id');
  const writerUntil = flag(argv, 'writer-until', 'coverage');
  if (writerUntil !== 'coverage' && writerUntil !== 'start') fail('bad_writer_until');
  const rh = flag(argv, 'resume-home', null); const rd = flag(argv, 'resume-database', null);
  if ((rh === null) !== (rd === null) || (rd !== null && !/^gbrain_seedbench_cov_[a-z0-9_]{1,40}$/.test(rd))) fail('bad_resume');
  return {
    profile: profile as Args['profile'], mode: mode as Mode, seed: Number(flag(argv, 'seed', '1')),
    adminUrl: flag(argv, 'database-url', null) ?? process.env.DATABASE_URL ?? DEFAULT_ADMIN_URL, writesPerSec: Number(flag(argv, 'writes-per-sec', '20')),
    budgetMs: Number(flag(argv, 'budget-minutes', '120')) * 60_000, seedBudgetMinutes: Number(flag(argv, 'seed-budget-minutes', '30')), writerUntil: writerUntil as Args['writerUntil'], resumeHome: flag(argv, 'resume-home', null), resumeDatabase: flag(argv, 'resume-database', null), keep: argv.includes('--keep'), out: flag(argv, 'out', null),
    workDir: flag(argv, 'work-dir', '/var/tmp/seedbench/runs')!, runId,
  };
}

const safeCause = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && SAFE_CODE.test(code) ? code : 'unexpected_error';
};

// ---------------------------------------------------------------------------------------------------------------------
// Processes: the CLI as a child, and RSS of every process that belongs to this run's home.

interface CliRun { code: number; stdout: string; stderr: string; seconds: number; peakRssBytes: number }

function procRss(pid: number): { rss: number; hwm: number } | null {
  try {
    const s = readFileSync(`/proc/${pid}/status`, 'utf8');
    // Fixed field names, read by line prefix (no regular expression built from text).
    const kb = (k: string): number => Number(/^\s*(\d+) kB/.exec(s.split('\n').find((l) => l.startsWith(`${k}:`))?.slice(k.length + 1) ?? '')?.[1] ?? 0) * 1024;
    return { rss: kb('VmRSS'), hwm: kb('VmHWM') };
  } catch { return null; }
}

/** Pids whose command line names `needle` (the run's home directory): the CLI children and the follow child. */
function pidsMatching(needle: string): number[] {
  const out: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try { if (readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(needle)) out.push(Number(name)); } catch { /* gone */ }
  }
  return out;
}

function runCli(home: string, args: string[], env: Record<string, string>): Promise<CliRun> {
  return new Promise((resolveRun, reject) => {
    const t0 = performance.now();
    // DATABASE_URL and GBRAIN_DATABASE_URL override the config file, which names the clone: they must not reach the child.
    const inherited = { ...process.env };
    delete inherited.DATABASE_URL;
    delete inherited.GBRAIN_DATABASE_URL;
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...inherited, GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: ADDON, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let peak = 0;
    child.stdout.on('data', d => { stdout += String(d); });
    child.stderr.on('data', d => { stderr += String(d); });
    const timer = setInterval(() => { const m = procRss(child.pid!); if (m) peak = Math.max(peak, m.hwm); }, 200);
    child.on('error', reject);
    child.on('close', code => { clearInterval(timer); resolveRun({ code: code ?? -1, stdout, stderr, seconds: r1((performance.now() - t0) / 1000), peakRssBytes: peak }); });
  });
}

/** Bytes the store directory occupies: allocated (`st_blocks x 512`) and apparent (`st_size`). */
function storeBytes(dir: string): { allocated_bytes: number; apparent_bytes: number } {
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
  return { allocated_bytes: allocated, apparent_bytes: apparent };
}

// ---------------------------------------------------------------------------------------------------------------------
// The synthetic writer.

interface Writer { stop(): Promise<WriterResult>; swap(engine: BrainEngine): void; setPhase(name: string): void }
interface WriterResult { rate_per_s: number; ops: number; errors: number; late_ops: number; p50_ms: number; p99_ms: number; by_op: Record<string, number>; by_phase: Record<string, { ops: number; p50_ms: number; p99_ms: number }>; first_errors: string[] }

const pct = (xs: number[], q: number): number => (xs.length ? r1([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))]!) : 0);

function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

interface Targets { slugs: string[]; tail: string[]; links: Array<{ from: string; to: string; type: string; source: string }> }

async function loadTargets(sql: ReturnType<typeof postgres>, tailRows: number): Promise<Targets> {
  const stride = Number((await sql`SELECT greatest(1, count(*) / 4000)::int AS n FROM pages WHERE source_id = ${SOURCE}`)[0]!.n);
  const slugs = (await sql`SELECT slug FROM pages WHERE source_id = ${SOURCE} AND id % ${stride} = 0 ORDER BY id LIMIT 4000`).map(r => String(r.slug));
  const tail = (await sql`SELECT slug FROM pages WHERE source_id = ${SOURCE} ORDER BY id DESC LIMIT ${tailRows}`).map(r => String(r.slug));
  const links = (await sql`
    SELECT f.slug AS from_slug, t.slug AS to_slug, l.link_type, l.link_source FROM links l
    JOIN pages f ON f.id = l.from_page_id AND f.source_id = ${SOURCE} JOIN pages t ON t.id = l.to_page_id AND t.source_id = ${SOURCE}
    WHERE l.link_source IS NOT NULL AND l.id % 997 = 0 LIMIT 2000`).map(r => ({ from: String(r.from_slug), to: String(r.to_slug), type: String(r.link_type), source: String(r.link_source) }));
  return { slugs, tail, links };
}

const body = (rnd: () => number, n: number): string => {
  let out = '';
  while (out.length < n) out += `w${Math.floor(rnd() * 5000)} `;
  return out;
};

function startWriter(first: BrainEngine, targets: Targets, ratePerS: number, seed: number): Writer {
  let engine = first;
  let phase = 'seed';
  let stopping = false;
  const rnd = prng(seed);
  const latencies: number[] = [];
  const phases = new Map<string, number[]>();
  const byOp: Record<string, number> = {};
  const firstErrors: string[] = [];
  let errors = 0;
  let late = 0;
  let counter = 0;
  const gone = new Set<string>();
  const tail = [...targets.tail];
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const live = (): string => { for (let i = 0; i < 20; i++) { const s = pick(targets.slugs); if (!gone.has(s)) return s; } return targets.slugs[0]!; };
  const page = (title: string, n: number) => ({ type: 'note' as const, title, compiled_truth: body(rnd, n), timeline: '' });
  const ops: Array<[string, number, () => Promise<void>]> = [
    ['insert', 25, async () => {
      const slug = `bench-writer/n${++counter}-${Math.floor(rnd() * 1e6)}`;
      await engine.putPage(slug, page(`Writer page ${counter}`, 400 + Math.floor(rnd() * 2400)));
      await engine.addTag(slug, 'writer-tag');
      await engine.addLink(slug, live(), 'writer link', 'mentions', 'manual'); // gbrain-allow-direct-insert: synthetic bench writer on a throwaway bench database
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: body(rnd, 600), chunk_source: 'compiled_truth' }]);
    }],
    ['update', 25, async () => { const s = live(); await engine.putPage(s, page(`Updated ${s}`, 300 + Math.floor(rnd() * 3000))); }],
    ['delete', 6, async () => { const s = live(); gone.add(s); await engine.deletePage(s); }],
    ['delete_tail', 4, async () => { const s = tail.shift(); if (s) { gone.add(s); await engine.deletePage(s); } }],
    ['collision', 8, async () => { const s = live(); await engine.deletePage(s); await engine.putPage(s, page(`Reborn ${s}`, 500)); }],
    ['move_link', 12, async () => {
      const l = pick(targets.links);
      if (gone.has(l.from) || gone.has(l.to)) return;
      await engine.removeLink(l.from, l.to, l.type, l.source);
      await engine.addLink(l.from, live(), 'moved', l.type, l.source); // gbrain-allow-direct-insert: synthetic bench writer on a throwaway bench database
    }],
    ['rechunk', 12, async () => {
      const s = live();
      const n = 1 + Math.floor(rnd() * 3);
      await engine.upsertChunks(s, Array.from({ length: n }, (_, i) => ({ chunk_index: i, chunk_text: body(rnd, 500 + i * 50), chunk_source: 'compiled_truth' as const })));
    }],
    ['timeline', 8, async () => { await engine.addTimelineEntry(live(), { date: '2026-03-0' + (1 + Math.floor(rnd() * 8)), source: 'writer', summary: body(rnd, 60) }); }], // gbrain-allow-direct-insert: synthetic bench writer on a throwaway bench database
  ];
  const total = ops.reduce((n, o) => n + o[1], 0);
  const choose = (): [string, () => Promise<void>] => { let x = rnd() * total; for (const [n, w, f] of ops) { x -= w; if (x < 0) return [n, f]; } return [ops[0]![0], ops[0]![2]]; };
  const started = performance.now();
  const interval = 1000 / ratePerS;
  const loop = (async () => {
    for (let i = 0; !stopping; i++) {
      const due = started + i * interval;
      const wait = due - performance.now();
      if (wait > 0) await sleep(wait); else late++;
      const [name, run] = choose();
      const t = performance.now();
      try { await run(); byOp[name] = (byOp[name] ?? 0) + 1; } catch (e) { errors++; if (firstErrors.length < 5) firstErrors.push(`${name}:${safeCause(e)}`); }
      const ms = performance.now() - t;
      latencies.push(ms);
      const p = phases.get(phase) ?? []; p.push(ms); phases.set(phase, p);
    }
  })();
  return {
    swap(next) { engine = next; },
    setPhase(name) { phase = name; },
    async stop() {
      stopping = true;
      await loop;
      const secs = (performance.now() - started) / 1000;
      return {
        rate_per_s: r1(latencies.length / secs), ops: latencies.length, errors, late_ops: late, p50_ms: pct(latencies, 0.5), p99_ms: pct(latencies, 0.99), by_op: byOp,
        by_phase: Object.fromEntries([...phases].map(([k, v]) => [k, { ops: v.length, p50_ms: pct(v, 0.5), p99_ms: pct(v, 0.99) }])), first_errors: firstErrors,
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The run: a copy of the fixture database, a home with a config, and the cleanup list.

interface Run { a: Args; cleanups: Array<() => Promise<void>>; retained: Retained[]; stage: Stage; uncheckedOtherUser?: number }

async function createRunDatabase(r: Run): Promise<{ url: string; name: string }> {
  const fixture = fixtureDbName(r.a.profile, r.a.seed);
  const name = `gbrain_seedbench_cov_${r.a.runId.replace(/-/g, '_')}`;
  const admin = postgres(r.a.adminUrl, { max: 1 });
  try {
    // Ownership comes before the clone: a run another run owns is refused before it creates anything, and the release is registered
    // first so it runs after every other cleanup. The drop is registered only once this run created the database: a name that
    // already exists belongs to another run.
    r.cleanups.unshift(claimRunOwner(r.a.workDir, name));
    await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${fixture}"`);
    r.cleanups.push(async () => {
      const a = postgres(r.a.adminUrl, { max: 1 });
      try {
        if (r.a.keep) { r.retained.push({ kind: 'database', name, note: 'kept by --keep' }); return; }
        await a.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally { await a.end({ timeout: 5 }); }
    });
  } finally { await admin.end({ timeout: 5 }); }
  return { url: urlForDatabase(r.a.adminUrl, name), name };
}

/**
 * The cleanup of a directory this run made: kept by --keep, or removed only while it is still the directory that was made
 * (same device and inode, not a link, real path inside the real work directory). Otherwise it is left as it is and named in `retained`.
 */
function cleanupOwnedDir(r: Run, owned: OwnedDir, keptNote: string): () => Promise<void> {
  return async () => {
    if (r.a.keep) { r.retained.push({ kind: 'directory', name: owned.path, note: keptNote }); return; }
    const out = removeOwnedDir(owned);
    if (out.refused) r.retained.push({ kind: 'directory', name: owned.path, note: `not removed (${out.refused}): it is no longer the directory this run made, or it cannot be checked, so it was left as it is` });
  };
}

function makeHome(r: Run, url: string): { home: string; config: EngineConfig; dir: string } {
  // The work directory was resolved to its real path before the owner lock was taken, and the home is made under it and never resolved again: a link that is
  // retargeted, or a home swapped for a link, while a child runs cannot change which directory GBRAIN_HOME names or which one the cleanup removes.
  const owned = createOwnedDir(r.a.workDir, `cov-${r.a.runId}-`);
  const home = owned.path;
  r.cleanups.push(cleanupOwnedDir(r, owned, 'home, store and shadow files, kept by --keep'));
  mkdirSync(join(home, '.gbrain'), { recursive: true, mode: 0o700 });
  const config: EngineConfig = { engine: 'postgres', database_url: url };
  writeFileSync(join(home, '.gbrain', 'config.json'), `${JSON.stringify(config)}\n`, { mode: 0o600 });
  process.env.GBRAIN_HOME = home;
  process.env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
  return { home, config, dir: shadowDirFor(shadowBrainKey(config)!) };
}

/** The relation a primary read in flight names (the reconcile walk reads `... AS "k0" ... FROM "<relation>" AS t ... LIMIT`). */
function startWalkSampler(adminUrl: string, database: string, marks: Array<{ relation: string; at_s: number }>, t0: number): () => Promise<void> {
  const sql = postgres(adminUrl, { max: 1, connection: { application_name: 'bench-coverage-sampler' } });
  let stopped = false;
  const loop = (async () => {
    let last = '';
    while (!stopped) {
      try {
        const rows = await sql`SELECT query FROM pg_stat_activity WHERE datname = ${database} AND application_name <> 'bench-coverage-sampler' AND query LIKE '%AS "k0"%' AND query LIKE '%LIMIT%' ORDER BY query_start DESC LIMIT 1`;
        const rel = /FROM "([a-z_]+)" AS t/.exec(String(rows[0]?.query ?? ''))?.[1];
        if (rel && rel !== last) { last = rel; marks.push({ relation: rel, at_s: r1((performance.now() - t0) / 1000) }); }
      } catch { /* the sampler is best effort */ }
      await sleep(1000);
    }
  })();
  return async () => { stopped = true; await loop; await sql.end({ timeout: 5 }); };
}

interface Rss { peak_serving_bytes: number; peak_parent_bytes: number; peak_follow_child_bytes: number; samples: number }

function startRssSampler(home: string): () => Rss {
  const out: Rss = { peak_serving_bytes: 0, peak_parent_bytes: 0, peak_follow_child_bytes: 0, samples: 0 };
  const timer = setInterval(() => {
    const parent = procRss(process.pid)?.rss ?? 0;
    let child = 0;
    for (const pid of pidsMatching(home)) if (pid !== process.pid) child += procRss(pid)?.rss ?? 0;
    out.peak_parent_bytes = Math.max(out.peak_parent_bytes, parent);
    out.peak_follow_child_bytes = Math.max(out.peak_follow_child_bytes, child);
    out.peak_serving_bytes = Math.max(out.peak_serving_bytes, parent + child);
    out.samples++;
  }, 500);
  return () => { clearInterval(timer); return out; };
}

const passSummary = (p: PassRecord): Record<string, unknown> => ({
  kind: p.kind, seconds: r1((Date.parse(p.finished_at) - Date.parse(p.started_at)) / 1000), repaired_rows: p.repaired_rows, repaired_by_relation: p.repaired_by_relation,
  follower_misses: p.follower_misses, error: p.error ?? null,
});

const coverageOf = (dir: string): Coverage => coverageFromStatus(buildFollowStatus(dir, readShadowState(dir)));

/** Reuses a run database a stopped run left (`--resume-database`); it is dropped at the end unless `--keep`. */
function resumeRunDatabase(r: Run, name: string): { url: string; name: string } {
  r.cleanups.push(async () => {
    const a = postgres(r.a.adminUrl, { max: 1 });
    try {
      if (r.a.keep) { r.retained.push({ kind: 'database', name, note: 'kept by --keep' }); return; }
      await a.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally { await a.end({ timeout: 5 }); }
  });
  return { url: urlForDatabase(r.a.adminUrl, name), name };
}

function resumeHome(r: Run, home: string, url: string): { home: string; config: EngineConfig; dir: string } {
  // The cleanup below removes `home` recursively, so it must be a home this benchmark made for this database, directly
  // inside the work directory whose owner locks this run takes: through an ancestor work directory the lock of the run
  // that owns the home would not be seen. Both sides are compared by real path.
  const refuse = (code: string): never => { throw Object.assign(new Error(`--resume-home ${home} is not a home this benchmark made for ${r.a.resumeDatabase ?? 'this database'} (a cov-* directory directly inside the work directory whose config names the database); nothing was changed or removed`), { code }); };
  let real = home;
  let direct = false;
  let owned: OwnedDir | null = null;
  try {
    real = realpathSync(home);
    const work = realpathSync(r.a.workDir);
    direct = realpathSync(dirname(real)) === work && basename(real).startsWith('cov-');
    // The identity the cleanup checks before it removes the home: taken here, from the resolved path, without following links.
    if (direct) owned = ownedDirAt(real, work);
  } catch { /* a home or work directory that is not there is not this run's */ }
  if (!direct || !owned) refuse('resume_home_not_in_work_dir');
  let bound = false;
  try { bound = JSON.parse(readFileSync(join(real, '.gbrain', 'config.json'), 'utf8'))?.database_url === url; } catch { /* not a benchmark home */ }
  if (!bound) refuse('resume_home_not_bound');
  home = real;
  // The owner lock is the bench parent's: it dies with the parent while a seed child it started goes on. A home that a
  // live process still works on is that run's, whoever holds the lock, so it is refused before any cleanup is registered.
  const scan = scanWorkersOfHome(home);
  const worker = scan.workers[0];
  if (worker !== undefined) throw Object.assign(new Error(`a process (pid ${worker}) that is, or may be, of the run that owns ${home} is still running; nothing was changed or removed`), { code: 'run_busy', ownerPid: worker });
  // Processes of other users whose environment cannot be read are skipped; the count is reported, not hidden.
  r.uncheckedOtherUser = scan.skippedOtherUid;
  if (scan.skippedOtherUid > 0) log(`${scan.skippedOtherUid} processes of other users were not checked (their environment cannot be read, so they cannot be workers of this home)`);
  r.cleanups.push(cleanupOwnedDir(r, owned!, 'home, store and shadow files, kept by --keep'));
  const config: EngineConfig = { engine: 'postgres', database_url: url };
  process.env.GBRAIN_HOME = home;
  process.env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
  return { home, config, dir: shadowDirFor(shadowBrainKey(config)!) };
}

/** Counts only (no row values): the seed progress file's pieces, runs, last committed key per relation in flight, rows per relation. */
function progressSummary(dir: string): Record<string, unknown> | null {
  try {
    const d = JSON.parse(readFileSync(join(dir, 'seed-progress.json'), 'utf8')) as {
      seed_id?: string; copy?: { pieces?: number; longest_piece_ms?: number; runs?: unknown[] }; intent?: { relation?: string; call?: number; rows?: number; at?: string } | null;
      relations?: Record<string, { rows_read?: number; imported?: number }>;
    };
    const rel = Object.fromEntries(Object.entries(d.relations ?? {}).filter(([, v]) => (v.rows_read ?? 0) > 0).map(([k, v]) => [k, { rows_read: v.rows_read ?? 0, imported: v.imported ?? 0 }]));
    return { seed_id: d.seed_id ?? null, pieces: d.copy?.pieces ?? null, longest_piece_ms: d.copy?.longest_piece_ms ?? null, runs: d.copy?.runs?.length ?? null,
      in_flight: d.intent ? { relation: d.intent.relation, call: d.intent.call, rows: d.intent.rows, at: d.intent.at } : null, relations: rel };
  } catch { return null; }
}

interface VacSample { at_s: number; stage: string; not_removable: number | null; removed: number | null; cutoff_xid_age: number | null }
interface XminHold { pid: number; app: string; ms: number; stage: string }
let vacuumSnapshotFn: () => unknown = () => null;
const vacuumSnapshot = (): unknown => vacuumSnapshotFn();

/**
 * Does the seed hold back vacuum? A probe table outside the brain's schema (`bench_probe.t`, autovacuum off) gets one
 * update a second; every 60 s the probe runs `VACUUM (VERBOSE)` on it and keeps "N are dead but not yet removable" and
 * the removable cutoff's XID age. Row versions stay unremovable only while some backend in this database holds an
 * older snapshot, so the count is the number of probe updates behind the oldest open snapshot. Every second it also
 * reads `pg_stat_activity.backend_xmin` per backend and keeps the longest time one backend held one xmin, and every
 * 60 s the dead tuples and vacuum counts of the written tables.
 */
function startVacuumProbe(url: string, database: string, t0: number, stage: () => string): () => Promise<Record<string, unknown>> {
  const notices: string[] = [];
  const sql = postgres(url, { max: 1, onnotice: n => { notices.push(String(n.message ?? '')); }, connection: { application_name: 'bench-coverage-vacuum' } });
  const at = (): number => r1((performance.now() - t0) / 1000);
  const samples: VacSample[] = [];
  const tables: Array<Record<string, unknown>> = [];
  const holds = new Map<number, { xmin: string; since: number; app: string }>();
  const longest: XminHold[] = [];
  let maxXminAge = 0;
  let stopped = false;
  const readTables = async (): Promise<Record<string, unknown>> => {
    const rows = await sql`SELECT relname::text AS t, n_dead_tup::int AS dead, n_live_tup::int AS live, autovacuum_count::int AS av, vacuum_count::int AS v FROM pg_stat_user_tables WHERE schemaname = current_schema() AND relname IN ('pages','tags','content_chunks','links','timeline_entries') ORDER BY 1`;
    return { at_s: at(), stage: stage(), tables: Object.fromEntries(rows.map(x => [x.t, { dead: x.dead, live: x.live, autovacuum: x.av, vacuum: x.v }])) };
  };
  vacuumSnapshotFn = () => tables.at(-1) ?? null;
  const loop = (async () => {
    try {
      await sql.unsafe('CREATE SCHEMA IF NOT EXISTS bench_probe');
      await sql.unsafe('CREATE TABLE IF NOT EXISTS bench_probe.t (id int PRIMARY KEY, n bigint NOT NULL) WITH (autovacuum_enabled = false)');
      await sql.unsafe('INSERT INTO bench_probe.t VALUES (1, 0) ON CONFLICT DO NOTHING');
    } catch { return; }
    let tick = 0;
    while (!stopped) {
      try {
        await sql.unsafe('UPDATE bench_probe.t SET n = n + 1 WHERE id = 1');
        const now = performance.now();
        const rows = await sql`SELECT pid, coalesce(application_name, '') AS app, backend_xmin::text AS xmin, age(backend_xmin)::int AS age FROM pg_stat_activity WHERE datname = ${database} AND pid <> pg_backend_pid() AND backend_xmin IS NOT NULL`;
        const seen = new Set<number>();
        for (const x of rows) {
          seen.add(x.pid); maxXminAge = Math.max(maxXminAge, x.age);
          const h = holds.get(x.pid);
          if (!h || h.xmin !== x.xmin) holds.set(x.pid, { xmin: x.xmin, since: now, app: String(x.app).slice(0, 40) });
        }
        for (const [pid, h] of holds) {
          const ms = now - h.since;
          if (!seen.has(pid)) { holds.delete(pid); }
          if (ms > 0) { longest.push({ pid, app: h.app, ms: Math.round(ms), stage: stage() }); longest.sort((a, b) => b.ms - a.ms); longest.length = Math.min(longest.length, 40); }
        }
        if (tick % 60 === 0) {
          notices.length = 0;
          await sql.unsafe('VACUUM (VERBOSE) bench_probe.t');
          const text = notices.join('\n');
          const num = (re: RegExp): number | null => { const m = re.exec(text); return m ? Number(m[1]) : null; };
          samples.push({ at_s: at(), stage: stage(), not_removable: num(/(\d+) are dead but not yet removable/), removed: num(/tuples: (\d+) removed/), cutoff_xid_age: num(/removable cutoff: \d+, which was (\d+) XIDs old/) });
          tables.push(await readTables());
          if (samples.length > 2000) samples.splice(1, 1);
          if (tables.length > 2000) tables.splice(1, 1);
        }
      } catch { /* the probe is best effort */ }
      tick++;
      await sleep(1000);
    }
  })();
  let report: Record<string, unknown> | null = null;
  return async () => {
    if (report) return report;
    stopped = true; await loop;
    const byStage: Record<string, { vacuums: number; max_not_removable: number; max_cutoff_xid_age: number }> = {};
    for (const v of samples) {
      const b = byStage[v.stage] ??= { vacuums: 0, max_not_removable: 0, max_cutoff_xid_age: 0 };
      b.vacuums++; b.max_not_removable = Math.max(b.max_not_removable, v.not_removable ?? 0); b.max_cutoff_xid_age = Math.max(b.max_cutoff_xid_age, v.cutoff_xid_age ?? 0);
    }
    const holdByApp: Record<string, number> = {};
    for (const h of longest) holdByApp[`${h.stage}:${h.app || '(none)'}`] = Math.max(holdByApp[`${h.stage}:${h.app || '(none)'}`] ?? 0, h.ms);
    report = { probe_update_per_s: 1, vacuum_every_s: 60, by_stage: byStage, longest_xmin_hold_ms_by_stage_app: holdByApp, max_backend_xmin_age: maxXminAge,
      samples: samples.slice(0, 600), written_tables: tables.filter((_, i) => i % 5 === 0 || i === tables.length - 1).slice(0, 300) };
    try { await sql.unsafe('DROP SCHEMA IF EXISTS bench_probe CASCADE'); } catch { /* dropped with the run database */ }
    await sql.end({ timeout: 5 });
    return report;
  };
}

async function runCoverage(r: Run): Promise<Record<string, unknown>> {
  const t0 = performance.now();
  const secs = (): number => r1((performance.now() - t0) / 1000);
  r.stage = 'setup';
  // A resumed database is owned before anything destructive is registered: a run another run owns changes nothing.
  if (r.a.resumeDatabase) r.cleanups.unshift(claimRunOwner(r.a.workDir, r.a.resumeDatabase));
  // A resumed home is checked before anything destructive is registered: a refusal must leave the resume database in place.
  const resumed = r.a.resumeHome && r.a.resumeDatabase ? resumeHome(r, r.a.resumeHome, urlForDatabase(r.a.adminUrl, r.a.resumeDatabase)) : null;
  const db = r.a.resumeDatabase ? resumeRunDatabase(r, r.a.resumeDatabase) : await createRunDatabase(r);
  const { home, config, dir } = resumed ?? makeHome(r, db.url);
  log(`run database ${db.name}; home ${home}${r.a.resumeHome ? ' (resumed run)' : ''}`);
  // What the stopped run left: the resumed seed must continue from here, not from the start.
  const resumeFrom = r.a.resumeHome ? progressSummary(dir) : null;
  const sql = postgres(db.url, { max: 2 });
  r.cleanups.push(() => sql.end({ timeout: 5 }));
  const rowsBefore = Number((await sql`SELECT (SELECT count(*) FROM pages) + (SELECT count(*) FROM content_chunks) + (SELECT count(*) FROM links) + (SELECT count(*) FROM tags) + (SELECT count(*) FROM timeline_entries) AS n`)[0]!.n);
  r.stage = 'writer';
  const plain = new PostgresEngine();
  await plain.connect({ database_url: db.url, poolSize: 3 });
  r.cleanups.push(() => plain.disconnect().catch(() => undefined));
  const writer = startWriter(plain, await loadTargets(sql, 300), r.a.writesPerSec, r.a.seed);
  const writerStarted = secs();
  let writerResult: WriterResult | null = null;
  r.cleanups.push(async () => { writerResult ??= await writer.stop(); });
  const rss = startRssSampler(home);
  const stopRss = (): Rss => rss();
  const marks: Array<{ relation: string; at_s: number }> = [];
  const stopWalk = startWalkSampler(r.a.adminUrl, db.name, marks, t0);
  r.cleanups.push(stopWalk);

  const vacuum = startVacuumProbe(db.url, db.name, t0, () => r.stage);
  r.cleanups.push(async () => { await vacuum(); });

  r.stage = 'seed';
  const seedStarted = secs();
  // The way the docs tell a large brain to seed: a budgeted run, then plain reruns that resume, until one finishes.
  const seedRuns: Array<{ exit: number; stop: string | null; seconds: number; peak_rss_bytes: number; resumed: boolean | null; progress_after: unknown }> = [];
  let seeded: CliRun;
  for (;;) {
    seeded = await runCli(home, ['engine', 'shadow', 'seed', '--json', '--budget-minutes', String(r.a.seedBudgetMinutes)], {});
    let stop: string | null = null;
    let reason: string | null = null;
    if (seeded.code !== 0) {
      try { const e = (JSON.parse(seeded.stdout) as { error?: { code?: unknown; reason?: unknown } }).error; stop = typeof e?.code === 'string' && SAFE_CODE.test(e.code) ? e.code : 'unknown'; reason = typeof e?.reason === 'string' && SAFE_CODE.test(e.reason) ? e.reason : null; } catch { stop = 'unparsed'; }
    }
    let resumed: boolean | null = null;
    try { const o = JSON.parse(seeded.stdout) as { resumed?: unknown }; resumed = typeof o.resumed === 'boolean' ? o.resumed : null; } catch { /* a budget stop prints an error document */ }
    seedRuns.push({ exit: seeded.code, stop, seconds: seeded.seconds, peak_rss_bytes: seeded.peakRssBytes, resumed, progress_after: progressSummary(dir) });
    log(`seed run ${seedRuns.length}: exit ${seeded.code}${stop ? ` (${stop}${reason ? `/${reason}` : ''})` : ''} in ${seeded.seconds}s, peak RSS ${seeded.peakRssBytes}`);
    if (seeded.code === 0) break;
    if (stop !== 'seed_budget' || reason === 'no_progress' || seedRuns.length >= 200) throw Object.assign(new Error('seed_failed'), { code: 'seed_failed', stage: 'seed' });
  }
  const seedDone = secs();
  const vacuumAtSeedEnd = vacuumSnapshot();
  const record = readSeedRecord(dir) as unknown as { relations?: Record<string, { imported?: number }>; convergence?: unknown } | null;
  const seedInfo = { imported_by_relation: Object.fromEntries(Object.entries(record?.relations ?? {}).map(([k, v]) => [k, v.imported ?? null])), convergence: record?.convergence ?? null, store: storeBytes(join(dir, 'store')) };
  r.stage = 'start';
  writer.setPhase('start');
  const plan = await runCli(home, ['engine', 'shadow', 'start', '--plan'], {});
  const hash = /plan_hash: ([0-9a-f]{16})/.exec(plan.stdout)?.[1];
  if (!hash) throw Object.assign(new Error('no_plan_hash'), { code: 'no_plan_hash', stage: 'start' });
  const on = await runCli(home, ['engine', 'shadow', 'start', '--yes', '--expect', hash], {});
  const startDone = secs();
  if (on.code !== 0) throw Object.assign(new Error('start_failed'), { code: 'start_failed', stage: 'start' });
  // A control run (`--writer-until start`) stops writing once `start --yes` is done, so reconcile runs on a quiet brain.
  if (r.a.writerUntil === 'start') writerResult = await writer.stop();
  r.stage = 'serve';
  writer.setPhase('reconcile');
  const served = await createEngine(config);
  r.cleanups.push(() => served.disconnect().catch(() => undefined));
  await served.connect(config);
  if (r.a.writerUntil === 'coverage') writer.swap(served);
  const serveAt = secs();
  r.stage = 'coverage';
  const transitions: Array<{ at_s: number; valid: boolean; reason: string | null; open: string[] }> = [];
  let covered = false;
  let capped = false;
  let state = coverageOf(dir);
  for (;;) {
    state = coverageOf(dir);
    const prev = transitions.at(-1);
    if (!prev || prev.valid !== state.valid || prev.reason !== state.reason || prev.open.join() !== state.open.join()) transitions.push({ at_s: secs(), ...state });
    if (state.valid) { covered = true; break; }
    if (performance.now() - t0 > r.a.budgetMs) { capped = true; break; }
    await sleep(2000);
  }
  const coverageAt = secs();
  writerResult ??= await writer.stop();
  const rssPeak = stopRss();
  const vacuumReport = await vacuum();
  const passes = readPasses(dir);
  const verdict = covered ? 'valid_coverage' : capped ? 'capped_before_coverage' : 'unknown';
  return {
    ok: true, bench_version: BENCH_VERSION, mode: 'coverage', run_id: r.a.runId, profile: r.a.profile, seed: r.a.seed, verdict, capped, rows_in_copied_relations_at_start: rowsBefore,
    writer: { target_per_s: r.a.writesPerSec, until: r.a.writerUntil, started_at_s: writerStarted, ...writerResult },
    timeline_s: { writer_started: writerStarted, seed_started: seedStarted, seed_done: seedDone, start_yes_done: startDone, serving_attached: serveAt, coverage_checked: coverageAt },
    seed_s: r1(seedDone - seedStarted), seed_runs: seedRuns, seed_peak_rss_bytes: Math.max(...seedRuns.map(x => x.peak_rss_bytes)), seed_record: seedInfo,
    time_seed_start_to_valid_coverage_s: covered ? r1(coverageAt - seedStarted) : null,
    time_start_yes_to_valid_coverage_s: covered ? r1(coverageAt - startDone) : null,
    invalidation_reason: covered ? null : state.reason, open_obligations: state.open,
    coverage_transitions: transitions.slice(0, 40), rss: rssPeak,
    passes: passes.length, full_passes: passes.filter(p => p.kind === 'full').length, dirty_passes: passes.filter(p => p.kind === 'dirty').length,
    pass_errors_by_code: passes.reduce<Record<string, number>>((acc, p) => { if (p.error) { const c = `${p.kind}:${safePass(null, p).error?.split(' ')[0] ?? 'unknown'}`; acc[c] = (acc[c] ?? 0) + 1; } return acc; }, {}),
    repair_retries: Math.max(0, passes.filter(p => p.kind === 'full').length - 1) + passes.filter(p => p.error).length, pass_records: passes.slice(0, 60).map(passSummary),
    reconcile_relation_marks: marks.slice(0, 200),
    resume_from: resumeFrom, ...(r.uncheckedOtherUser === undefined ? {} : { resume_unchecked_other_user_processes: r.uncheckedOtherUser }), vacuum: vacuumReport, vacuum_at_seed_end: vacuumAtSeedEnd,
    retained: r.retained,
  };
}

async function runRefusal(r: Run): Promise<Record<string, unknown>> {
  r.stage = 'setup';
  const db = await createRunDatabase(r);
  const { home, dir } = makeHome(r, db.url);
  const sql = postgres(db.url, { max: 1 });
  r.cleanups.push(() => sql.end({ timeout: 5 }));
  r.stage = 'seed';
  const seeded = await runCli(home, ['engine', 'shadow', 'seed', '--json', '--budget-minutes', 'none'], {});
  if (seeded.code !== 0) throw Object.assign(new Error('seed_failed'), { code: 'seed_failed', stage: 'seed' });
  const plan = await runCli(home, ['engine', 'shadow', 'start', '--plan'], {});
  const hash = /plan_hash: ([0-9a-f]{16})/.exec(plan.stdout)?.[1] ?? '';
  const on = await runCli(home, ['engine', 'shadow', 'start', '--yes', '--expect', hash], {});
  if (on.code !== 0) throw Object.assign(new Error('start_failed'), { code: 'start_failed', stage: 'start' });
  r.stage = 'refusal';
  const victim = 's7';
  const pageRows = (await sql`SELECT slug, compiled_truth FROM pages WHERE source_id = ${victim} ORDER BY id LIMIT 3`).map(x => ({ slug: String(x.slug), text: String(x.compiled_truth).slice(0, 40) }));
  await sql`DELETE FROM pages WHERE source_id = ${victim}`;
  await sql`DELETE FROM sources WHERE id = ${victim}`;
  const t0 = performance.now();
  const rec = await runCli(home, ['engine', 'shadow', 'reconcile', '--json'], {});
  const seconds = r1((performance.now() - t0) / 1000);
  const all = `${rec.stdout}\n${rec.stderr}\n${existsSync(passesPath(dir)) ? readFileSync(passesPath(dir), 'utf8') : ''}`;
  const leaked = pageRows.filter(p => all.includes(p.slug) || (p.text.length > 12 && all.includes(p.text)));
  const refused = rec.code !== 0 && /repair:unsupported/.test(all);
  const lastError = readPasses(dir).at(-1)?.error ?? null;
  return {
    ok: refused && leaked.length === 0, bench_version: BENCH_VERSION, mode: 'refusal', run_id: r.a.runId, profile: r.a.profile, expected: 'reconcile refuses with repair:unsupported and no row value',
    refused, exit_code: rec.code, last_pass_error: lastError, row_values_in_output: leaked.length, reconcile_seconds: seconds, retained: r.retained,
  };
}

/** No database: a Reconciler whose primary read, then whose store call, fails with text that carries the sentinel. */
async function runSentinel(r: Run): Promise<Record<string, unknown>> {
  r.stage = 'sentinel';
  const sentinel = `SENTINEL-${randomBytes(6).toString('hex')}`;
  const owned = createOwnedDir(r.a.workDir, `sentinel-${r.a.runId}-`);
  const dir = owned.path;
  r.cleanups.push(async () => {
    const out = removeOwnedDir(owned);
    if (out.refused) r.retained.push({ kind: 'directory', name: dir, note: `not removed (${out.refused}): it is no longer the directory this run made, or it cannot be checked, so it was left as it is` });
  });
  const message = `connection failed: postgresql://bench:${sentinel}@10.9.8.7:5432/brain password=${sentinel} row=(${sentinel})`;
  const store = async (method: string): Promise<never> => { throw Object.assign(new Error(message), { method }); };
  const cases: Array<[string, Reconciler]> = [
    ['primary_read', new Reconciler({ dir, reads: { pauseMs: 0, read: async () => { throw new Error(message); }, close: async () => undefined }, rpc: (async (m: string) => (m === 'state' ? { valid: true, through: null, invalidated_reason: null } : m === 'seedPlan' ? { relations: [{ relation: 'pages', key: ['id'] }] } : store(m))) as never })],
    ['store_call', new Reconciler({ dir, reads: { pauseMs: 0, read: async () => [] as never, close: async () => undefined }, rpc: (async (m: string) => store(m)) as never })],
  ];
  const seen: Array<{ case: string; error: string | null }> = [];
  for (const [name, rec] of cases) {
    const pass = await rec.run('full');
    const printedPass = JSON.stringify(safePass(dir, pass));
    log(`${name}: ${printedPass}`);
    seen.push({ case: name, error: pass.error ?? null });
  }
  const persisted = existsSync(passesPath(dir)) ? readFileSync(passesPath(dir), 'utf8') : '';
  const tracePath = join(dir, 'reconcile', 'error-traces.jsonl');
  const inTrace = existsSync(tracePath) && readFileSync(tracePath, 'utf8').includes(sentinel);
  const result = { ok: true, bench_version: BENCH_VERSION, mode: 'sentinel', run_id: r.a.runId, cases: seen, leaked_in_pass_record: persisted.includes(sentinel), present_in_private_trace: inTrace, leaked_in_output: false, retained: r.retained };
  const leakedOutput = printed.some(l => l.includes(sentinel)) || JSON.stringify(result).includes(sentinel);
  result.leaked_in_output = leakedOutput;
  result.ok = !leakedOutput && !result.leaked_in_pass_record;
  return result;
}

async function main(): Promise<number> {
  let a: Args;
  try { a = parseArgs(process.argv.slice(2)); } catch (e) { process.stdout.write(`${JSON.stringify({ ok: false, bench_version: BENCH_VERSION, stage: 'args', cause: safeCause(e) })}\n`); return 2; }
  const r: Run = { a, cleanups: [], retained: [], stage: 'setup' };
  let result: Record<string, unknown>;
  let code = 0;
  try {
    // The real path of the work directory comes first: the owner lock and every directory this run makes or removes live under it.
    a.workDir = resolveWorkDir(a.workDir);
    result = a.mode === 'coverage' ? await runCoverage(r) : a.mode === 'refusal' ? await runRefusal(r) : await runSentinel(r);
    if (result.ok === false) code = 1;
  } catch (e) {
    const stage = ((e as { stage?: Stage }).stage ?? r.stage) as Stage;
    const refusal = refusalOf(e, a.runId);
    result = { ok: false, bench_version: BENCH_VERSION, run_id: a.runId, stage, cause: safeCause(e), ...(refusal ? { refusal } : {}), retained: r.retained, trace: refusal ? null : writeTrace(a.workDir, a.runId, stage, e) };
    code = 1;
  }
  r.stage = 'cleanup';
  for (const fn of r.cleanups.reverse()) {
    try { await Promise.race([fn(), sleep(90_000).then(() => { throw new Error('cleanup_timeout'); })]); } catch (e) { r.retained.push({ kind: 'cleanup_step', name: 'unfinished', note: safeCause(e) }); }
  }
  result.retained = r.retained;
  if (r.uncheckedOtherUser !== undefined && result.resume_unchecked_other_user_processes === undefined) result.resume_unchecked_other_user_processes = r.uncheckedOtherUser;
  const text = `${JSON.stringify(result)}\n`;
  if (a.out) writeFileSync(a.out, text);
  process.stdout.write(text);
  return code;
}

process.exit(await main());
