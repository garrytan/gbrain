import { describe, test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { RUST_DEFERRED_MIGRATION, RUST_FRESH_STEP_REASONS, rustFreshStepHeld, type RustFreshStep } from '../src/commands/migrations/rust-fresh-skip.ts';
import { SHARED_CONTENT_MIGRATION_VERSION } from '../src/commands/migrations/shared-content.ts';
import { setupMigrationsLine, type SetupMigrationsOutcome } from '../src/commands/setup-migrations.ts';

const cli = resolve(import.meta.dir, '../src/cli.ts');
const TARGET = detectAddonTarget();
const addon = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = existsSync(addon);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`Required Rust test addon ${addon} is unavailable`);

const SETUP = ['0.11.0', '0.14.0', '0.22.4', '0.28.0', '0.53.0'];
/** The deferred-migration notice init and apply-migrations both print, word for word. It names no command that cannot finish on Rust. */
const NOTICE = '0.53.0 left pending because the Rust store cannot run the shared-skills inventory yet (rust_store_defers_shared_skills_inventory). Nothing to run now: it runs on the first `gbrain upgrade` to a release whose Rust store can run that step.';
const STEPS = Object.keys(RUST_FRESH_STEP_REASONS) as RustFreshStep[];

describe('the Rust fresh-install step predicate', () => {
  test('is false for PGLite, Postgres and an unconfigured brain, whatever is pending', () => {
    for (const engine of ['pglite', 'postgres', undefined]) {
      for (const step of STEPS) expect(rustFreshStepHeld(step, engine, SETUP)).toBe(false);
    }
  });

  test('holds on Rust only while that step\'s own migration is pending on a fresh install', () => {
    for (const step of STEPS) {
      const version = step.split(':')[0];
      expect(rustFreshStepHeld(step, 'rust', SETUP)).toBe(true);
      expect(rustFreshStepHeld(step, 'rust', SETUP.filter(v => v !== version))).toBe(false);
      expect(rustFreshStepHeld(step, 'rust', [])).toBe(false);
    }
  });

  test('the deferred migration is the shared-skills content migration', () => {
    expect(RUST_DEFERRED_MIGRATION).toBe(SHARED_CONTENT_MIGRATION_VERSION);
    expect(STEPS).toContain(`${RUST_DEFERRED_MIGRATION}:inventory` as RustFreshStep);
  });
});

describe('the init migrations line', () => {
  const base: SetupMigrationsOutcome = { pending: SETUP, applied: SETUP.slice(0, 4), failed: null, left: ['0.53.0'], hostFiles: [], deferred: ['0.53.0'] };

  test('names the deferred migration, its reason and when it runs, not a command that cannot finish', () => {
    const line = setupMigrationsLine('init', 14, SETUP, base);
    expect(line).toBe('[init] Migrations: 14 recorded as not needed on a new brain; 4 setup migration(s) applied by init'
      + ` without installing services (0.11.0, 0.14.0, 0.22.4, 0.28.0); ${NOTICE}`);
    expect(line).not.toContain('apply-migrations');
  });

  test('keeps the PGLite and Postgres wording when nothing is deferred', () => {
    const none = { ...base, applied: SETUP, left: [], deferred: [] };
    expect(setupMigrationsLine('init', 14, SETUP, none)).toBe('[init] Migrations: 14 recorded as not needed on a new brain; 5 setup migration(s) applied by init'
      + ' without installing services (0.11.0, 0.14.0, 0.22.4, 0.28.0, 0.53.0); none pending.');
    const left = { ...base, applied: SETUP.slice(0, 3), left: ['0.28.0'], deferred: [] };
    expect(setupMigrationsLine('init', 14, SETUP, left)).toEndWith('; 1 still pending (0.28.0). Finish setup: gbrain apply-migrations --yes --no-autopilot-install');
  });

  test('a failure still reads as a failure when a migration is deferred', () => {
    const failed = { ...base, applied: ['0.11.0'], failed: 'migration_failed', left: ['0.14.0', '0.22.4', '0.28.0', '0.53.0'] };
    expect(setupMigrationsLine('init', 14, SETUP, failed)).toContain('and one failed (migration_failed); 4 still pending');
  });
});

/** Black-box CLI run in an isolated HOME with no provider keys and no inherited environment. */
async function gbrain(home: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn(['bun', '--no-env-file', cli, ...args], {
    cwd: home, env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp',
      GBRAIN_RUST_ENGINE_ADDON: addon, GBRAIN_NO_ONBOARD_NUDGE: '1' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

type LedgerRow = { ts?: string; version: string; status: string; fresh_install?: boolean; phases: Array<{ name: string; status: string; reason?: string; detail?: string }> };
const ledgerText = (home: string): string => readFileSync(join(home, '.gbrain/migrations/completed.jsonl'), 'utf8');
const ledger = (home: string): LedgerRow[] => ledgerText(home).trim().split('\n').map(l => JSON.parse(l));
/** One ledger row as bytes, without its timestamp and with the brain's home replaced, so two brains' rows compare byte for byte. */
const rowBytes = (home: string, row: LedgerRow | object): string => JSON.stringify({ ...row, ts: undefined }).replaceAll(home, '<home>');
const setupRow = (home: string, version: string): LedgerRow => ledger(home).find(row => row.version === version && !row.fresh_install)!;

describe.skipIf(!HAVE_ADDON)('gbrain init --rust and the setup migrations', () => {
  test('exits 0, records each skipped step with its reason, and leaves 0.53.0 pending with no ledger entry', async () => {
    const home = mkdtempSync('/var/tmp/gbrain-rust-init-fresh-');
    try {
      const r = await gbrain(home, ['init', '--rust', '--non-interactive', '--json']);
      expect({ code: r.code, err: r.err }).toMatchObject({ code: 0 });
      expect(r.err).toContain('0.53.0 left pending because the Rust store cannot run the shared-skills inventory yet (rust_store_defers_shared_skills_inventory)');
      const { setup_migrations } = JSON.parse(r.out).first_value;
      expect(setup_migrations).toEqual({ applied: ['0.11.0', '0.14.0', '0.22.4', '0.28.0'], pending: ['0.53.0'] });
      const rows = ledger(home).filter(row => !row.fresh_install);
      const reasons = Object.fromEntries(rows.flatMap(row => row.phases.filter(p => p.reason).map(p => [`${row.version}:${p.name}`, `${p.status} ${p.reason}`])));
      expect(reasons).toEqual({
        '0.11.0:smoke': 'skipped rust_engine_runs_no_minion_worker',
        '0.22.4:audit': 'skipped no_sources_registered',
      });
      // C1's extractor runs on Rust (61bb445f93), so the backfill is SQL's own result on a new brain.
      expect(setupRow(home, '0.28.0').phases.find(p => p.name === 'backfill')).toMatchObject({ status: 'complete',
        detail: 'extract-takes scanned 0 pages; 0 had fenced takes; upserted 0 rows' });
      expect(rows.map(row => `${row.version} ${row.status}`)).toEqual(['0.11.0 complete', '0.14.0 complete', '0.22.4 complete', '0.28.0 complete']);
      expect(ledger(home).some(row => row.version === '0.53.0')).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 300_000);

  test('the 0.14.0 row and the 0.28.0 schema phase are byte-identical to a new PGLite brain', async () => {
    const rust = mkdtempSync('/var/tmp/gbrain-rust-init-same-');
    const pglite = mkdtempSync('/var/tmp/gbrain-pglite-init-same-');
    try {
      expect((await gbrain(rust, ['init', '--rust', '--non-interactive', '--json'])).code).toBe(0);
      expect((await gbrain(pglite, ['init', '--pglite', '--non-interactive', '--json'])).code).toBe(0);
      expect(rowBytes(rust, setupRow(rust, '0.14.0'))).toBe(rowBytes(pglite, setupRow(pglite, '0.14.0')));
      const schema = (home: string) => setupRow(home, '0.28.0').phases.find(p => p.name === 'schema')!;
      expect(rowBytes(rust, schema(rust))).toBe(rowBytes(pglite, schema(pglite)));
    } finally {
      rmSync(rust, { recursive: true, force: true });
      rmSync(pglite, { recursive: true, force: true });
    }
  }, 300_000);

  test('apply-migrations after init defers 0.53.0 every run: exit 0, the same notice, no ledger row and no wedge', async () => {
    const home = mkdtempSync('/var/tmp/gbrain-rust-init-defer-');
    try {
      const init = await gbrain(home, ['init', '--rust', '--non-interactive', '--json']);
      expect(init.code).toBe(0);
      expect(init.err).toContain(NOTICE);
      const before = ledgerText(home);
      for (let run = 1; run <= 4; run++) {
        const r = await gbrain(home, ['apply-migrations', '--yes', '--no-autopilot-install']);
        expect({ run, code: r.code, err: r.err }).toMatchObject({ run, code: 0 });
        expect(r.err).toContain(NOTICE);
        expect(`${r.out}${r.err}`).not.toContain('Applying migration v0.53.0');
        expect(ledgerText(home)).toBe(before);
      }
      expect(ledger(home).some(row => row.version === '0.53.0')).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 600_000);

  test('any other failing setup migration still makes init exit 1', async () => {
    const home = mkdtempSync('/var/tmp/gbrain-rust-init-fresh-fail-');
    try {
      mkdirSync(join(home, '.gbrain', 'migrations', 'pending-host-work.jsonl'), { recursive: true });
      const r = await gbrain(home, ['init', '--rust', '--non-interactive', '--json']);
      const { setup_migrations } = JSON.parse(r.out).first_value;
      expect(setup_migrations.failed).toBe('migration_failed');
      expect(r.err).toContain('one failed (migration_failed)');
      expect(r.code).toBe(1);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 300_000);
});
