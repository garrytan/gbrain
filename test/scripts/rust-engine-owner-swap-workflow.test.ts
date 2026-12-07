import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { load } from 'js-yaml';

// Test files that load the built Rust addon skip themselves when it is missing, so they run only in a job that has
// the addon. For a long time no workflow named many of them, so each skipped everywhere and a break in the engine
// swap, the owner client, export, init, migrate, register-client, put, owner cleanup, generation, refusal and
// migration-adoption paths showed nowhere. rust-engine.yml's owner-swap job runs them. These checks keep that job
// from going quiet again: every addon-gated test file outside test/engine-parity/ is run by rust-engine.yml or is on
// the explicit allowlist below (each line names the part that owns the file), every file the owner-swap job runs is
// run once, in its own Bun process, with the addon required, and a pull request that changes only one of them
// selects the workflow.
type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string> };
type Job = { needs?: string | string[]; if?: string; 'runs-on'?: string; strategy?: { 'fail-fast'?: boolean; matrix?: { shard?: number[] } }; services?: Record<string, { image?: string }>; steps?: Step[] };
type Workflow = { on: { pull_request: { paths: string[] }; push: { paths: string[] } }; jobs: Record<string, Job> };

const root = join(import.meta.dir, '../..');
const workflow = load(readFileSync(join(root, '.github/workflows/rust-engine.yml'), 'utf8')) as Workflow;
const job = workflow.jobs['owner-swap'];

// The twelve files the first version of the job ran; the job runs more now (see ALLOWLIST and the coverage test).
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

const ownerSwapFiles = (): string[] => [...(testStep().run ?? '').matchAll(/^\s+(test\/\S+\.test\.ts)\s*$/gm)].map(m => m[1]!);

// An addon-gated test file reads the built addon's path or the "addon required" flag in code (comment lines do not
// count). The engine-parity files take their Rust arm from the parity lanes; the workflow-structure checks in
// test/scripts read the names as text.
const GATE = /process\.env\.(GBRAIN_TEST_RUST_ADDON_REQUIRED|GBRAIN_TEST_REQUIRE_RUST_ADDON)\b|rustArmAddonPath\(|['"]target['"],\s*['"]addon['"]|rust\/target\/addon/;
const codeOf = (file: string): string => readFileSync(join(root, file), 'utf8').split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
const isAddonGated = (file: string): boolean => GATE.test(codeOf(file));
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : walk(path);
    return [path];
  });
}
let gatedScan: string[] | null = null;
const addonGatedFiles = (): string[] =>
  (gatedScan ??= walk(join(root, 'test')).map(f => relative(root, f)).filter(f => f.endsWith('.test.ts') && !f.startsWith('test/engine-parity/') && !f.startsWith('test/scripts/') && isAddonGated(f)).sort());

// What a workflow runs: the text of every step's run script (comments in the YAML are not run).
// Returned as the set of words, so a path counts only when it is a whole word of a script.
const runWords = (file: string): Set<string> => {
  const w = load(readFileSync(join(root, '.github/workflows', file), 'utf8')) as Workflow;
  const text = Object.values(w.jobs).flatMap(j => (j.steps ?? []).map(s => s.run ?? '')).join('\n');
  return new Set(text.split(/[\s"'=]+/));
};

// Addon-gated files that rust-engine.yml does not run, each with the part that owns it. A new gated file that is
// not run by rust-engine.yml and not listed here fails the coverage test: run it in the owner-swap job, or list it
// here with its owner and the reason. An entry whose file is now run by rust-engine.yml, or that is no longer
// gated, fails too, so this list only shrinks. "rust-addon-required.yml" entries are checked against that
// workflow's own steps, which already run the file with the addon required.
const ALLOWLIST: Record<string, string> = {
  'test/backup-restore-brain-id.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/backup-rust-cli.serial.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/backup-rust-older-format.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/backup-rust-preflight.test.ts': 'parts 5-7: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/backup-rust-restore-interrupt.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/backup-rust-roundtrip.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/doctor-rust-owner-client.serial.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/e2e/shadow-follow-no-delay.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/e2e/shadow-seed-state.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/init-force-engine-preservation.test.ts': 'master: no workflow runs it yet; it skips without the addon',
  'test/rust-embedding-vector-presence.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/rust-engine-addon-loader.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/rust-engine-restore-safety.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/rust-engine-spelling-probe-purge.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/rust-engine-spend-rollback.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/rust-fence-holds.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/rust-jsonb-key-order.serial.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/rust-missing-store-read-commands.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/shadow-follow-no-delay.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/shadow-replay.serial.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/shadow-seed-state.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
  'test/token-member-cli-parity.serial.test.ts': 'parts 5-7: no workflow runs it yet; it skips without the addon',
  'test/whoami-shared-owner-change.test.ts': 'master: run by rust-addon-required.yml (it requires the addon), not by this workflow',
};

describe('Rust engine workflow: the owner-swap job runs the addon-gated engine swap, owner client and export files', () => {
  test('each file the job runs exists and is a test that loads the built addon and skips without it', () => {
    expect(ownerSwapFiles().length).toBeGreaterThanOrEqual(FILES.length);
    for (const file of ownerSwapFiles()) {
      expect(existsSync(join(root, file))).toBe(true);
      expect([file, isAddonGated(file)]).toEqual([file, true]);
    }
  });

  test('the job exists, takes the addon from linux-addon, runs on Linux only in three shards and skips the schedule', () => {
    expect(job).toBeDefined();
    expect([job!.needs].flat()).toContain('linux-addon');
    expect(job!.if).toBe("github.event_name != 'schedule'");
    expect(job!['runs-on']).toBe('ubuntu-latest');
    // Three shards on three runners (the files take about half an hour in one process); one failing shard does not
    // cancel the others, and no macOS cell exists.
    expect(job!.strategy).toEqual({ 'fail-fast': false, matrix: { shard: [1, 2, 3] } });
    const uses = (job!.steps ?? []).map(s => s.uses ?? '');
    expect(uses.some(u => u.startsWith('actions/download-artifact@'))).toBe(true);
    expect(uses.some(u => u.startsWith('actions/cache/restore@'))).toBe(true);
  });

  test('runs every file exactly once, each in its own Bun process with an explicit timeout and the receipt lane', () => {
    const run = testStep().run!;
    const listed = [...run.matchAll(/^\s+(test\/\S+\.test\.ts)\s*$/gm)].map(m => m[1]!);
    expect(new Set(listed).size).toBe(listed.length);
    for (const file of FILES) expect(listed).toContain(file);
    expect(listed.length).toBeGreaterThanOrEqual(FILES.length);
    const invocations = run.match(/run-with-receipt\.sh rust-owner-swap .* -- bun test --timeout=\d+ "\$file"/g) ?? [];
    expect(invocations.length).toBe(1);
    // One invocation inside a loop over the list: no file shares a process with another.
    expect(run).toMatch(/for file in "\$\{files\[@\]\}"; do/);
    // Each shard takes every third file of the list, which is longest file first.
    expect(run).toContain('[ $(( (index - 1) % SHARDS + 1 )) = "$SHARD" ] || continue');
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
      'test/engine-swap-run-postgres.serial.test.ts', 'test/rust-cli-put.test.ts', 'test/rust-derived-generations.test.ts',
      'test/rust-fence-generations.test.ts', 'test/rust-generation-fence-evidence.test.ts', 'test/rust-generation-fence-restore.test.ts',
      'test/rust-generation-managed.test.ts', 'test/rust-generation-publish.test.ts', 'test/rust-generation-repair.test.ts',
      'test/rust-generation-scrub.test.ts', 'test/rust-init-db-only.serial.test.ts', 'test/rust-init-embedding-width.serial.test.ts',
      'test/rust-init-first-run-migrations.serial.test.ts', 'test/rust-remember-embedding-config.serial.test.ts',
      'test/single-consumer-second-process.serial.test.ts',
    ]);
    // The receipt-compaction file's Rust cases run only with the Rust arm on.
    expect(/arm_files="([^"]*)"/.exec(run)?.[1]?.trim()).toBe('test/rust-receipt-compaction-refusal.test.ts');
    expect(run).toContain('db=(env -u DATABASE_URL GBRAIN_TEST_RUST_ARM=1)');
    expect(run).toContain('db=(env "DATABASE_URL=$GBRAIN_TEST_PG_URL")');
    expect(run).toContain('db=(env -u DATABASE_URL)');
    expect(run).toMatch(/"\$\{db\[@\]\}" bash scripts\/run-with-receipt\.sh rust-owner-swap/);
    expect(env.GBRAIN_TEST_ALLOW_DATABASE_URL).toBe('1');
    expect(env.SHARD).toBe('${{ matrix.shard }}');
    expect(env.SHARDS).toBe('3');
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
    for (const file of ownerSwapFiles()) expect([file, globs.some(g => g.match(file))]).toEqual([file, true]);
  });
});

describe('Rust engine workflow: every addon-gated test outside test/engine-parity is run or owned', () => {
  test('finds the addon-gated files (a scan that found none would let every file through)', () => {
    expect(addonGatedFiles().length).toBeGreaterThan(100);
    for (const file of FILES) expect(addonGatedFiles()).toContain(file);
  });

  test('every addon-gated test file is run by rust-engine.yml or is on the allowlist with its owner', () => {
    const run = runWords('rust-engine.yml');
    const unowned = addonGatedFiles().filter(f => !run.has(f) && !(f in ALLOWLIST));
    expect(unowned).toEqual([]);
  });

  test('every allowlist entry is a real addon-gated file that rust-engine.yml still does not run, with its owner named', () => {
    const run = runWords('rust-engine.yml');
    const required = runWords('rust-addon-required.yml');
    const gated = new Set(addonGatedFiles());
    for (const [file, why] of Object.entries(ALLOWLIST)) {
      expect([file, gated.has(file)]).toEqual([file, true]);
      expect([file, run.has(file)]).toEqual([file, false]);
      expect(why).toMatch(/^(parts 5-7|master|part 8|part 9)\b/);
      if (why.includes('rust-addon-required.yml')) expect([file, required.has(file)]).toEqual([file, true]);
    }
  });
});
