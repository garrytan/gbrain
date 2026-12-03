/**
 * `gbrain sources writer failures <source>` answers the same on PGLite, PostgreSQL and the Rust engine: an active
 * source lists its terminal write failures, and an unknown or archived source is refused with the same fix.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: writer_failures checks that the source is active before it reads terminal failures
 *    (persistence/administration.ts). That check is the typed `readSourceRow`, so the Rust engine, which has no raw
 *    SQL, serves it. Every output must equal PGLite's byte for byte after the shared normalizer, exit codes included.
 * 2. Fails when: the check needs raw SQL again (every Rust step then ends `engine_capability_missing`), an archived
 *    source is listed instead of refused, or any engine prints a different result.
 * 3. Existing coverage: test/writer-failures-cli-6650.test.ts pins the verb, its options and its refusals on an
 *    in-memory PGLite only; no test ran the verb on a Rust brain.
 * 4. Seams: one. Real CLI, one child process per command, fresh homes, no embedding model. A child process seeds one
 *    failed write receipt through the typed engine members (insertWriteRequest, completeWriteRow) the publication
 *    path uses, so the listing has a row to print. The Rust arm needs the addon `bun run rust:build` writes and skips
 *    without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an error); the PostgreSQL arm runs with DATABASE_URL,
 *    in a scratch database it drops (GBRAIN_TEST_REQUIRE_ALL_ENGINES=1, set in CI, makes a missing one an error).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { scrubCliText } from './helpers/cli-golden-normalize.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const ADDON = TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '';
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 and the Rust addon ${ADDON} does not exist; run bun run rust:build`);
const DATABASE_URL = process.env.DATABASE_URL;
if (process.env.GBRAIN_TEST_REQUIRE_ALL_ENGINES === '1' && (!DATABASE_URL || !HAVE_ADDON)) throw new Error('GBRAIN_TEST_REQUIRE_ALL_ENGINES=1 needs DATABASE_URL and the Rust addon');

type Arm = 'pglite' | 'postgres' | 'rust';
const ARCHIVED = 'wf-archived';
const FAILED_REQUEST = 'b0000000-0000-4000-8000-00000000c001';

const scratch = mkdtempSync(join(tmpdir(), 'gbrain-writer-failures-'));
const drops: Array<() => Promise<void>> = [];

afterAll(async () => {
  try {
    const failed = (await Promise.allSettled(drops.map(drop => drop()))).filter(r => r.status === 'rejected');
    if (failed.length) throw (failed[0] as PromiseRejectedResult).reason;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const PASSED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ'];

function childEnv(home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), GBRAIN_NO_ONBOARD_NUDGE: '1',
    GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', GBRAIN_SELF_UPGRADE_MODE: 'off' };
  for (const key of PASSED_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  if (HAVE_ADDON) env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
  return env;
}

interface Run { code: number; stdout: string; stderr: string }

async function gbrain(home: string, args: string[], timeoutMs = 60_000): Promise<Run> {
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env: childEnv(home), stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs, killSignal: 'SIGKILL' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

async function scratchPostgres(): Promise<string> {
  assertSafeE2eDatabaseUrl(DATABASE_URL!);
  const database = `gbrain_test_writer_failures_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 10 });
  try { await admin.unsafe(`CREATE DATABASE ${database}`); } finally { await admin.end(); }
  drops.push(async () => {
    const dropper = postgres(DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 10 });
    try { await dropper.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await dropper.end(); }
  });
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${database}`;
  return url.toString();
}

async function initArgs(arm: Arm): Promise<{ args: string[]; target?: string }> {
  if (arm === 'pglite') return { args: ['init', '--pglite', '--db-only', '--no-embedding', '--json'] };
  if (arm === 'rust') return { args: ['init', '--rust', '--no-embedding', '--json'] };
  const url = await scratchPostgres();
  return { args: ['init', '--url', url, '--db-only', '--non-interactive', '--no-embedding', '--json'], target: url };
}

function normalised(text: string, home: string, target: string): string {
  return scrubCliText(text.split(target).join('<store>'), home, { durations: true })
    .replace(/"engine":\s*"(pglite|postgres|rust)"/g, '"engine":"<engine>"')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:?\d\d)?/g, '<time>');
}

/** A database URL never reaches a failure message: it can carry a password. */
function redacted(text: string, target?: string): string {
  return (target ? text.split(target).join('<database-url>') : text).replace(/postgres(ql)?:\/\/[^\s"']+/g, '<database-url>');
}

/** Admits one put_page write on the default source and ends it failed, through the typed engine members. */
async function seedFailedReceipt(home: string): Promise<Run> {
  const file = join(home, 'seed.ts');
  writeFileSync(file, `
    import { readFileSync } from 'node:fs';
    import { createEngine } from ${JSON.stringify(join(ROOT, 'src/core/engine-factory.ts'))};
    const config = JSON.parse(readFileSync(${JSON.stringify(join(home, '.gbrain', 'config.json'))}, 'utf-8'));
    const engine = await createEngine(config);
    await engine.connect(config);
    try {
      const keys = ['principal:local_cli:fixture', 'brain'];
      const source = await engine.readSourceMembership('default');
      await engine.lockPersistenceCounters(keys);
      const row = await engine.insertWriteRequest({ principalKind: 'local_cli', principalId: 'fixture', requestId: ${JSON.stringify(FAILED_REQUEST)},
        operation: 'put_page', sourceId: 'default', sourceIncarnation: source.incarnation, pageId: null, slug: 'notes/failed', worktreeId: null,
        topologyGeneration: null, digest: 'a'.repeat(64), intent: {}, authority: {}, intentBytes: 10, terminalReservation: 4096, targetKind: 'page',
        protocolVersion: 1, admitterVersion: 'v-test', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null });
      await engine.completeWriteRow({ id: row.id, state: 'failed', outcome: null, errorCode: 'storage_error', errorMessage: 'read ECONNRESET by peer',
        consumerVersion: 'v-consumer', consumerHostId: null, errorDetail: null, resultBytes: 100, counterKeys: keys, intentBytes: 10, retainedBytes: 512,
        terminalReservation: 4096, probePurges: false });
    } finally { await engine.disconnect(); }`);
  const child = Bun.spawn(['bun', '--no-env-file', file], { cwd: home, env: childEnv(home), stdout: 'pipe', stderr: 'pipe', timeout: 60_000, killSignal: 'SIGKILL' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

/** The compared steps. Setup (init, add, archive) must succeed but its output is not compared. */
const STEPS: Array<{ name: string; args: string[] }> = [
  { name: 'active source', args: ['sources', 'writer', 'failures', 'default', '--json'] },
  { name: 'active source, grouped', args: ['sources', 'writer', 'failures', 'default', '--group-by', 'category', '--json'] },
  { name: 'active source, every state', args: ['sources', 'writer', 'failures', 'default', '--state', 'all', '--json'] },
  { name: 'archived source', args: ['sources', 'writer', 'failures', ARCHIVED, '--json'] },
  { name: 'unknown source', args: ['sources', 'writer', 'failures', 'wf-missing', '--json'] },
];

interface Step { name: string; code: number; stdout: string }

async function runArm(arm: Arm): Promise<Step[]> {
  const home = join(scratch, arm);
  mkdirSync(join(home, 'tmp'), { recursive: true });
  const repo = join(scratch, `${arm}-archived-repo`);
  mkdirSync(repo, { recursive: true });
  const { args, target } = await initArgs(arm);
  const setup = [args, ['sources', 'add', ARCHIVED, '--path', repo, '--json'], ['sources', 'archive', ARCHIVED]];
  for (const [i, step] of setup.entries()) {
    const run = await gbrain(home, step);
    if (run.code !== 0) throw new Error(redacted(`${arm} setup step ${i} (${step.slice(0, 2).join(' ')}) exited ${run.code}\n${run.stdout}\n${run.stderr}`, target));
  }
  const seeded = await seedFailedReceipt(home);
  if (seeded.code !== 0) throw new Error(redacted(`${arm} seeding the failed receipt exited ${seeded.code}\n${seeded.stdout}\n${seeded.stderr}`, target));
  const storeTarget = target ?? join(home, '.gbrain');
  const out: Step[] = [];
  for (const step of STEPS) {
    const run = await gbrain(home, step.args);
    out.push({ name: step.name, code: run.code, stdout: normalised(run.stdout, home, storeTarget) });
  }
  return out;
}

const ARMS: Arm[] = ['pglite', ...(DATABASE_URL ? ['postgres' as const] : []), ...(HAVE_ADDON ? ['rust' as const] : [])];

describe('sources writer failures checks the source with a typed read', () => {
  test(`answers the same on ${ARMS.join(', ')}`, async () => {
    const results = new Map<Arm, Step[]>();
    for (const arm of ARMS) results.set(arm, await runArm(arm));
    const base = results.get('pglite')!;
    // PGLite first: the active source lists, the archived and unknown sources are refused.
    const json = (step: Step) => JSON.parse(step.stdout) as Record<string, unknown>;
    for (const step of base.slice(0, 3)) {
      expect({ name: step.name, code: step.code }).toEqual({ name: step.name, code: 0 });
      expect(json(step)).toMatchObject({ status: 'ok', source_id: 'default' });
    }
    // The seeded receipt is listed (the shared normalizer turns its id into <uuid>), and the grouped listing counts it.
    const rows = (step: Step) => (json(step).rows as Array<{ slug: string; state: string; code: string }>).map(r => [r.slug, r.state, r.code]);
    expect(rows(base[0]!)).toEqual([['notes/failed', 'failed', 'connection_lost']]);
    expect(rows(base[2]!)).toEqual([['notes/failed', 'failed', 'connection_lost']]);
    const groups = json(base[1]!).groups as Array<{ rows: number; code: string; samples: Array<{ slug: string }> }>;
    expect(groups.map(g => ({ rows: g.rows, code: g.code, samples: g.samples.map(x => x.slug) }))).toEqual([{ rows: 1, code: 'connection_lost', samples: ['notes/failed'] }]);
    for (const step of base.slice(3)) {
      expect({ name: step.name, code: step.code }).toEqual({ name: step.name, code: 1 });
      expect(json(step)).toMatchObject({ code: 'invalid_params', message: expect.stringContaining('No active source') });
    }
    for (const arm of ARMS.slice(1)) {
      const got = results.get(arm)!;
      for (const [i, step] of got.entries()) {
        expect({ arm, name: step.name, code: step.code, stdout: step.stdout }).toEqual({ arm, name: base[i]!.name, code: base[i]!.code, stdout: base[i]!.stdout });
      }
    }
  }, 300_000);
});
