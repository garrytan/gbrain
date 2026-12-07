import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

// Twelve test files load the built Rust addon and skip themselves when it is missing, so they run only in a job that
// has the addon. For a long time no workflow named them, so every one of them skipped everywhere and a break in the
// engine swap, the owner client, export, init, migrate, register-client, put or the owner cleanup showed nowhere.
// rust-engine.yml's owner-swap job runs them. These checks keep that job from going quiet again: every file is run,
// once, in its own Bun process, with the addon required, and a pull request that changes only one of them selects
// the workflow.
type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string> };
type Job = { needs?: string | string[]; if?: string; 'runs-on'?: string; strategy?: unknown; services?: Record<string, { image?: string }>; steps?: Step[] };
type Workflow = { on: { pull_request: { paths: string[] }; push: { paths: string[] } }; jobs: Record<string, Job> };

const root = join(import.meta.dir, '../..');
const workflow = load(readFileSync(join(root, '.github/workflows/rust-engine.yml'), 'utf8')) as Workflow;
const job = workflow.jobs['owner-swap'];

const FILES = [
  'test/engine-swap-run.serial.test.ts',
  'test/engine-swap-kill.serial.test.ts',
  'test/engine-swap-run-postgres.serial.test.ts',
  'test/engine-swap-store-fence-owner.test.ts',
  'test/rust-owner-client-writes.serial.test.ts',
  'test/rust-owner-clients.test.ts',
  'test/rust-export.serial.test.ts',
  'test/rust-init-db-only.serial.test.ts',
  'test/rust-brain-migrate-commands.serial.test.ts',
  'test/rust-cli-register-client.serial.test.ts',
  'test/rust-cli-put.test.ts',
  'test/bench-rust-owner-cleanup.test.ts',
];

const testStep = (): Step => {
  const found = (job?.steps ?? []).find(s => (s.run ?? '').includes('run-with-receipt.sh'));
  if (!found) throw new Error('the owner-swap job has no step that runs the test files through run-with-receipt.sh');
  return found;
};

describe('Rust engine workflow: the owner-swap job runs the addon-gated engine swap, owner client and export files', () => {
  test('each file exists and is a test that loads the built addon and skips without it', () => {
    for (const file of FILES) {
      expect(existsSync(join(root, file))).toBe(true);
      const source = readFileSync(join(root, file), 'utf8');
      expect(source).toContain('detectAddonTarget');
      expect(source).toMatch(/GBRAIN_TEST_RUST_ADDON_REQUIRED|GBRAIN_TEST_REQUIRE_RUST_ADDON/);
    }
  });

  test('the job exists, takes the addon from linux-addon, runs on Linux only and skips the schedule', () => {
    expect(job).toBeDefined();
    expect([job!.needs].flat()).toContain('linux-addon');
    expect(job!.if).toBe("github.event_name != 'schedule'");
    expect(job!['runs-on']).toBe('ubuntu-latest');
    expect(job!.strategy).toBeUndefined();
    const uses = (job!.steps ?? []).map(s => s.uses ?? '');
    expect(uses.some(u => u.startsWith('actions/download-artifact@'))).toBe(true);
    expect(uses.some(u => u.startsWith('actions/cache/restore@'))).toBe(true);
  });

  test('runs every file exactly once, each in its own Bun process with an explicit timeout and the receipt lane', () => {
    const run = testStep().run!;
    const listed = [...run.matchAll(/^\s+(test\/\S+\.test\.ts)\s*$/gm)].map(m => m[1]!);
    expect([...listed].sort()).toEqual([...FILES].sort());
    const invocations = run.match(/run-with-receipt\.sh rust-owner-swap .* -- bun test --timeout=\d+ "\$file"/g) ?? [];
    expect(invocations.length).toBe(1);
    // One invocation inside a loop over the list: no file shares a process with another.
    expect(run).toMatch(/for file in "\$\{files\[@\]\}"; do/);
    // A failing file does not hide the files after it, and still fails the step.
    expect(run).toContain('failed=1');
    expect(run).toContain('exit "$failed"');
  });

  test('makes a missing addon an error and gives the Postgres arms a database', () => {
    const env = testStep().env ?? {};
    expect(env.GBRAIN_TEST_REQUIRE_RUST_ADDON).toBe('1');
    expect(env.GBRAIN_TEST_RUST_ADDON_REQUIRED).toBe('1');
    expect(env.GBRAIN_TEST_RECEIPT_DIR).toBe('${{ runner.temp }}/receipts');
    expect(env.GBRAIN_TEST_PG_URL).toContain('localhost:5432/gbrain_test');
    // DATABASE_URL is not set for the whole step: the PGLite-brain files' CLI children would follow it to the database
    // (engine-swap-kill's four --resume cases fail with "No swap run of this brain is recorded"). Only the files with a
    // PostgreSQL arm get it, and every other file runs with it removed.
    expect(env.DATABASE_URL).toBeUndefined();
    const run = testStep().run!;
    const pgFiles = /pg_files="([^"]*)"/.exec(run)?.[1]?.trim().split(/\s+/).sort();
    expect(pgFiles).toEqual([
      'test/engine-swap-run-postgres.serial.test.ts', 'test/rust-cli-put.test.ts', 'test/rust-init-db-only.serial.test.ts',
    ]);
    expect(run).toContain('db=(env "DATABASE_URL=$GBRAIN_TEST_PG_URL")');
    expect(run).toContain('db=(env -u DATABASE_URL)');
    expect(run).toMatch(/"\$\{db\[@\]\}" bash scripts\/run-with-receipt\.sh rust-owner-swap/);
    expect(env.GBRAIN_TEST_ALLOW_DATABASE_URL).toBe('1');
    expect(Object.keys(job!.services ?? {})).toContain('postgres');
    // The swap checkpoint shells out to pg_dump and pg_restore; the step stops early when the runner lacks them.
    expect(testStep().run).toContain('command -v pg_dump pg_restore');
  });

  test('a lane that ran no test, or skipped one, fails the job', () => {
    const reads = (job!.steps ?? []).map(s => s.run ?? '').filter(r => r.includes('scripts/require-executed-tests.ts'));
    expect(reads.length).toBe(1);
    expect(reads[0]!.trim().split(/\s+/).pop()).toBe('rust-owner-swap');
  });

  test('a pull request that changes only one of the files selects the workflow', () => {
    const globs = workflow.on.pull_request.paths.map(p => new Bun.Glob(p));
    for (const file of FILES) expect([file, globs.some(g => g.match(file))]).toEqual([file, true]);
  });
});
