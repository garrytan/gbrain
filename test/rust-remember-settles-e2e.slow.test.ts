/**
 * A fresh brain on each engine: `gbrain remember` over the CLI settles (the write commits inside the command), and
 * `gbrain recall --entity` then returns the fact. PGLite is the reference; Postgres and Rust must print the same.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the first thing a user does with a new brain. `remember --json` exits 0 with the committed receipt, and
 *    `recall --entity <slug> --json` lists the fact, with the same output on every engine once request ids, fact ids
 *    and times are masked.
 * 2. Fails when: the write is admitted but never settles (exit 10, `write_pending`, state `queued`), the receipt or the
 *    recalled fact differs from PGLite's, or recall does not find the fact.
 * 3. Existing coverage: test/engine-parity/c1-journal-*.test.ts compare each journal helper on real rows, and stop at
 *    the step each helper owns (admission, replay, progress poll). None runs the CLI end to end, so none shows that a
 *    Rust brain never settles the write: the persistence consumer's effect-worker reads still refuse there.
 * 4. Seams: none. Real CLI, one child process per command, fresh homes, no embedding provider. Slow lane: the
 *    children and the Rust write wait (30 s while it stays queued); it changes no process-wide state. The Postgres arm runs
 *    with DATABASE_URL in a scratch database it drops. The Rust arm runs with GBRAIN_TEST_RUST_ARM=1 and fails the run
 *    without the addon (test/engine-parity/rust-arm.ts).
 *
 * The Rust case is `test.failing` until the effect-worker members are served: today the Rust write stays queued and
 * `remember` exits 10. When the case starts to pass, `test.failing` turns red; make it a plain `test` in that commit.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const DATABASE_URL = process.env.DATABASE_URL;
const RUST = rustArmRequested();
const ADDON = rustArmAddonPath();
if (RUST && !existsSync(ADDON)) throw new Error(`GBRAIN_TEST_RUST_ARM=1 needs the Rust addon, and ${ADDON} does not exist; run bun run rust:build`);

const ENTITY = 'people/alice-example';
const FACT = 'Alice Example prefers green tea';

const scratch = mkdtempSync(join(tmpdir(), 'gbrain-remember-settles-'));
const drops: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const drop of drops) await drop();
  rmSync(scratch, { recursive: true, force: true });
});

function gbrain(home: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const env: Record<string, string> = { ...process.env as Record<string, string>, HOME: home, GBRAIN_HOME: '' };
  delete env.DATABASE_URL;
  delete env.GBRAIN_DATABASE_URL;
  env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
  const run = Bun.spawnSync(['bun', '--no-env-file', CLI, ...args], { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
  return { code: run.exitCode ?? -1, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

async function scratchPostgres(): Promise<string> {
  assertSafeE2eDatabaseUrl(DATABASE_URL!);
  const database = `gbrain_test_remember_settles_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(DATABASE_URL!, { max: 1, prepare: false });
  await admin.unsafe(`CREATE DATABASE ${database}`);
  drops.push(async () => { await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); await admin.end(); });
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${database}`;
  return url.toString();
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
/** The JSON with request ids and times masked; fact ids stay (each brain is fresh, so the first fact is #1). */
const masked = (json: string): unknown => JSON.parse(json.replace(UUID, '<uuid>').replace(ISO, '<time>'));

interface Run { remember: { code: number; stdout: unknown; stderr: string }; recall: { code: number; stdout: unknown } }

/** remember, then recall --entity, on the brain in `home`. A non-JSON stdout is kept as text so the diff shows it. */
function rememberThenRecall(home: string): Run {
  const parse = (text: string): unknown => { try { return masked(text); } catch { return text; } };
  const remember = gbrain(home, ['remember', FACT, '--entity', ENTITY, '--content-origin', 'user_said', '--provenance', 'remember settles e2e', '--json']);
  const recall = gbrain(home, ['recall', '--entity', ENTITY, '--json']);
  return { remember: { code: remember.code, stdout: parse(remember.stdout), stderr: remember.code === 0 ? '' : remember.stderr.slice(-2000) },
    recall: { code: recall.code, stdout: parse(recall.stdout) } };
}

describe('a fresh brain: CLI remember settles and recall returns the fact', () => {
  let reference: Run | undefined;

  test('pglite (the reference): the receipt is committed and recall lists the fact', () => {
    const home = mkdtempSync(join(scratch, 'pglite-'));
    const init = gbrain(home, ['init', '--pglite', '--db-only', '--no-embedding', '--json']);
    expect({ code: init.code, stderr: init.code === 0 ? '' : init.stderr }).toEqual({ code: 0, stderr: '' });
    const run = reference = rememberThenRecall(home);
    expect(run.remember).toMatchObject({ code: 0, stderr: '', stdout: { status: 'inserted', state: 'committed', entity_slug: ENTITY } });
    expect(run.recall).toMatchObject({ code: 0, stdout: { total: 1, facts: [{ fact: FACT, entity_slug: ENTITY, source: 'remember settles e2e' }] } });
  }, 120_000);

  test.skipIf(!DATABASE_URL)('postgres equals the reference', async () => {
    const home = mkdtempSync(join(scratch, 'postgres-'));
    const url = await scratchPostgres();
    const init = gbrain(home, ['init', '--url', url, '--db-only', '--no-embedding', '--non-interactive', '--json']);
    expect({ code: init.code, stderr: init.code === 0 ? '' : init.stderr }).toEqual({ code: 0, stderr: '' });
    expect(reference).toBeDefined();
    expect(rememberThenRecall(home)).toEqual(reference!);
  }, 120_000);

  let rustHome: string | undefined;
  test.skipIf(!RUST)('rust: init creates the brain', () => {
    const home = mkdtempSync(join(scratch, 'rust-'));
    const init = gbrain(home, ['init', '--rust', '--no-embedding', '--json']);
    expect({ code: init.code, stderr: init.code === 0 ? '' : init.stderr }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(init.stdout)).toMatchObject({ status: 'success', engine: 'rust' });
    rustHome = home;
  }, 120_000);

  // Expected to fail until the effect-worker members are served: the Rust write stays queued and remember exits 10.
  (RUST ? test.failing : test.skip)('rust equals the reference (expected to fail until the effect-worker members land)', () => {
    expect(reference).toBeDefined();
    expect(rustHome).toBeDefined();
    expect(rememberThenRecall(rustHome!)).toEqual(reference!);
  }, 120_000);
});
