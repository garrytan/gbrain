/**
 * #11409 (R151 Community Wave #8, GST-6237): thin-client `gbrain upgrade` /
 * `gbrain post-upgrade` must skip local DB migrations cleanly without recording
 * failing/partial ledger rows, and recover stale partial/wedged `v0.60.31`
 * ledger rows left by prior upgrades.
 *
 * 1. Protects: thin-client `v0_60_31` orchestrator, `applyMigrations`,
 *    `gbrain post-upgrade --json`, and `describeMigrationFailure`.
 * 2. Fails when: a thin client hits "No database URL", records `partial` or
 *    `complete` in `completed.jsonl`, stays wedged on stale `v0.60.31` partials,
 *    or prints local-only recovery commands (`apply-migrations --force-retry` /
 *    `init --migrate-only`) refused on thin clients.
 * 3. Real seams: real CLI subprocess (`src/cli.ts post-upgrade`), real
 *    `v0_60_31.orchestrator`, real `applyMigrations`, real `migrationLedgerSummary`,
 *    and real `describeMigrationFailure` with isolated `GBRAIN_HOME`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { v0_60_31 } from '../src/commands/migrations/v0_60_31.ts';
import { applyMigrations } from '../src/commands/apply-migrations.ts';
import { describeMigrationFailure } from '../src/commands/upgrade.ts';
import { doctorReportRemote } from '../src/commands/doctor/report-remote.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadCompletedMigrations } from '../src/core/preferences.ts';
import { migrationLedgerSummary } from '../src/core/migration-ledger.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

function makeThinClientHome(prefix: string): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(
    join(home, '.gbrain', 'config.json'),
    JSON.stringify({
      engine: 'postgres',
      remote_mcp: {
        issuer_url: 'https://brain.example',
        mcp_url: 'https://brain.example/mcp',
        oauth_client_id: 'client-thin-11409',
      },
    }),
  );
  return home;
}

function writeLedger(home: string, rows: Array<Record<string, unknown>>): string {
  const dir = join(home, '.gbrain', 'migrations');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'completed.jsonl');
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

async function runPostUpgradeCli(home: string, extraArgs: string[] = []): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    GBRAIN_HOME: home,
    GBRAIN_DATABASE_URL: undefined,
    DATABASE_URL: undefined,
    GBRAIN_NO_AUTOPILOT_INSTALL: '1',
    GBRAIN_SKIP_REFERENCE_SWEEP: '1',
    GBRAIN_SKIP_STARTUP_HOOKS: '1',
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  const proc = Bun.spawn(
    [process.execPath, '--no-env-file', join(REPO, 'src/cli.ts'), 'post-upgrade', '--no-autopilot-install', '--json', ...extraArgs],
    { cwd: REPO, env: env as Record<string, string>, stdout: 'pipe', stderr: 'pipe' },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe('#11409: thin-client upgrade skips local DB migrations and recovers stale v0.60.31 wedges', () => {
  test('v0.60.31 orchestrator skips cleanly on a thin client without connecting to a database', async () => {
    const home = makeThinClientHome('gbrain-thin-11409-orch-');
    try {
      await withEnv({ HOME: home, GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
        const result = await v0_60_31.orchestrator({ yes: true, dryRun: false, noAutopilotInstall: true });
        expect(result.version).toBe('0.60.31');
        expect(result.status).toBe('complete');
        expect(result.phases).toEqual([
          { name: 'credential_projection', status: 'skipped', detail: 'thin_client' },
        ]);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('fresh thin-client post-upgrade exits 0, records no ledger rows, and emits no local DB errors', async () => {
    const home = makeThinClientHome('gbrain-thin-11409-fresh-');
    try {
      const res = await runPostUpgradeCli(home);
      expect(res.exitCode, res.stderr).toBe(0);
      const doc = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      expect(doc.status).toBe('ok');
      expect(doc.schema).toBe('skipped_thin_client');
      expect(res.stderr).not.toContain('No database URL');
      expect(res.stderr).not.toContain('gbrain init --migrate-only');
      expect(res.stderr).not.toContain('gbrain apply-migrations --force-retry');
      // Nothing written to completed.jsonl so a later host conversion still runs host migrations.
      const ledgerFile = join(home, '.gbrain', 'migrations', 'completed.jsonl');
      expect(existsSync(ledgerFile)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test('thin-client post-upgrade recovers an already-wedged v0.60.31 ledger cleanly and idempotently', async () => {
    const home = makeThinClientHome('gbrain-thin-11409-wedged-');
    try {
      const ledgerFile = writeLedger(home, [
        { ts: '2026-11-02T00:00:00.000Z', version: '0.53.0', status: 'complete' },
        { ts: '2026-11-02T00:00:01.000Z', version: '0.60.31', status: 'partial' },
        { ts: '2026-11-19T00:00:01.000Z', version: '0.60.31', status: 'partial' },
        { ts: '2026-12-10T00:00:01.000Z', version: '0.60.31', status: 'partial' },
      ]);

      const first = await runPostUpgradeCli(home);
      expect(first.exitCode, first.stderr).toBe(0);
      expect(first.stderr).not.toContain('No database URL');
      expect(first.stderr).not.toContain('gbrain apply-migrations --force-retry');

      await withEnv({ HOME: home, GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
        const summary = migrationLedgerSummary('0.60.999');
        expect(summary.wedged).not.toContain('0.60.31');
        expect(summary.partial).not.toContain('0.60.31');
        // Remains pending (not complete) so converting this machine into a host still runs v0.60.31.
        expect(summary.pending).toContain('0.60.31');
        const entries = loadCompletedMigrations().filter(e => e.version === '0.60.31');
        expect(entries.at(-1)?.status).toBe('retry');
        expect(entries.at(-1)?.reason).toBe('thin_client_no_local_db');
      });

      const lineCountAfterFirst = readFileSync(ledgerFile, 'utf8').trim().split('\n').length;
      const second = await runPostUpgradeCli(home);
      expect(second.exitCode, second.stderr).toBe(0);
      const lineCountAfterSecond = readFileSync(ledgerFile, 'utf8').trim().split('\n').length;
      expect(lineCountAfterSecond).toBe(lineCountAfterFirst);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test('thin-client with a single stale partial v0.60.31 row also recovers without marking complete', async () => {
    const home = makeThinClientHome('gbrain-thin-11409-partial-');
    try {
      writeLedger(home, [
        { ts: '2026-12-10T00:00:01.000Z', version: '0.60.31', status: 'partial' },
      ]);
      await withEnv({ HOME: home, GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
        const res = await applyMigrations(['--yes', '--non-interactive', '--no-autopilot-install']);
        expect(res.exitCode).toBe(0);
        const summary = migrationLedgerSummary('0.60.999');
        expect(summary.partial).not.toContain('0.60.31');
        expect(summary.wedged).not.toContain('0.60.31');
        expect(summary.pending).toContain('0.60.31');
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('thin-client preserves an existing complete v0.60.31 ledger row untouched', async () => {
    const home = makeThinClientHome('gbrain-thin-11409-complete-');
    try {
      const ledgerFile = writeLedger(home, [
        { ts: '2026-11-02T00:00:00.000Z', version: '0.60.31', status: 'complete' },
      ]);
      await withEnv({ HOME: home, GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
        const res = await applyMigrations(['--yes', '--non-interactive', '--no-autopilot-install']);
        expect(res.exitCode).toBe(0);
        const lines = readFileSync(ledgerFile, 'utf8').trim().split('\n');
        expect(lines).toHaveLength(1);
        expect(migrationLedgerSummary('0.60.999').pending).not.toContain('0.60.31');
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('describeMigrationFailure never prints refused local apply-migrations --force-retry on a thin client', async () => {
    const home = makeThinClientHome('gbrain-thin-11409-desc-');
    try {
      writeLedger(home, [
        { ts: '2026-11-02T00:00:01.000Z', version: '0.60.31', status: 'partial' },
        { ts: '2026-11-19T00:00:01.000Z', version: '0.60.31', status: 'partial' },
        { ts: '2026-12-10T00:00:01.000Z', version: '0.60.31', status: 'partial' },
      ]);
      await withEnv({ HOME: home, GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
        const line = await describeMigrationFailure(new Error('exit 1'), '0.60.834.0');
        expect(line).not.toContain('--force-retry');
        expect(line).toContain('brain host');
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('applyMigrations --migration 0.53.0 --dry-run --json preserves thin-client host-action preview', async () => {
    const home = makeThinClientHome('gbrain-thin-11409-0530-');
    try {
      const proc = Bun.spawn(
        [process.execPath, '-e', "import { applyMigrations } from './src/commands/apply-migrations.ts'; const r = await applyMigrations(['--migration', '0.53.0', '--dry-run', '--json']); process.exit(r.exitCode ?? 0);"],
        { cwd: REPO, env: { ...process.env, HOME: home, GBRAIN_HOME: home }, stdout: 'pipe', stderr: 'pipe' },
      );
      const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      expect(exitCode).toBe(0);
      const doc = JSON.parse(stdout) as { status: string; previews: Array<{ version: string; report: { status: string; pending_actions: string[] } }> };
      expect(doc.status).toBe('skipped_thin_client');
      expect(doc.previews).toHaveLength(1);
      expect(doc.previews[0]?.version).toBe('0.53.0');
      expect(doc.previews[0]?.report.status).toBe('action_required');
      expect(doc.previews[0]?.report.pending_actions[0]).toContain('host brain');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('unwritable ledger on thin-client recovery returns structured failure with client-valid recovery step', async () => {
    const home = makeThinClientHome('gbrain-thin-11409-ro-');
    const file = writeLedger(home, [
      { ts: '2026-11-02T00:00:01.000Z', version: '0.60.31', status: 'partial', phases: [{ name: 'connect', status: 'failed', detail: 'No database URL' }] },
      { ts: '2026-11-19T00:00:01.000Z', version: '0.60.31', status: 'partial', phases: [{ name: 'connect', status: 'failed', detail: 'No database URL' }] },
      { ts: '2026-12-10T00:00:01.000Z', version: '0.60.31', status: 'partial', phases: [{ name: 'connect', status: 'failed', detail: 'No database URL' }] },
    ]);
    const migDir = join(home, '.gbrain', 'migrations');
    chmodSync(file, 0o444);
    chmodSync(migDir, 0o555);
    try {
      if (process.getuid?.() !== 0) {
        await withEnv({ HOME: home, GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
          const res = await applyMigrations(['--yes', '--non-interactive']);
          expect(res.exitCode).toBe(1);
          expect(res.failure?.suggestion).toContain('gbrain post-upgrade');
          expect(res.failure?.suggestion).not.toContain('apply-migrations --yes');
        });
      }
    } finally {
      chmodSync(migDir, 0o755);
      chmodSync(file, 0o644);
      rmSync(home, { recursive: true, force: true });
    }
  });

});

describe('#11409: remote doctor ignores thin_client_no_local_db retry marker', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => {
    await engine.disconnect();
  });

  test('doctorReportRemote does not warn about host migrations after thin-client stale v0.60.31 retry marker', async () => {
    const home = makeThinClientHome('gbrain-thin-11409-doc-');
    try {
      writeLedger(home, [
        { ts: '2026-11-02T00:00:01.000Z', version: '0.60.31', status: 'partial', phases: [{ name: 'connect', status: 'failed', detail: 'No database URL' }] },
        { ts: '2026-12-10T00:00:01.000Z', version: '0.60.31', status: 'retry', reason: 'thin_client_no_local_db' },
      ]);
      await withEnv({ HOME: home, GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
        const report = await doctorReportRemote(engine, { remote: true });
        const migCheck = report.checks.find(c => c.name === 'minions_migration');
        expect(migCheck).toBeUndefined();
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
