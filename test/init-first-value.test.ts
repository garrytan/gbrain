/**
 * GST-4182 A5b/A5c: a fresh `gbrain init` finishes the setup migrations a new
 * brain starts with (setup's fresh-brain policy, src/commands/setup-migrations.ts)
 * and checks memory on a throwaway brain it then deletes, so the user's brain
 * gets no test fact (src/commands/init-first-value.ts).
 *
 * Authoring gate:
 *  1. Protects: a new brain lists no setup migration as pending and holds their
 *     effects (the minion_mode preference, the shared-skills checkpoint, the
 *     v0.22.4 audit), not just a ledger count; a host AGENTS.md keeps v0.11.0
 *     pending and untouched; the readout names engine, path, keys, migrations,
 *     the memory check and the hosted option once; the check brain is deleted
 *     and the user's brain holds no check fact; --json carries first_value.
 *  2. Fails on: init leaving "5 setup migration(s) pending"; a migration
 *     recorded without its effect; a check fact in the user's brain; a check
 *     brain left on disk; a failed recall reported as passed.
 *  3. Backends: PGLite repo-less (the keyless default) and git-backed (--git);
 *     Postgres in test/e2e/init-first-value-postgres.test.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { PROVIDER_ENV_KEYS } from './helpers/provider-env.ts';
import { withEnv } from './helpers/with-env.ts';
import { memoryCheck } from '../src/commands/init-first-value.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** A temp HOME = GBRAIN_HOME and a private TMPDIR, so the check brain's temp home is visible to the test. */
function box() {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-first-value-'));
  roots.push(root);
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  return { root, home, tmp };
}
/** The step under test runs: the preload's skip is unset, keys are scrubbed. */
const envFor = (b: { tmp: string }) => ({ GBRAIN_INIT_SKIP_FIRST_RUN: undefined, TMPDIR: b.tmp, ...Object.fromEntries(PROVIDER_ENV_KEYS.map(k => [k, undefined])) });
const init = (b: ReturnType<typeof box>, args: string[]) => runCli(['init', '--pglite', '--no-embedding', ...args], { home: b.home, cwd: b.home, env: envFor(b), timeoutMs: 180_000 });
const cli = (b: ReturnType<typeof box>, args: string[]) => runCli(args, { home: b.home, cwd: b.home, env: envFor(b), timeoutMs: 120_000 });

async function pendingSetupMigrations(b: ReturnType<typeof box>): Promise<string[]> {
  const r = await cli(b, ['apply-migrations', '--list', '--json']);
  return JSON.parse(r.stdout).plan.pending_fresh_install;
}
function ledger(b: ReturnType<typeof box>): Array<{ version: string; status: string; fresh_install?: boolean; phases?: Array<{ name: string }> }> {
  return readFileSync(join(b.home, '.gbrain', 'migrations', 'completed.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}
const SETUP_LINE = /\[init\] Migrations: \d+ recorded as not needed on a new brain; (\d+) setup migration\(s\) applied by init without installing services \(([^)]+)\); none pending\./;

describe('gbrain init on a new brain: setup migrations and the first-run memory check', () => {
  test('repo-less PGLite: none pending with their effects, the readout, no check fact and no check brain left', async () => {
    const b = box();
    const r = await init(b, []);
    expect(r.exitCode, r.stderr).toBe(0);
    const applied = r.stderr.match(SETUP_LINE);
    expect(applied, r.stderr).not.toBeNull();
    expect(r.stdout + r.stderr).not.toContain('setup migration(s) pending');
    expect(await pendingSetupMigrations(b)).toEqual([]);

    expect(JSON.parse(readFileSync(join(b.home, '.gbrain', 'preferences.json'), 'utf8')).minion_mode).toBe('pain_triggered');
    expect(existsSync(join(b.home, '.gbrain', 'migrations', 'v0.22.4-audit.json'))).toBe(true);
    const finished = ledger(b).filter(e => applied![2]!.split(', ').includes(e.version) && !e.fresh_install);
    expect(new Set(finished.map(e => e.version)).size).toBe(Number(applied![1]));
    expect(finished.every(e => e.status === 'complete')).toBe(true);
    expect(finished.find(e => e.version === '0.53.0')?.phases?.[0]?.name).toBe('content-checkpoints');

    expect(r.stdout).toContain(`  Engine: PGLite (local Postgres), brain at ${join(b.home, '.gbrain', 'brain.pglite')}`);
    expect(r.stdout).toContain('  Keys: none (keyless: keyword search, and nothing leaves this machine)');
    expect(r.stdout).toContain('  Setup migrations: ' + applied![1] + ' applied; none pending.');
    expect(r.stdout).toMatch(/ {2}Memory check: passed: a throwaway check brain saved a note and recalled it \([\d.]+ s\), then was deleted; your brain holds no test fact\./);
    expect((r.stdout + r.stderr).match(/\[hosted_option\]|Hosted option:/g)).toHaveLength(2);
    expect((r.stdout + r.stderr).match(/gbrain\.io\/\?ref=/g)).toEqual(['gbrain.io/?ref=']);
    expect(r.stdout).toContain('https://gbrain.io/?ref=cli-init');
    expect(r.stdout.indexOf('Memory check:')).toBeLessThan(r.stdout.indexOf('→ Do this next'));
    expect(r.stdout).not.toContain('gbrain remember "gbrain install check"');

    expect(readdirSync(b.tmp).filter(n => n.startsWith('gbrain-first-run-check-'))).toEqual([]);
    const recall = await cli(b, ['recall', '--query', 'first-run memory check', '--json']);
    expect(JSON.parse(recall.stdout)).toMatchObject({ facts: [], total: 0 });
  }, 300_000);

  test('git-backed PGLite with --json: first_value carries the migrations and a passed check', async () => {
    const b = box();
    const r = await init(b, ['--git', '--json']);
    expect(r.exitCode, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.content.repository_kind).toBe('git');
    expect(doc.first_value).toMatchObject({ setup_migrations: { pending: [] }, memory_check: { status: 'passed', check_brain_deleted: true } });
    expect(doc.first_value.setup_migrations.applied.length).toBeGreaterThan(0);
    expect(r.stderr).toMatch(SETUP_LINE);
    expect(await pendingSetupMigrations(b)).toEqual([]);
    expect(readdirSync(b.tmp).filter(n => n.startsWith('gbrain-first-run-check-'))).toEqual([]);
  }, 300_000);

  test('a host AGENTS.md v0.11.0 would edit keeps v0.11.0 pending with the hand-off; the file is untouched', async () => {
    const b = box();
    mkdirSync(join(b.home, '.claude'), { recursive: true });
    writeFileSync(join(b.home, '.claude', 'AGENTS.md'), '# my agent\n');
    const r = await init(b, ['--json']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stderr).toContain(`0.11.0 left pending because it edits ${join(b.home, '.claude', 'AGENTS.md')}, which init does not own. Finish it: gbrain apply-migrations --yes --no-autopilot-install`);
    expect(readFileSync(join(b.home, '.claude', 'AGENTS.md'), 'utf8')).toBe('# my agent\n');
    expect(await pendingSetupMigrations(b)).toEqual(['0.11.0']);
    expect(JSON.parse(r.stdout).first_value.setup_migrations.pending).toEqual(['0.11.0']);
  }, 300_000);

  test('an exported DATABASE_URL does not redirect the migrations: they run on the PGLite brain init created', async () => {
    const b = box();
    const r = await runCli(['init', '--pglite', '--no-embedding', '--json'], { home: b.home, cwd: b.home, env: { ...envFor(b), DATABASE_URL: 'postgresql://gbrain:gbrain@127.0.0.1:1/not_this_brain' }, timeoutMs: 180_000 });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).first_value.setup_migrations).toMatchObject({ pending: [] });
    expect(r.stderr).toMatch(SETUP_LINE);
  }, 300_000);

  test('a database URL in the brain home .env does not redirect the migrations either', async () => {
    const b = box();
    mkdirSync(join(b.home, '.gbrain'), { recursive: true });
    writeFileSync(join(b.home, '.gbrain', '.env'), 'GBRAIN_DATABASE_URL=postgresql://gbrain:gbrain@127.0.0.1:1/not_this_brain\nGBRAIN_JOB_CHILD_CLI=' + join(b.root, 'not-gbrain') + '\n');
    const r = await init(b, ['--json']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).first_value.setup_migrations).toMatchObject({ pending: [] });
  }, 300_000);

  test('a relative --path: the migrations run on the brain init created at that path', async () => {
    const b = box();
    const r = await init(b, ['--path', 'my-brain.pglite', '--json']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).first_value.setup_migrations).toMatchObject({ pending: [] });
    expect(r.stderr).toMatch(SETUP_LINE);
    expect(existsSync(join(b.home, '.gbrain', 'my-brain.pglite'))).toBe(false);
  }, 300_000);

  test('a worker child-CLI override or an inherited brain pin redirects neither the memory check nor the migrations', async () => {
    const b = box();
    const r = await runCli(['init', '--pglite', '--no-embedding', '--json'], { home: b.home, cwd: b.home, env: { ...envFor(b), GBRAIN_JOB_CHILD_CLI: join(b.root, 'not-gbrain'), GBRAIN_BRAIN_ID: 'not-this-brain' }, timeoutMs: 180_000 });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).first_value).toMatchObject({ setup_migrations: { pending: [] }, memory_check: { status: 'passed', check_brain_deleted: true } });
  }, 300_000);

  test('GBRAIN_INIT_SKIP_FIRST_RUN=1 keeps the output from before: pending with the finishing command, no check, no first_value', async () => {
    const b = box();
    const r = await runCli(['init', '--pglite', '--no-embedding', '--json'], { home: b.home, cwd: b.home, env: { ...envFor(b), GBRAIN_INIT_SKIP_FIRST_RUN: '1' }, timeoutMs: 180_000 });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/\[init\] Migrations: \d+ recorded as not needed on a new brain; \d+ setup migration\(s\) pending \([^)]+\)\. Finish setup: gbrain apply-migrations --yes --no-autopilot-install/);
    expect(JSON.parse(r.stdout).first_value).toBeUndefined();
    expect((await pendingSetupMigrations(b)).length).toBeGreaterThan(0);
  }, 300_000);
});

describe('gbrain init when a setup migration fails', () => {
  test('fresh init exits 1 after reporting the failure in JSON and stderr', async () => {
    const b = box();
    mkdirSync(join(b.home, '.gbrain', 'migrations', 'pending-host-work.jsonl'), { recursive: true });
    const r = await init(b, ['--db-only', '--non-interactive', '--json']);
    const { setup_migrations } = JSON.parse(r.stdout).first_value;
    expect(setup_migrations.failed).toBe('migration_failed');
    expect(setup_migrations.pending.length).toBeGreaterThan(0);
    expect(r.stderr).toContain('one failed (migration_failed)');
    expect(r.exitCode).toBe(1);
  }, 300_000);
});

describe('memoryCheck', () => {
  /** A stand-in CLI: init and remember succeed; recall prints RECALL; FAIL=<verb> makes that verb exit 1. */
  function fakeCli(root: string): string {
    const bin = join(root, 'fake-gbrain');
    writeFileSync(bin, [
      '#!/bin/sh',
      'verb="$1"; [ "$1" = "--brain" ] && verb="$3"',
      '[ "$verb" = "$FAIL" ] && { echo "boom: $verb" >&2; exit 1; }',
      'case "$verb" in recall) printf "%s" "$RECALL" ;; *) echo "{}" ;; esac',
    ].join('\n') + '\n');
    chmodSync(bin, 0o755);
    return bin;
  }

  test('a recall that does not return the nonce fails the check; a failing step names itself; the check brain is deleted every time', async () => {
    const b = box();
    const bin = fakeCli(b.root);
    await withEnv({ TMPDIR: b.tmp, RECALL: '{"facts":[{"fact":"some other note"}]}' }, async () => {
      expect(await memoryCheck([bin])).toMatchObject({ status: 'failed', code: 'nonce_not_recalled', check_brain_deleted: true });
      expect(readdirSync(b.tmp)).toEqual([]);
    });
    await withEnv({ TMPDIR: b.tmp, FAIL: 'remember' }, async () => {
      const failed = await memoryCheck([bin]);
      expect(failed).toMatchObject({ status: 'failed', code: 'check_remember_failed', check_brain_deleted: true });
      expect(failed.message).toContain('boom: remember');
    });
    expect(readdirSync(b.tmp)).toEqual([]);
  });

  test('a temp directory it cannot write fails the check instead of throwing', async () => {
    const b = box();
    const bin = fakeCli(b.root);
    await withEnv({ TMPDIR: join(b.root, 'missing', 'tmp') }, async () => {
      expect(await memoryCheck([bin])).toMatchObject({ status: 'failed', code: 'check_failed', check_brain_deleted: true });
    });
  });
});

test('the printed next step: a first setup with its hooks, and the recorded hooks choice where setup ran before', () => {
  const b = box();
  const bin = join(b.root, 'gbrain');
  writeFileSync(bin, '#!/bin/sh\n');
  chmodSync(bin, 0o755);
  mkdirSync(join(b.home, '.gbrain'));
  writeFileSync(join(b.home, '.gbrain', 'config.json'), '{"engine":"pglite"}');
  // In its own process: Bun.which reads the PATH a process started with.
  const line = () => Bun.spawnSync([process.execPath, '--no-env-file', '-e', `console.log((await import(${JSON.stringify(join(import.meta.dir, '../src/commands/init-first-run.ts'))})).harnessRegistrationCommand())`],
    { cwd: b.home, env: { HOME: b.home, GBRAIN_HOME: b.home, PATH: `${b.root}:/usr/bin:/bin` } }).stdout.toString().trim();
  expect(line()).toBe(`gbrain setup claude-code --gbrain-bin ${bin}`);
  writeFileSync(join(b.home, '.gbrain-connection-claude-code-gbrain.json'), JSON.stringify({ harness: 'claude-code', name: 'gbrain', status: 'installed', connection: 'local-stdio', setup_receipt_version: 1, gbrain_home: join(b.home, '.gbrain'), launcher: bin, consent: { wiring_scope: { value: { scope: 'user', hooks: 'none' } } } }));
  expect(line()).toBe(`gbrain setup claude-code --no-hooks --gbrain-bin ${bin}`);
}, 60_000);
