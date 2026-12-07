#!/usr/bin/env bun
/**
 * bun run test:stress (scripts/stress/run.ts) — run test files repeatedly to prove they are
 * deterministic. The one runner behind the PR stress gate, the nightly race
 * hunt and local runs (scripts/stress/README.md, docs/TESTING.md#stress-gate).
 *
 *   bun run test:stress [files…] [--iterations N] [--base <ref>] [--head <ref>]
 *                       [--postgres] [--seed N] [--first-iteration N] [--randomize]
 *                       [--work <json>] [--out <dir>] [--dry-run]
 *
 * Files default to the test files changed versus the merge base with
 * origin/master (plus direct importers of changed test/helpers/ files, by the
 * fan-in rule). Each file runs in its own execution profile (unit, serial,
 * slow with the workflow's pull-request values, both arms of a
 * DATABASE_URL-gated suite, or E2E through scripts/run-e2e.sh). With
 * --postgres every database iteration gets a fresh database cloned with
 * CREATE DATABASE … TEMPLATE on the server named by GBRAIN_STRESS_ADMIN_URL or
 * a test-shaped DATABASE_URL, or on a pgvector container started from
 * docker-compose.ci.yml (the ci:local service); databases and containers it
 * creates are tracked under .context/test-stress/owned/ and removed on exit,
 * on Ctrl-C and by the next run after a crash.
 *
 * Every iteration writes an executed-test receipt (JUnit) and must execute the
 * same tests as the first; zero executed tests or an unexpected skip fails the
 * run. Output: one line per iteration, a summary with the reproduce command
 * for each failure, and a manifest (<out>/stress-manifest.json).
 * Exit: 0 every file passed, 1 a failure, 2 usage or setup error, 130/143 cancelled.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import postgres from '#postgres';
import { load } from 'js-yaml';
import { parseJUnit, type TestCase } from '../ci-executed-counts.ts';
import { PREREQUISITE_SKIP_FILE } from '../../test/helpers/prerequisite-skip.ts';
import {
  DEFAULT_ITERATIONS, STRESS_DOCS, TEST_PATH_RE, allTestFiles, armMode, changedFiles, defaultSeed, expandHelper,
  notStressedReason, parseFileList, profileFor, redact, reproduceLine, validRef, type HelperExpansion, type Profile,
} from './plan.ts';

/** GBRAIN_STRESS_ROOT is a test seam: a fixture tree whose test files the runner executes. */
const ROOT = process.env.GBRAIN_STRESS_ROOT ? resolve(process.env.GBRAIN_STRESS_ROOT) : resolve(import.meta.dir, '..', '..');
const ITERATION_CAP_MS = Number(process.env.GBRAIN_STRESS_ITERATION_TIMEOUT_MS ?? 15 * 60_000);

export interface Args {
  files: string[]; iterations: number; firstIteration: number; base: string; head?: string;
  postgres: boolean; seed?: number; randomize: boolean; out: string; dryRun: boolean;
  work?: Array<{ file: string; first: number; count: number }>;
}

export function parseArgs(argv: string[]): Args | string {
  const a: Args = { files: [], iterations: DEFAULT_ITERATIONS, firstIteration: 1, base: 'origin/master', postgres: false, randomize: false, out: '.context/test-stress', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${arg} needs a value`); return v; };
    try {
      switch (arg) {
        case '--iterations': a.iterations = Number(value()); break;
        case '--first-iteration': a.firstIteration = Number(value()); break;
        case '--base': a.base = value(); break;
        case '--head': a.head = value(); break;
        case '--seed': a.seed = Number(value()); break;
        case '--out': a.out = value(); break;
        case '--work': a.work = JSON.parse(value()); break;
        case '--postgres': a.postgres = true; break;
        case '--randomize': a.randomize = true; break;
        case '--dry-run': a.dryRun = true; break;
        case '-h': case '--help': return 'help';
        default:
          if (arg.startsWith('-')) return `unknown flag ${arg}`;
          a.files.push(arg.replace(/^\.\//, ''));
      }
    } catch (e) { return (e as Error).message; }
  }
  if (!Number.isInteger(a.iterations) || a.iterations < 1) return '--iterations must be a positive integer';
  if (!Number.isInteger(a.firstIteration) || a.firstIteration < 1) return '--first-iteration must be a positive integer';
  if (a.seed !== undefined && (!Number.isInteger(a.seed) || a.seed < 0)) return '--seed must be a non-negative integer';
  if (!validRef(a.base) || (a.head && !validRef(a.head))) return '--base/--head must be a 40-hex SHA or a valid ref name';
  const bad = parseFileList(a.files.join(' ')).invalid;
  if (bad.length) return `not a repo-relative test file: ${bad.join(', ')} (expected test/…/*.test.ts)`;
  if (a.work) {
    if (!Array.isArray(a.work) || a.work.some(w => !w || typeof w.file !== 'string' || !TEST_PATH_RE.test(w.file) || w.file.includes('..') || !Number.isInteger(w.first) || w.first < 1 || !Number.isInteger(w.count) || w.count < 1)) {
      return '--work must be a JSON array of {"file":"test/…/*.test.ts","first":N,"count":N}';
    }
  }
  return a;
}

// ── Postgres: an admin connection, a template and owned databases ─────────────

interface Owned { pid: number; server: string; databases: string[]; compose?: string }
/** GBRAIN_STRESS_OWNED_DIR is a test seam: a test that stresses files of the real checkout keeps its records apart, so it never
 *  sweeps the records of another run on that checkout (one in another PID namespace looks dead from here). The sweep reads only
 *  records this runner wrote (readOwned), so pointing it at any other folder removes nothing there. */
const OWNED_DIR = process.env.GBRAIN_STRESS_OWNED_DIR ? resolve(process.env.GBRAIN_STRESS_OWNED_DIR) : join(ROOT, '.context', 'test-stress', 'owned');

class PgServer {
  readonly tag = `${process.pid}_${randomBytes(2).toString('hex')}`;
  private owned: Owned;
  private template = '';
  constructor(readonly adminUrl: string, readonly origin: string, compose?: string) {
    const u = new URL(adminUrl);
    this.owned = { pid: process.pid, server: `${u.hostname}:${u.port || '5432'}`, databases: [], compose };
    this.save();
  }
  private save() { mkdirSync(OWNED_DIR, { recursive: true }); writeFileSync(join(OWNED_DIR, `${this.tag}.json`), JSON.stringify(this.owned)); }
  urlFor(db: string): string { const u = new URL(this.adminUrl); u.pathname = `/${db}`; return u.toString(); }
  private async sql<T>(fn: (sql: ReturnType<typeof postgres>) => Promise<T>): Promise<T> {
    const sql = postgres(this.adminUrl, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    try {
      return await fn(sql);
    } catch (e) {
      const err = e as Error & { code?: string; errors?: Array<{ code?: string }> };
      const code = err.code ?? err.errors?.map(x => x.code).filter(Boolean).join('/') ?? '';
      if (!err.message || /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|CONNECT_TIMEOUT/.test(code + err.message)) {
        throw new Error(`cannot reach the stress database server ${redact(this.adminUrl)} (${code || err.name}). Why: every database iteration clones its own database there. Fix: start the server (or unset GBRAIN_STRESS_ADMIN_URL/DATABASE_URL so --postgres starts a container) and re-run`);
      }
      throw e;
    } finally { await sql.end({ timeout: 5 }).catch(() => {}); }
  }
  async create(index: number): Promise<string> {
    if (!this.template) {
      this.template = `gbrain_stress_${this.tag}_tmpl_test`;
      this.owned.databases.push(this.template); this.save();
      await this.sql(sql => sql.unsafe(`CREATE DATABASE "${this.template}"`));
    }
    const name = `gbrain_stress_${this.tag}_i${index}_test`;
    this.owned.databases.push(name); this.save();
    await this.sql(sql => sql.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${this.template}"`));
    return name;
  }
  /**
   * Transactions the iteration's own database served. A fresh clone starts at
   * zero, so a positive count proves the PostgreSQL arm connected. Backends
   * flush their counters when they exit, just after the test process closes
   * them, so this waits up to 10 s for a nonzero count before reporting zero.
   */
  async activity(name: string): Promise<number> {
    return this.sql(async sql => {
      for (let waited = 0; ; waited += 250) {
        const [row] = await sql`SELECT (xact_commit + xact_rollback)::int AS n FROM pg_stat_database WHERE datname = ${name}`;
        const n = Number(row?.n ?? 0);
        if (n > 0 || waited >= 10_000) return n;
        await Bun.sleep(250);
      }
    });
  }
  async drop(name: string): Promise<void> {
    await this.sql(sql => sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
    this.owned.databases = this.owned.databases.filter(d => d !== name); this.save();
  }
  async close(): Promise<void> {
    for (const db of [...this.owned.databases]) await this.drop(db).catch(() => {});
    if (this.owned.compose) composeDown(this.owned.compose);
    rmSync(join(OWNED_DIR, `${this.tag}.json`), { force: true });
  }
}

function composeDown(project: string) {
  spawnSync('docker', ['compose', '-p', project, '-f', join(ROOT, 'docker-compose.ci.yml'), 'down', '-v', '--remove-orphans'], { stdio: 'ignore' });
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Names this runner gives what it creates (PgServer, the --postgres container): a record naming anything else is not ours. */
const OWNED_DATABASE = /^gbrain_stress_[a-z0-9_]+_test$/;
const OWNED_COMPOSE = /^gbrain-stress-\d+$/;

/** A record this runner wrote, or null: anything else in the folder (another file, a subdirectory, a record naming a database
 *  or container project without the stress prefix) is left exactly as it is. */
function readOwned(path: string): Owned | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    const o = JSON.parse(readFileSync(path, 'utf8')) as Partial<Owned>;
    const ok = Number.isInteger(o.pid) && typeof o.server === 'string' && Array.isArray(o.databases)
      && o.databases.every(d => typeof d === 'string' && OWNED_DATABASE.test(d))
      && (o.compose === undefined || (typeof o.compose === 'string' && OWNED_COMPOSE.test(o.compose)));
    return ok ? o as Owned : null;
  } catch { return null; }
}

/** Remove databases and containers a crashed earlier run left behind (its pid is gone). */
export async function sweepOwned(adminUrl?: string, ownedDir = OWNED_DIR): Promise<string[]> {
  if (!existsSync(ownedDir)) return [];
  const swept: string[] = [];
  for (const entry of readdirSync(ownedDir)) {
    if (!entry.endsWith('.json')) continue;
    const path = join(ownedDir, entry);
    const owned = readOwned(path);
    if (!owned || alive(owned.pid)) continue;
    if (owned.compose) { composeDown(owned.compose); swept.push(`container project ${owned.compose}`); rmSync(path, { force: true }); continue; }
    if (!adminUrl) continue;
    const u = new URL(adminUrl);
    if (`${u.hostname}:${u.port || '5432'}` !== owned.server) continue;
    const sql = postgres(adminUrl, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    try { for (const db of owned.databases) { await sql.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`); swept.push(db); } } finally { await sql.end({ timeout: 5 }); }
    rmSync(path, { force: true });
  }
  return swept;
}

const testShaped = (url: string) => { try { return /(^|[_-])test([_-]|$)/i.test(decodeURIComponent(new URL(url).pathname.slice(1))); } catch { return false; } };

async function freePort(): Promise<number> {
  return new Promise((res, rej) => { const s = createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const port = (s.address() as { port: number }).port; s.close(() => res(port)); }); });
}

async function provisionPostgres(): Promise<PgServer> {
  const explicit = process.env.GBRAIN_STRESS_ADMIN_URL || process.env.DATABASE_URL;
  if (explicit) {
    if (!testShaped(explicit)) {
      throw new Error(`refusing ${redact(explicit)}: the admin database name must carry a "test" segment (e.g. gbrain_test). Why: stress databases are created and dropped on that server. Fix: point GBRAIN_STRESS_ADMIN_URL at a disposable test server, or unset DATABASE_URL to let --postgres start a container`);
    }
    await sweepOwned(explicit);
    return new PgServer(explicit, process.env.GBRAIN_STRESS_ADMIN_URL ? 'GBRAIN_STRESS_ADMIN_URL' : 'DATABASE_URL');
  }
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    throw new Error('--postgres needs a database server: Docker is not available and neither GBRAIN_STRESS_ADMIN_URL nor DATABASE_URL is set. Fix: start Docker (the run uses docker-compose.ci.yml postgres-1), or export GBRAIN_STRESS_ADMIN_URL=postgres://postgres:postgres@localhost:5434/gbrain_test');
  }
  await sweepOwned();
  const project = `gbrain-stress-${process.pid}`;
  const port = await freePort();
  const env = { ...process.env, GBRAIN_CI_PG_PORT: String(port) };
  const compose = ['compose', '-p', project, '-f', join(ROOT, 'docker-compose.ci.yml')];
  const server = new PgServer(`postgres://postgres:postgres@127.0.0.1:${port}/gbrain_test`, `docker-compose.ci.yml postgres-1 (project ${project})`, project);
  const up = spawnSync('docker', [...compose, 'up', '-d', 'postgres-1'], { env, encoding: 'utf8' });
  if (up.status !== 0) { await server.close(); throw new Error(`docker compose up postgres-1 failed: ${up.stderr.trim().split('\n').pop()}. Fix: check Docker, or set GBRAIN_STRESS_ADMIN_URL`); }
  for (let i = 0; i < 60; i++) {
    if (spawnSync('docker', [...compose, 'exec', '-T', 'postgres-1', 'pg_isready', '-U', 'postgres', '-d', 'gbrain_test'], { env, stdio: 'ignore' }).status === 0) return server;
    await Bun.sleep(1000);
  }
  await server.close();
  throw new Error('the stress Postgres container did not become ready within 60 s. Fix: run `docker compose -f docker-compose.ci.yml logs postgres-1`, or set GBRAIN_STRESS_ADMIN_URL');
}

// ── One iteration ─────────────────────────────────────────────────────────────

export interface Failure { test: string; signature: string; message: string }
export interface IterationResult {
  index: number; seed: number; exit: number; durationMs: number; executed: number; skipped: number;
  failures: Failure[]; missing: string[]; timedOut: boolean; receipt: string;
  /** Transactions the iteration database served; -1 without a database. */
  databaseActivity: number;
}

/** Stable failure signature: the first lines of the message with numbers, temp paths and UUIDs masked. */
export function failureSignature(message: string): string {
  return message.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 4).join(' ')
    .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/\S+/g, '<tmp>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b\d+(?:\.\d+)?\b/g, 'N').replace(/\s+/g, ' ').slice(0, 200);
}

const ENTITY: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (t: string) => t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (w, r: string) => r[0] === '#' ? String.fromCodePoint(r[1] === 'x' ? parseInt(r.slice(2), 16) : Number(r.slice(1))) : ENTITY[r] ?? w);

/** Executed cases plus the failure message of each failing case, in report order. */
export function readReport(xml: string): { cases: TestCase[]; messages: string[] } {
  const cases = parseJUnit(xml);
  const messages: string[] = [];
  for (const [, body] of xml.matchAll(/<testcase\b[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const m = /<(?:failure|error)\b[^>]*?message="([^"]*)"/.exec(body ?? '');
    if (m || /<(?:failure|error)\b/.test(body ?? '')) messages.push(decode(m?.[1] ?? 'failure without a message'));
  }
  return { cases, messages };
}

const slug = (file: string) => file.replace(/^test\//, '').replace(/[^\w.-]+/g, '_');

interface RunContext { args: Args; sha: string; bun: string; pg?: PgServer; snapshot?: string; oldBinary?: string; out: string; child?: ReturnType<typeof spawn> }

function childEnv(ctx: RunContext, profile: Profile, seed: number): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  for (const k of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_TEST_RECEIPT_DIR', 'GBRAIN_TEST_RECEIPT_LANE', 'GBRAIN_STRESS_ADMIN_URL', 'GBRAIN_TEST_ALLOW_DATABASE_URL', 'GBRAIN_STRESS_ROOT', 'GBRAIN_STRESS_OWNED_DIR', 'GBRAIN_E2E_FRESH_DATABASE']) delete env[k];
  if (ctx.snapshot) env.GBRAIN_PGLITE_SNAPSHOT = ctx.snapshot;
  if (ctx.oldBinary) env.GBRAIN_TEST_OLD_BINARY = ctx.oldBinary;
  env.GBRAIN_TEST_SEED = String(seed);
  return { ...env, ...profile.vars };
}

async function runIteration(ctx: RunContext, file: string, profile: Profile, index: number, seed: number, withDatabase: boolean): Promise<IterationResult> {
  const dir = join(ctx.out, 'receipts', `${slug(file)}--i${index}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const env = childEnv(ctx, profile, seed);
  // A file that skips for a missing prerequisite records it here (test/helpers/prerequisite-skip.ts); stressFile reads it back.
  env.GBRAIN_TEST_SKIP_MARKER_DIR = dir;
  let db = '';
  if (withDatabase) {
    db = await ctx.pg!.create(index);
    env.DATABASE_URL = ctx.pg!.urlFor(db);
    env.GBRAIN_TEST_ALLOW_DATABASE_URL = '1';
  }
  const junit = join(dir, 'stress.junit.xml');
  let cmd: string[];
  if (profile.name === 'e2e') {
    env.GBRAIN_TEST_RECEIPT_DIR = dir;
    env.GBRAIN_TEST_RECEIPT_LANE = 'stress-e2e';
    // The database is new for this iteration, so the wrapper sends it no cleanup query of its own before the file runs.
    if (withDatabase) env.GBRAIN_E2E_FRESH_DATABASE = '1';
    cmd = ['bash', 'scripts/run-e2e.sh', file];
  } else {
    // --no-env-file: a checkout .env must not hand the file a database, a provider key or a pooler URL this run did not give it.
    cmd = ['bun', '--no-env-file', 'test', `--timeout=${profile.timeoutMs}`,
      ...(profile.name === 'serial' ? ['--max-concurrency=1'] : []),
      ...(ctx.args.randomize ? ['--randomize', `--seed=${seed}`] : []),
      '--reporter=junit', `--reporter-outfile=${junit}`, file];
  }
  const started = Date.now();
  const log = join(dir, 'output.log');
  let timedOut = false;
  const exit = await new Promise<number>(res => {
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd: ROOT, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    ctx.child = child;
    const chunks: Buffer[] = [];
    child.stdout!.on('data', c => chunks.push(c));
    child.stderr!.on('data', c => chunks.push(c));
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid!); }, ITERATION_CAP_MS);
    child.on('close', code => { clearTimeout(timer); ctx.child = undefined; writeFileSync(log, redact(Buffer.concat(chunks).toString('utf8'))); res(code ?? 1); });
  });
  const durationMs = Date.now() - started;
  const databaseActivity = db ? await ctx.pg!.activity(db).catch(() => 0) : -1;
  if (db) await ctx.pg!.drop(db).catch(() => {});
  if (!withDatabase || profile.name !== 'e2e') {
    const receipt = [`version=1`, `lane=stress`, `kind=primary`, `tag=${slug(file)}-i${index}`, `shard=`, `of=`, `arm=${withDatabase ? profile.arm : 'pglite'}`,
      `sha=${ctx.sha}`, `root=${ROOT}`, `run_id=${process.env.GITHUB_RUN_ID ?? ''}`, `run_attempt=${process.env.GITHUB_RUN_ATTEMPT ?? ''}`,
      `job=${process.env.GITHUB_JOB ?? ''}`, `started=${Math.floor(started / 1000)}`, `exit=${exit}`].join('\n');
    if (profile.name !== 'e2e') {
      writeFileSync(join(dir, `stress--${slug(file)}-i${index}--primary.receipt`), `${receipt}\n`);
      writeFileSync(join(dir, `stress--${slug(file)}-i${index}--primary.files`), `${file}\n`);
    }
  }
  const report = profile.name === 'e2e' ? readdirSync(dir).find(f => f.endsWith('.junit.xml')) : existsSync(junit) ? 'stress.junit.xml' : undefined;
  let cases: TestCase[] = [];
  let messages: string[] = [];
  let reportError = '';
  if (report) {
    try { ({ cases, messages } = readReport(readFileSync(join(dir, report), 'utf8'))); } catch (e) { reportError = (e as Error).message; }
  } else reportError = 'no JUnit report was written';
  const failed = cases.filter(c => c.status === 'fail');
  const failures: Failure[] = failed.map((c, i) => ({ test: c.test, message: redact(messages[i] ?? ''), signature: failureSignature(messages[i] ?? '') }));
  if (exit !== 0 && !failures.length) {
    const tail = readFileSync(log, 'utf8').split('\n').filter(l => l.trim()).slice(-40);
    const first = tail.find(l => /error|Error|FAIL|timed out|panic/.test(l)) ?? tail[tail.length - 1] ?? `exit ${exit}`;
    const why = timedOut ? `iteration exceeded the ${Math.round(ITERATION_CAP_MS / 60000)}-minute iteration cap and was killed` : reportError ? `${first} (${reportError})` : first;
    failures.push({ test: '(file-level)', message: redact(why), signature: failureSignature(why) });
  }
  return {
    index, seed, exit, durationMs, timedOut, receipt: relativeToRoot(dir), databaseActivity,
    executed: cases.filter(c => c.status === 'pass' || c.status === 'fail').length,
    skipped: cases.filter(c => c.status === 'skip' || c.status === 'todo').length,
    failures, missing: [],
  };
}

const relativeToRoot = (p: string) => p.startsWith(ROOT + '/') ? p.slice(ROOT.length + 1) : p;
function killTree(pid: number) { try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ } setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref(); }

function executedIdentities(dir: string): string[] {
  const full = resolve(ROOT, dir);
  const report = readdirSync(full).find(f => f.endsWith('.junit.xml'));
  if (!report) return [];
  try { return parseJUnit(readFileSync(join(full, report), 'utf8')).filter(c => c.status === 'pass' || c.status === 'fail').map(c => c.test); } catch { return []; }
}

// ── One file ──────────────────────────────────────────────────────────────────

export interface FileResult {
  file: string; profile: Profile['name']; env: Profile['env']; arm: string; status: 'pass' | 'fail' | 'not-stressed';
  reason?: string; seedBase: number; firstIteration: number; iterations: IterationResult[]; reproduce: string;
}

/** Workflows whose dedicated jobs provide prerequisites (agent binaries, native targets) the stress shards lack. */
const OWNING_WORKFLOWS = ['heavy-tests.yml', 'native-locks.yml', 'macos-validation.yml'];

/** A dedicated prerequisite job must actually run this file, not merely mention it in a comment. */
function owningWorkflowReason(file: string): string | null {
  const owner = OWNING_WORKFLOWS.find(w => {
    try {
      const doc = load(readFileSync(join(ROOT, '.github/workflows', w), 'utf8'));
      if (!isRecord(doc) || !isRecord(doc.jobs)) return false;
      return Object.values(doc.jobs).some(job => isRecord(job) && Array.isArray(job.steps) && job.steps.some(step => {
        if (!isRecord(step) || typeof step.run !== 'string') return false;
        const code = step.run.split('\n').map(shellCode).join('\n').replace(/\\\n/g, ' ');
        return code.split('\n').some(line => /\bbun\s+(?:--no-env-file\s+)?test\b/.test(line) && line.includes(file));
      }));
    } catch { return false; }
  });
  return owner ? `every test skipped here: its prerequisite (agent binary or native target) comes from its owning job in .github/workflows/${owner}; not stressed` : null;
}

/** Credentialed URLs of external services (a live Supabase Supavisor pooler) that no CI job provides: a secret by another name. */
const EXTERNAL_SERVICE_URLS = ['GBRAIN_SUPAVISOR_URL'];

export function skipReason(file: string): string | null {
  const text = readFileSync(join(ROOT, file), 'utf8');
  if (/process\.platform/.test(text)) return `every test skipped on ${process.platform}: platform-only tests, run by their owning native lane; not stressed`;
  const secret = secretReason(secretKeys(text).filter(k => !process.env[k]));
  if (secret) return secret;
  const external = externalReason(text);
  if (external) return external;
  const owner = owningWorkflowReason(file);
  if (owner) return owner;
  const lane = receiptLaneReason(file, text);
  if (lane) return lane;
  return poolerReason(file, text);
}

/** Secret-like keys the file needs from its environment. A file that deletes or assigns a key (`delete process.env.X`,
 *  `process.env.X = …`, often saving it first to restore it later) manages that key for a hermetic test: it does not need it, so a
 *  missing value cannot explain its skips. */
function secretKeys(text: string): string[] {
  const refs = [...text.matchAll(/process\.env\.([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET))(?![A-Za-z0-9_])/g)];
  const managed = new Set(refs.filter(m => /\bdelete\s*$/.test(text.slice(Math.max(0, m.index! - 16), m.index))
    || /^\s*(?:=(?!=)|\?\?=|\|\|=)/.test(text.slice(m.index! + m[0].length))).map(m => m[1]!));
  return [...new Set(refs.map(m => m[1]!).filter(k => !managed.has(k)))];
}
const secretReason = (keys: string[]) => keys.length ? `every test skipped without ${keys.join(', ')} (secret not available here); not stressed` : null;
function externalReason(text: string): string | null {
  const external = EXTERNAL_SERVICE_URLS.filter(name => text.includes(`process.env.${name}`) && !process.env[name]);
  return external.length ? `every test skipped without ${external.join(', ')} (a credentialed external service no CI job holds); not stressed` : null;
}
function poolerReason(file: string, text: string): string | null {
  if (!/process\.env\.GBRAIN_PGBOUNCER_URL/.test(text) || process.env.GBRAIN_PGBOUNCER_URL) return null;
  const workflow = readdirSync(join(ROOT, '.github/workflows')).map(w => `.github/workflows/${w}`).find(p => requiresPooler(file, p, workflowJobs));
  if (workflow) return `every test skipped without the PgBouncer fixture (GBRAIN_PGBOUNCER_URL); its owning pooled job in ${workflow} requires it; not stressed`;
  const scripts = existsSync(join(ROOT, 'scripts')) ? readdirSync(join(ROOT, 'scripts')).filter(s => s.endsWith('.sh')).map(s => `scripts/${s}`) : [];
  const script = scripts.find(p => requiresPooler(file, p, scriptStatements));
  return script ? `every test skipped without the PgBouncer fixture (GBRAIN_PGBOUNCER_URL); its owning pooled runner ${script} requires it; not stressed` : null;
}

/** Why an E2E file skipped every test without reaching its database, when this run's own environment proves it: the file needs a
 *  secret, a credentialed external service or the PgBouncer fixture that this run does not have. The E2E wrapper offers every file
 *  DATABASE_URL, so such a file never connects; a platform rule or a workflow that names the file proves nothing here. */
function missingEnvReason(file: string): string | null {
  const text = readFileSync(join(ROOT, file), 'utf8');
  return secretReason(secretKeys(text).filter(k => !process.env[k])) ?? externalReason(text) ?? poolerReason(file, text);
}

/** The strictest skip reason: the file's owning job requires its prerequisite (GBRAIN_TEST_REQUIRE_*), runs it through
 *  run-with-receipt.sh and fails that lane on zero executed tests. Only this reason excuses a database arm that never connected. */
const requiredVars = (text: string) => [...new Set([...text.matchAll(/process\.env\.(GBRAIN_TEST_REQUIRE_[A-Z0-9_]+)/g)].map(m => m[1]!))];

/** Whether the file itself recorded, in this iteration's receipt directory, that it skipped because a prerequisite one of its
 *  GBRAIN_TEST_REQUIRE_* variables guards is missing. Bare JUnit skips cannot say why a test skipped: a database arm that never
 *  connected (a bad DATABASE_URL, a pooler that is down) skips the same way. */
function notedPrerequisiteSkip(file: string, receipt: string): boolean {
  const marker = join(resolve(ROOT, receipt), PREREQUISITE_SKIP_FILE);
  if (!existsSync(marker)) return false;
  const required = requiredVars(readFileSync(join(ROOT, file), 'utf8'));
  const self = realpath(join(ROOT, file));
  return readFileSync(marker, 'utf8').split('\n').some(line => {
    const [name, path] = line.split('\t');
    return !!name && !!path && required.includes(name) && realpath(path) === self;
  });
}
const realpath = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };

export function receiptLaneReason(file: string, text = readFileSync(join(ROOT, file), 'utf8'), checkTriggers = true): string | null {
  const required = requiredVars(text);
  // The workflow is read as YAML, so a comment, a quoted key or a block scalar reads as the value GitHub sees.
  const claims = (job: unknown) => {
    if (!isRecord(job) || !conditionMayRun(workflowValue(job, 'if'), false) || !failureCounts(workflowValue(job, 'continue-on-error'))) return false;
    const steps = Array.isArray(job.steps) ? job.steps.filter(isRecord) : [];
    const runs = (s: Record<string, unknown>) => conditionMayRun(workflowValue(s, 'if'), true) && failureCounts(workflowValue(s, 'continue-on-error'));
    // A shell comment never runs, so it proves nothing; a command whose failure `||` handles (`|| true`) cannot fail the lane.
    const runLines = (s: Record<string, unknown>) => typeof s.run === 'string' ? s.run.split('\n').map(shellCode).filter(l => l.trim() && !l.includes('||')) : [];
    // The step's own env wins over the job's, as on GitHub, and the test reads the value exactly: ' 1 ' is not 1.
    const sets = (step: Record<string, unknown>, v: string) => {
      const value = isRecord(step.env) && v in step.env ? step.env[v] : isRecord(job.env) ? job.env[v] : undefined;
      return (typeof value === 'string' || typeof value === 'number') && String(value) === '1';
    };
    // Every step that runs the file through a receipt counts on its own: a switched-off one does not hide a later one that runs.
    return steps.some((step, i) => {
      const runLine = runLines(step).find(l => RUNS_RECEIPT.test(l) && shellHasFile(l, file));
      if (!runLine || !runs(step)) return false;
      const lane = runLine.slice(runLine.indexOf('scripts/run-with-receipt.sh') + 'scripts/run-with-receipt.sh'.length).trim().split(/\s+/)[0];
      const envValue = isRecord(step.env) && 'GBRAIN_TEST_RECEIPT_DIR' in step.env ? step.env.GBRAIN_TEST_RECEIPT_DIR : isRecord(job.env) && 'GBRAIN_TEST_RECEIPT_DIR' in job.env ? job.env.GBRAIN_TEST_RECEIPT_DIR : undefined;
      const setsAll = required.every(v => sets(step, v)) && typeof envValue === 'string' && envValue.trim().length > 0;
      const checks = (s: Record<string, unknown>) => runs(s) && runLines(s).some(l => RUNS_CHECK.test(l) && l.trim().split(/\s+/).includes(lane!));
      // The lane check must come after this receipt step: a check that runs first never sees this file's receipt.
      return !!lane && setsAll && steps.slice(i + 1).some(checks);
    });
  };
  const jobsOf = (w: string): unknown[] => {
    try {
      const doc = load(readFileSync(join(ROOT, '.github/workflows', w), 'utf8'));
      return isRecord(doc) && (!checkTriggers || workflowCoversFile(doc, file)) && isRecord(doc.jobs) ? Object.values(doc.jobs) : [];
    } catch { return []; }
  };
  const requiring = required.length ? readdirSync(join(ROOT, '.github/workflows')).find(w => jobsOf(w).some(claims)) : undefined;
  return requiring ? `every test skipped here: its owning job in .github/workflows/${requiring} supplies the prerequisite, runs it through run-with-receipt.sh with ${required.join(', ')} set, and fails that lane on zero executed tests; not stressed` : null;
}

/** A test file is an argument, not a prefix of a disabled filename. */
const shellHasFile = (line: string, file: string) => line.split(/[\s"';]+/).some(t => t === file || t === `./${file}`);

/** At least one automatic code-change event must include this file. A dispatch-only workflow is not coverage. */
export function workflowCoversFile(doc: Record<string, unknown>, file: string): boolean {
  const on = doc.on;
  if (typeof on === 'string') return on === 'pull_request' || on === 'push';
  if (Array.isArray(on)) return on.some(e => e === 'pull_request' || e === 'push');
  if (!isRecord(on)) return false;
  return ['pull_request', 'push'].some(event => {
    if (!(event in on)) return false;
    const config = on[event];
    if (config === null) return true;
    if (!isRecord(config)) return false;
    const patterns = config.paths;
    if (patterns !== undefined) {
      if (!Array.isArray(patterns) || !patterns.every(p => typeof p === 'string')) return false;
      let included = false;
      for (const pattern of patterns as string[]) {
        const negative = pattern.startsWith('!');
        if (new Bun.Glob(negative ? pattern.slice(1) : pattern).match(file)) included = !negative;
      }
      return included;
    }
    const ignored = config['paths-ignore'];
    return ignored === undefined || (Array.isArray(ignored) && ignored.every(p => typeof p === 'string')
      && !ignored.some(p => new Bun.Glob(p as string).match(file)));
  });
}

/** A shell line that runs the receipt wrapper or the executed-tests check, rather than only naming it (`echo scripts/…`). */
const RUNS_RECEIPT = /(?:^|[\s;&("'])(?:bash|sh)\s+(?:-\w+\s+)*(?:\.\/)?scripts\/run-with-receipt\.sh\s/;
const RUNS_CHECK = /(?:^|[\s;&("'])bun\s+(?:run\s+)?(?:--?[\w-]+\s+)*(?:\.\/)?scripts\/require-executed-tests\.ts\s/;

/** A shell line without its comment: `#` starts one at the start of a word outside quotes (`echo ok # bun scripts/…` runs only
 *  `echo ok`). */
function shellCode(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) { if (ch === quote) quote = ''; else if (ch === '\\' && quote === '"') i++; continue; }
    if (ch === '\\') { i++; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  return line;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A job's or step's `if:` or `continue-on-error:` as text, or null when the key is absent. An empty or structured value reads as
 *  UNDECODABLE, which no check accepts: it proves nothing. */
function workflowValue(node: Record<string, unknown>, key: 'if' | 'continue-on-error'): string | null {
  if (!(key in node)) return null;
  const value = node[key];
  return value === null || typeof value === 'object' ? UNDECODABLE : String(value).trim();
}
const UNDECODABLE = '\u0000undecodable';

/** Whether a step or job with this `if:` runs on a normal pull_request or push. A step counts only when its condition is absent
 *  or always true (`always()`, `success()`, `!cancelled()`, `true`, in any case and parentheses): any other condition can turn
 *  the receipt step or its require-executed check off, so it proves nothing. A job only has to be able to run: its condition is
 *  refused only when it never holds on a run that passes (constant false, `!always()`, `cancelled()`, `failure()`, an `&&` with
 *  such a part, an `||` of only such parts); a job gated to nightly runs still runs the lane. */
function conditionMayRun(condition: string | null, strict: boolean): boolean {
  if (condition === null) return true;
  if (condition === UNDECODABLE) return false;
  const c = bareExpression(condition);
  if (/^(always\(\)|success\(\)|!\s*cancelled\(\)|true)$/i.test(c)) return true;
  if (neverHolds(c)) return false;
  return !strict;
}
const neverOnPass = (bare: string) => constantFalse(bare) || /^(!\s*always\(\)|!\s*success\(\)|!\s*true|cancelled\(\)|failure\(\))$/i.test(bare);
/** Whether an expression never holds on a run that passes. `&&` binds tighter than `||`, as in GitHub expressions. */
function neverHolds(expression: string): boolean {
  const c = stripParens(expression);
  if (neverOnPass(c)) return true;
  const any = splitTop(c, '||');
  if (any.length > 1) return any.every(neverHolds);
  const all = splitTop(c, '&&');
  return all.length > 1 && all.some(neverHolds);
}

/** An `if:` or `continue-on-error:` value without its quotes, `${{ }}` wrapper and outer parentheses. */
function bareExpression(value: string): string {
  let c = value.replace(/^(['"])(.*)\1$/, '$2').trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(c);
  if (wrapped) c = wrapped[1]!.trim();
  return stripParens(c);
}
/** The expression without every pair of parentheses that wraps all of it: `((false))` is `false`, but `(a) && (b)` stays whole. */
function stripParens(expression: string): string {
  let c = expression.trim();
  while (c.startsWith('(') && closingParen(c, 0) === c.length - 1) c = c.slice(1, -1).trim();
  return c;
}
/** The index of the parenthesis that closes the one at `open`, skipping quoted strings, or -1. */
function closingParen(c: string, open: number): number {
  let depth = 0;
  for (let i = open; i < c.length; i++) {
    const ch = c[i]!;
    if (ch === "'") { const end = c.indexOf("'", i + 1); if (end < 0) return -1; i = end; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}
/** The operands of `op` at the top level of an expression: an `op` inside parentheses or a quoted string does not split it. */
function splitTop(c: string, op: '||' | '&&'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < c.length; i++) {
    const ch = c[i]!;
    if (ch === "'") { const end = c.indexOf("'", i + 1); if (end < 0) break; i = end; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && c.startsWith(op, i)) { parts.push(c.slice(start, i)); start = i + op.length; i += op.length - 1; }
  }
  parts.push(c.slice(start));
  return parts.map(p => p.trim());
}
const constantFalse = (bare: string) => /^(false|0|''|"")$/i.test(bare);

/** Whether a failure of the step or job still fails the run: `continue-on-error` is absent or constant false. */
const failureCounts = (value: string | null) => value === null || (value !== UNDECODABLE && constantFalse(bareExpression(value)));

/** A workflow's jobs (each top-level key under `jobs:`, env included), so the pooler requirement must be on the job that runs the file. */
const workflowJobs = (lines: string[]) => lines.reduce<string[][]>((jobs, line) => { if (/^ {2}[\w-]+:/.test(line)) jobs.push([]); jobs.at(-1)?.push(line); return jobs; }, [[]]).map(job => job.join('\n'));
/** Every two-line neighbourhood of a script, so the pooler requirement must sit beside the file's own test (as at scripts/run-e2e.sh:536-537). */
const scriptStatements = (lines: string[]) => lines.map((_, i) => lines.slice(Math.max(0, i - 2), i + 3).join('\n'));

function requiresPooler(file: string, path: string, blocks: (lines: string[]) => string[]): boolean {
  const body = readFileSync(join(ROOT, path), 'utf8');
  return body.includes(file) && blocks(body.split('\n')).some(block => block.includes(file) && block.includes('GBRAIN_CI_REQUIRE_PGBOUNCER'));
}

async function stressFile(ctx: RunContext, file: string, profile: Profile, first: number, count: number): Promise<FileResult> {
  const { args } = ctx;
  const seedBase = args.seed ?? defaultSeed(ctx.sha, file);
  const database = profile.env === 'database';
  const result: FileResult = {
    file, profile: profile.name, env: profile.env, arm: profile.arm, status: 'pass', seedBase, firstIteration: first, iterations: [],
    reproduce: reproduceLine({ file, iterations: count, firstIteration: first, seed: seedBase, postgres: database, randomize: args.randomize }),
  };
  let expected: string[] | undefined;
  for (let index = first; index < first + count; index++) {
    const seed = seedBase + index - 1;
    const it = await runIteration(ctx, file, profile, index, seed, database);
    // A file whose every test skips for a known reason is not stressed. On a database arm that never connected, only recorded
    // skips that the file itself says came from a missing prerequisite, plus a receipt-checked owning lane that supplies it (the
    // Rust addon its lane builds, say), explain it; anything else stays a failure.
    const unconnected = database && it.databaseActivity === 0;
    const allSkipped = !it.failures.length && index === first && it.executed === 0;
    // An E2E file may also skip for a secret, external service or pooler this run does not have (missingEnvReason).
    const reason = !allSkipped ? null
      : database ? (it.skipped > 0 && notedPrerequisiteSkip(file, it.receipt) ? receiptLaneReason(file) : null)
        ?? (it.skipped > 0 && profile.name === 'e2e' ? missingEnvReason(file) ?? owningWorkflowReason(file) : null)
      : skipReason(file);
    if (reason) { result.status = 'not-stressed'; result.reason = reason; result.iterations.push(it); log(`  - ${file} ${reason}`); return result; }
    // E2E also includes database-free checks and files that use their own server (PG17). Those pass when every test ran.
    // Any skipped test on an unconnected E2E arm remains unproved: a local passing test cannot hide its skipped database tests.
    if (!it.failures.length && unconnected && (profile.name !== 'e2e' || it.skipped > 0)) {
      it.failures.push({ test: '(file-level)', message: 'the PostgreSQL arm never connected: its fresh database served no transaction', signature: 'postgres arm executed no tests' });
    }
    if (!it.failures.length) {
      const ids = executedIdentities(it.receipt);
      if (index === first) {
        if (it.executed === 0) it.failures.push({ test: '(file-level)', message: 'zero tests executed', signature: 'zero tests executed' });
        expected = ids;
      } else if (expected) {
        const seen = new Set(ids);
        it.missing = expected.filter(t => !seen.has(t));
        if (it.missing.length) it.failures.push({ test: '(file-level)', message: `unexpected skip: ${it.missing.length} test(s) that ran in iteration ${first} did not run: ${it.missing.slice(0, 3).join('; ')}`, signature: 'unexpected skip' });
      }
    }
    result.iterations.push(it);
    const mark = it.failures.length ? '✗' : '✓';
    log(`  ${mark} ${file} iteration ${index} (seed ${seed}) ${(it.durationMs / 1000).toFixed(1)}s, ${it.executed} executed${it.failures.length ? `: ${it.failures[0]!.test}: ${it.failures[0]!.message.split('\n')[0]}` : ''}`);
    if (it.failures.length) result.status = 'fail';
  }
  return result;
}

const log = (line: string) => console.log(line);

// ── Main ──────────────────────────────────────────────────────────────────────

const USAGE = `usage: bun run test:stress [files…] [--iterations N] [--base <ref>] [--head <ref>] [--postgres]
                         [--seed N] [--first-iteration N] [--randomize] [--work <json>] [--out <dir>] [--dry-run]
Docs: ${STRESS_DOCS}`;

export interface Selection { files: string[]; helpers: HelperExpansion[]; mergeBase?: string; error?: string }

/** The files a run stresses: explicit files, or changed tests plus helper importers versus the merge base. */
export function selectFiles(args: Args, sha: string): Selection {
  if (args.work) return { files: [...new Set(args.work.map(w => w.file))], helpers: [] };
  if (args.files.length) return { files: args.files, helpers: [] };
  const changed = changedFiles(ROOT, args.base, args.head);
  if (changed.error) return { files: [], helpers: [], error: changed.error };
  const tests = changed.helpers.length ? allTestFiles(ROOT) : [];
  const helpers = changed.helpers.map(h => expandHelper(ROOT, h, tests, sha));
  return { files: [...new Set([...changed.tests, ...helpers.flatMap(h => h.stressed)])].sort(), helpers, mergeBase: changed.mergeBase };
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed === 'help') { console.log(USAGE); return 0; }
  if (typeof parsed === 'string') { console.error(`test:stress: ${parsed}\n${USAGE}`); return 2; }
  const args = parsed;
  const sha = process.env.GITHUB_SHA || spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim() || 'unknown';
  const bun = Bun.version;
  const setupStarted = Date.now();
  const selection = selectFiles(args, sha);
  if (selection.error) {
    console.error(`test:stress: the changed-file list could not be computed: ${selection.error}\n  Why: the stress set is every test file the diff touches; a guessed list could skip one.\n  Docs: ${STRESS_DOCS}`);
    return 2;
  }
  const livePath = join(ROOT, 'scripts/e2e-live-key-only.txt');
  const liveKeyOnly = new Set(existsSync(livePath) ? readFileSync(livePath, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')) : []);
  const missing = selection.files.filter(f => !existsSync(join(ROOT, f)));
  if (missing.length) { console.error(`test:stress: no such file: ${missing.join(', ')}. Fix: pass repo-relative paths of existing test files. Docs: ${STRESS_DOCS}`); return 2; }
  if (args.postgres && !args.work) {
    for (const f of [...selection.files]) {
      const wrapper = armMode(ROOT, f).wrapper;
      if (wrapper && existsSync(join(ROOT, wrapper)) && !selection.files.includes(wrapper)) { selection.files.push(wrapper); log(`  ${f}: its PostgreSQL arm runs through ${wrapper}; stressing that wrapper too`); }
    }
  }
  const plan = selection.files.map(file => {
    const reason = notStressedReason(file, liveKeyOnly);
    const mode = armMode(ROOT, file);
    return { file, reason, armed: mode.armed || !!mode.wrapper, profile: profileFor(file, { armed: mode.armed, postgres: args.postgres }) };
  });
  const needsDb = plan.filter(p => !p.reason && p.profile.env === 'database');
  for (const p of plan) {
    if (!p.reason && p.profile.name === 'e2e' && !args.postgres) p.reason = 'E2E file needs Postgres; re-run with --postgres; not stressed';
  }
  const unarmedNotice = plan.filter(p => p.armed && !args.postgres && !p.reason);
  log(`test:stress: ${plan.length} file(s) × ${args.work ? 'planned' : args.iterations} iteration(s) at ${sha.slice(0, 12)} on Bun ${bun}${selection.mergeBase ? `, changed versus ${selection.mergeBase.slice(0, 12)}` : ''}`);
  for (const h of selection.helpers) log(`  helper ${h.helper}: ${h.importers} direct importer(s), ${h.mode === 'sampled' ? `stressing its own tests and a sample of ${h.stressed.length}; ${h.listedOnly.length} listed only` : 'stressing all'}`);
  for (const p of plan) log(`  ${p.reason ? 'skip' : p.profile.name.padEnd(12)} ${p.file}${p.reason ? ` (${p.reason})` : ''}`);
  for (const p of unarmedNotice) log(`  note: ${p.file} has a DATABASE_URL-gated PostgreSQL arm; add --postgres to stress it too`);
  if (args.dryRun) return 0;
  if (!plan.length) { log(`test:stress: no changed test files; nothing to stress. Pass files explicitly or --base <ref>. Docs: ${STRESS_DOCS}`); return 0; }

  const out = resolve(ROOT, args.out);
  mkdirSync(out, { recursive: true });
  const ctx: RunContext = { args, sha, bun, out };
  let cancelled = 0;
  const onSignal = (code: number) => async () => {
    if (cancelled) return;
    cancelled = code;
    log(`\ntest:stress: interrupted; stopping the running file and removing owned databases and containers`);
    if (ctx.child?.pid) killTree(ctx.child.pid);
    await ctx.pg?.close().catch(() => {});
    process.exit(code);
  };
  process.on('SIGINT', onSignal(130));
  process.on('SIGTERM', onSignal(143));

  const results: FileResult[] = [];
  let setupMs = 0;
  const runStarted = Date.now();
  try {
    if (needsDb.length) {
      if (!args.postgres) {
        for (const p of needsDb) p.reason = p.reason ?? 'needs Postgres; re-run with --postgres; not stressed';
      } else {
        ctx.pg = await provisionPostgres();
        log(`  postgres: ${ctx.pg.origin}, a fresh database per iteration (CREATE DATABASE … TEMPLATE)`);
      }
    }
    if (spawnSync('bun', ['run', 'build:pglite-snapshot'], { cwd: ROOT, stdio: 'ignore' }).status === 0) ctx.snapshot = join(ROOT, 'test/fixtures/pglite-snapshot.tar');
    if (plan.some(p => !p.reason && p.profile.prereq === 'old-binary')) {
      const bin = join(out, 'gbrain-before-shared-skills');
      const built = spawnSync('bash', ['scripts/build-shared-skills-baseline.sh', bin], { cwd: ROOT, encoding: 'utf8' });
      if (built.status !== 0) throw new Error(`building the pre-feature executable failed (scripts/build-shared-skills-baseline.sh): ${built.stderr.trim().split('\n').pop()}`);
      ctx.oldBinary = bin;
    }
    setupMs = Date.now() - setupStarted;
    log(`  setup ${(setupMs / 1000).toFixed(1)}s`);
    for (const p of plan) {
      if (p.reason) { results.push({ file: p.file, profile: p.profile.name, env: p.profile.env, arm: p.profile.arm, status: 'not-stressed', reason: p.reason, seedBase: 0, firstIteration: 1, iterations: [], reproduce: '' }); continue; }
      const items = args.work ? args.work.filter(w => w.file === p.file) : [{ file: p.file, first: args.firstIteration, count: args.iterations }];
      for (const item of items) results.push(await stressFile(ctx, p.file, p.profile, item.first, item.count));
    }
    const runMs = Date.now() - runStarted;
    const manifest = writeManifest(ctx, results, selection, setupMs, runMs);
    return summarize(results, manifest, setupMs, runMs);
  } catch (e) {
    console.error(`test:stress: ${(e as Error).message || String(e)}\n  Docs: ${STRESS_DOCS}`);
    if (results.length) writeManifest(ctx, results, selection, setupMs, Date.now() - runStarted);
    return 2;
  } finally {
    await ctx.pg?.close().catch(() => {});
  }
}

function artifactUrl(): string {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run } = process.env;
  return process.env.GBRAIN_STRESS_ARTIFACT_URL || (server && repo && run ? `${server}/${repo}/actions/runs/${run}` : '');
}

/** The context line printed under every reproduce command. */
export function contextLine(ctx: { sha: string; bun: string }, r: FileResult, it: IterationResult, artifact: string): string {
  return `sha ${ctx.sha.slice(0, 12)}, Bun ${ctx.bun}, backend ${r.arm}, profile ${r.profile} (${r.env}), iteration ${it.index}, seed ${it.seed}${artifact ? `, artifact ${artifact}` : ''}`;
}

function writeManifest(ctx: RunContext, results: FileResult[], selection: Selection, setupMs: number, runMs: number): string {
  const artifact = artifactUrl();
  const failures = results.flatMap(r => r.iterations.flatMap(it => it.failures.map(f => ({
    file: r.file, iteration: it.index, seed: it.seed, test: f.test, backend: r.arm, signature: f.signature, message: f.message,
    reproduce: reproduceLine({ file: r.file, iterations: Math.max(1, r.iterations.length), firstIteration: it.index, seed: r.seedBase, postgres: r.env === 'database', randomize: ctx.args.randomize }),
    context: contextLine(ctx, r, it, artifact),
  }))));
  const manifest = {
    version: 1, kind: 'gbrain-stress-manifest', sha: ctx.sha, bun: ctx.bun, randomize: ctx.args.randomize,
    run_id: process.env.GITHUB_RUN_ID ?? '', run_attempt: process.env.GITHUB_RUN_ATTEMPT ?? '', artifact,
    setup_ms: setupMs, run_ms: runMs, helpers: selection.helpers,
    files: results.map(r => ({ ...r, iterations: r.iterations.map(({ receipt, ...it }) => ({ ...it, receipt })) })),
    not_stressed: results.filter(r => r.status === 'not-stressed').map(r => ({ file: r.file, reason: r.reason })),
    failures,
  };
  const path = join(ctx.out, 'stress-manifest.json');
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return path;
}

function summarize(results: FileResult[], manifestPath: string, setupMs: number, runMs: number): number {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { failures: Array<{ file: string; iteration: number; test: string; message: string; reproduce: string; context: string }> };
  const failedFiles = [...new Set(results.filter(r => r.status === 'fail').map(r => r.file))];
  log(`\ntest:stress: ${results.filter(r => r.status === 'pass').length} passed, ${failedFiles.length} failed, ${results.filter(r => r.status === 'not-stressed').length} not stressed (setup ${(setupMs / 1000).toFixed(1)}s, run ${(runMs / 1000).toFixed(1)}s). Manifest: ${relativeToRoot(manifestPath)}`);
  if (!failedFiles.length) return 0;
  for (const file of failedFiles) {
    const fs = manifest.failures.filter(f => f.file === file);
    const iterations = [...new Set(fs.map(f => f.iteration))];
    const first = fs[0]!;
    log(`\nFAIL [stress_failure]: ${file} failed in ${iterations.length} iteration(s) (first: iteration ${first.iteration}, ${first.test}: ${first.message.split('\n')[0]})`);
    log(`  Why: the same checkout passed and failed across iterations, so the file is nondeterministic (or broken).`);
    log(`  Fix: root-cause the race in the product or the test; never widen a timeout or weaken an assertion. Replay:`);
    log(`    ${first.reproduce}`);
    log(`    # ${first.context}`);
    log(`  Docs: ${STRESS_DOCS}`);
  }
  return 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
