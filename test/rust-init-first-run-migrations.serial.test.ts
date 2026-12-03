/**
 * A fresh `gbrain init` with its first-run step on finishes the five setup migrations on PGLite, Postgres and the Rust
 * engine alike, and prints the same receipt on all three.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: a new database-only brain lists no setup migration as pending after init on every engine. Each arm
 *    checks the receipt's `first_value.setup_migrations` (all five applied, none pending, no failure),
 *    `apply-migrations --list --json` (nothing pending), the ledger (each of the five recorded complete by a real run,
 *    not stamped as not needed) and their effects on disk (the minion_mode preference, the 0.22.4 audit phase, the 0.14.0
 *    and 0.28.0 host-work entries, the 0.53.0 content checkpoint phase). The Postgres and Rust `--json` receipts equal
 *    PGLite's byte for byte once the engine, the store path, the home, the ids no two brains share and the memory
 *    check's run time are replaced. On Rust, a job queued without max_stalled gets 5, the default 0.14.0 finds already
 *    met there.
 * 2. Fails when: a setup migration reads the SQL catalog through executeRaw on an engine without raw_sql (the Rust
 *    engine), so 0.14.0 or 0.28.0 fails, the chain stops and init reports "one failed (migration_failed)" with 0.22.4,
 *    0.28.0 and 0.53.0 still pending; or any engine applies a different set or prints a different receipt.
 * 3. Existing coverage: test/init-first-value.test.ts (PGLite) and test/e2e/init-first-value-postgres.test.ts run the
 *    step on the SQL engines only; test/rust-init-db-only.serial.test.ts runs `init --rust` with the step off, so the
 *    Rust migration failure never shows.
 * 4. Seams: none. Real CLI, one child process per command, fresh homes, no provider key, nothing paid. The Rust arm
 *    needs the addon `bun run rust:build` writes and skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an
 *    error); the Postgres arm runs with DATABASE_URL, in a scratch database it drops.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const ADDON = (TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '');
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 and the Rust addon ${ADDON} does not exist; run bun run rust:build`);
const DATABASE_URL = process.env.DATABASE_URL;

const SETUP = ['0.11.0', '0.14.0', '0.22.4', '0.28.0', '0.53.0'];

const scratch = mkdtempSync(join(tmpdir(), 'gbrain-rust-init-first-run-'));
const drops: Array<() => Promise<void>> = [];
afterAll(async () => {
  try {
    // Every drop runs, even after one fails; the temp tree goes either way.
    const failed = (await Promise.allSettled(drops.map(drop => drop()))).filter(r => r.status === 'rejected');
    if (failed.length) throw (failed[0] as PromiseRejectedResult).reason;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

interface Run { code: number; stdout: string; stderr: string }

// The child sees only these variables from this process: no provider key, database URL or gbrain setting reaches it,
// and GBRAIN_INIT_SKIP_FIRST_RUN (which the test preload sets) is absent, so init runs its first-run step.
const PASSED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ'];

/** The real CLI in `home`, with a private TMPDIR so the memory check's throwaway brain stays inside the box. */
async function gbrain(home: string, args: string[], timeoutMs = 45_000): Promise<Run> {
  const tmp = join(home, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const env: Record<string, string> = { HOME: home, GBRAIN_HOME: '', TMPDIR: tmp };
  for (const key of PASSED_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  if (HAVE_ADDON) env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
  // A hung child is killed and awaited well inside the test's own timeout (init 120 s, each later command 45 s, 210 s at
  // most per arm against 300 s), so no child outlives its test or the cleanup that removes its home.
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env, stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs, killSignal: 'SIGKILL' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

async function scratchPostgres(): Promise<string> {
  assertSafeE2eDatabaseUrl(DATABASE_URL!);
  const database = `gbrain_test_init_first_run_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 10, connection: { statement_timeout: 30_000 } });
  try {
    await admin.unsafe(`CREATE DATABASE ${database}`);
  } finally {
    drops.push(async () => { try { await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await admin.end(); } });
  }
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${database}`;
  return url.toString();
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** The receipt text with what no two brains share replaced: the engine, the store path, the home, the ids and the run time. */
function normalised(json: string, home: string): string {
  const value = JSON.parse(json) as Record<string, unknown> & { first_value?: { memory_check?: Record<string, unknown> } };
  const firstValue = value.first_value && { ...value.first_value, memory_check: value.first_value.memory_check && { ...value.first_value.memory_check, elapsed_ms: '<ms>' } };
  const { path: _path, ...rest } = value;
  return JSON.stringify({ ...rest, engine: '<engine>', ...(firstValue ? { first_value: firstValue } : {}) }).split(home).join('<home>').replace(UUID, '<uuid>');
}

/** What every arm must show after init: none pending, each setup migration run and recorded, and its effect on disk. */
async function expectSetupFinished(home: string, out: Run): Promise<void> {
  expect({ code: out.code, stderr: out.code === 0 ? '' : out.stderr }).toEqual({ code: 0, stderr: '' });
  const receipt = JSON.parse(out.stdout) as { status: string; first_value: { setup_migrations: unknown; memory_check: { status: string } } };
  expect({ status: receipt.status, setup: receipt.first_value.setup_migrations, check: receipt.first_value.memory_check.status })
    .toEqual({ status: 'success', setup: { applied: SETUP, pending: [] }, check: 'passed' });
  const list = await gbrain(home, ['apply-migrations', '--list', '--json']);
  expect(list.code).toBe(0);
  expect(JSON.parse(list.stdout).plan.pending_fresh_install).toEqual([]);
  const dir = join(home, '.gbrain', 'migrations');
  const ledger = readFileSync(join(dir, 'completed.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { version: string; status: string; fresh_install?: boolean; phases?: Array<{ name: string }> });
  const ran = ledger.filter(e => SETUP.includes(e.version) && !e.fresh_install);
  expect([...new Set(ran.map(e => `${e.version} ${e.status}`))].sort()).toEqual(SETUP.map(v => `${v} complete`));
  expect(ran.find(e => e.version === '0.53.0')?.phases?.[0]?.name).toBe('content-checkpoints');
  expect(ran.find(e => e.version === '0.22.4')?.phases?.map(p => p.name)).toContain('audit');
  expect(JSON.parse(readFileSync(join(home, '.gbrain', 'preferences.json'), 'utf8')).minion_mode).toBe('pain_triggered');
  const hostWork = readFileSync(join(dir, 'pending-host-work.jsonl'), 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { migration: string }).migration);
  expect(['0.14.0', '0.28.0'].every(v => hostWork.includes(v))).toBe(true);
}

describe('gbrain init with its first-run step finishes the setup migrations on every engine', () => {
  let reference = '';

  test('pglite --db-only (the reference)', async () => {
    const home = mkdtempSync(join(scratch, 'pglite-'));
    const out = await gbrain(home, ['init', '--pglite', '--db-only', '--json'], 120_000);
    await expectSetupFinished(home, out);
    reference = normalised(out.stdout, home);
  }, 300_000);

  test.skipIf(!DATABASE_URL)('postgres --db-only: the same migrations and the same receipt', async () => {
    const home = mkdtempSync(join(scratch, 'postgres-'));
    const url = await scratchPostgres();
    const out = await gbrain(home, ['init', '--url', url, '--db-only', '--non-interactive', '--json'], 120_000);
    await expectSetupFinished(home, out);
    expect(normalised(out.stdout, home)).toBe(reference);
  }, 300_000);

  test.skipIf(!HAVE_ADDON)('rust: the same migrations and the same receipt', async () => {
    const home = mkdtempSync(join(scratch, 'rust-'));
    const out = await gbrain(home, ['init', '--rust', '--json'], 120_000);
    expect(JSON.parse(out.stdout)).toMatchObject({ engine: 'rust', path: join(home, '.gbrain', 'brain.rust') });
    await expectSetupFinished(home, out);
    expect(normalised(out.stdout, home)).toBe(reference);
    // 0.14.0 finds nothing to raise on this store (a job's default max_stalled is 5, never below 3): a job queued
    // without one shows it.
    const job = await gbrain(home, ['jobs', 'submit', 'echo', '--params', '{}', '--json']);
    expect({ code: job.code, stderr: job.code === 0 ? '' : job.stderr }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(job.stdout).max_stalled).toBe(5);
  }, 300_000);
});
