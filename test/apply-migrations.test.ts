/**
 * Tests for `gbrain apply-migrations` — the migration runner CLI.
 *
 * Unit-scope: exercises the pure helpers (parseArgs, indexCompleted, buildPlan,
 * statusForVersion). End-to-end integration against real orchestrators is
 * covered by test/e2e/migration-flow.test.ts (Lane C-5).
 */

import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testing } from '../src/commands/apply-migrations.ts';
import { help as applyMigrationsHelp } from '../src/cli/help/apply-migrations.ts';
import { validateCommandFlags } from '../src/cli/flag-validation.ts';
import type { CompletedMigrationEntry } from '../src/core/preferences.ts';

const { parseArgs, indexCompleted, buildPlan, statusForVersion, resolveSchemaBehind } = __testing;

describe('parseArgs', () => {
  test('default flags', () => {
    const a = parseArgs([]);
    expect(a.list).toBe(false);
    expect(a.dryRun).toBe(false);
    expect(a.yes).toBe(false);
    expect(a.nonInteractive).toBe(false);
    expect(a.mode).toBeUndefined();
    expect(a.specificMigration).toBeUndefined();
    expect(a.hostDir).toBeUndefined();
    expect(a.noAutopilotInstall).toBe(false);
  });

  test('--list / --dry-run / --yes / --non-interactive', () => {
    expect(parseArgs(['--list']).list).toBe(true);
    expect(parseArgs(['--dry-run']).dryRun).toBe(true);
    expect(parseArgs(['--yes']).yes).toBe(true);
    expect(parseArgs(['--non-interactive']).nonInteractive).toBe(true);
  });

  test('--mode accepts valid values', () => {
    expect(parseArgs(['--mode', 'always']).mode).toBe('always');
    expect(parseArgs(['--mode', 'pain_triggered']).mode).toBe('pain_triggered');
    expect(parseArgs(['--mode', 'off']).mode).toBe('off');
  });

  test('--migration and --host-dir parse values', () => {
    const a = parseArgs(['--migration', '0.11.0', '--host-dir', '/tmp/abc']);
    expect(a.specificMigration).toBe('0.11.0');
    expect(a.hostDir).toBe('/tmp/abc');
  });

  test('--no-autopilot-install flips flag', () => {
    expect(parseArgs(['--no-autopilot-install']).noAutopilotInstall).toBe(true);
  });

  test('--help sets help flag', () => {
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
  });
});

describe('indexCompleted + statusForVersion', () => {
  test('no entries → pending', () => {
    const idx = indexCompleted([]);
    expect(statusForVersion('0.11.0', idx)).toBe('pending');
  });

  test('one complete entry → complete', () => {
    const entries: CompletedMigrationEntry[] = [
      { version: '0.11.0', status: 'complete', mode: 'always' },
    ];
    const idx = indexCompleted(entries);
    expect(statusForVersion('0.11.0', idx)).toBe('complete');
  });

  test('only partial entries → partial', () => {
    const entries: CompletedMigrationEntry[] = [
      { version: '0.11.0', status: 'partial', apply_migrations_pending: true },
    ];
    const idx = indexCompleted(entries);
    expect(statusForVersion('0.11.0', idx)).toBe('partial');
  });

  test('partial then complete → complete (stopgap then v0.11.1 apply-migrations)', () => {
    const entries: CompletedMigrationEntry[] = [
      { version: '0.11.0', status: 'partial', apply_migrations_pending: true },
      { version: '0.11.0', status: 'complete', mode: 'always' },
    ];
    const idx = indexCompleted(entries);
    expect(statusForVersion('0.11.0', idx)).toBe('complete');
  });

  test('only looks at the queried version', () => {
    const entries: CompletedMigrationEntry[] = [
      { version: '0.10.0', status: 'complete' },
    ];
    const idx = indexCompleted(entries);
    expect(statusForVersion('0.11.0', idx)).toBe('pending');
    expect(statusForVersion('0.10.0', idx)).toBe('complete');
  });
});

describe('buildPlan — diff against completed + installed VERSION', () => {
  test('fresh install (no entries) — v0.11.0 is pending when installed ≥ 0.11.0', () => {
    const idx = indexCompleted([]);
    const plan = buildPlan(idx, '0.11.1');
    expect(plan.applied).toEqual([]);
    expect(plan.partial).toEqual([]);
    expect(plan.pending.map(m => m.version)).toContain('0.11.0');
    // Future migrations (registered but newer than installed VERSION) land in
    // skippedFuture until the binary catches up. v0.13.0 = frontmatter graph,
    // v0.13.1 = Knowledge Runtime grandfather, v0.14.0 = shell jobs +
    // autopilot cooperative, v0.16.0 = subagent runtime, v0.18.0 = multi-
    // source brains, v0.18.1 = RLS hardening, v0.21.0 = Cathedral II
    // (renumbered from v0.20.0 after master shipped v0.20.x in parallel).
    expect(plan.skippedFuture.map(m => m.version)).toEqual(['0.12.0', '0.12.2', '0.13.0', '0.13.1', '0.14.0', '0.16.0', '0.18.0', '0.18.1', '0.21.0', '0.22.4', '0.28.0', '0.29.1', '0.31.0', '0.32.2', '0.43.0', '0.46.3', '0.53.0', '0.60.31']);
  });

  test('already applied → v0.11.0 lands in `applied` bucket, not pending', () => {
    const idx = indexCompleted([{ version: '0.11.0', status: 'complete' }]);
    const plan = buildPlan(idx, '0.11.1');
    expect(plan.applied.map(m => m.version)).toContain('0.11.0');
    expect(plan.pending).toEqual([]);
  });

  test('stopgap wrote partial → v0.11.0 lands in `partial` bucket (resumable)', () => {
    const idx = indexCompleted([
      { version: '0.11.0', status: 'partial', apply_migrations_pending: true },
    ]);
    const plan = buildPlan(idx, '0.11.1');
    expect(plan.partial.map(m => m.version)).toContain('0.11.0');
    expect(plan.applied).toEqual([]);
    expect(plan.pending).toEqual([]);
  });

  test('Codex H9 regression: installed older than migration → skippedFuture, not skipped silently', () => {
    // Running a v0.10.x binary that somehow loaded a v0.11.0 migration registry:
    // migration is skippedFuture (wait for a newer install), NOT ignored.
    const idx = indexCompleted([]);
    const plan = buildPlan(idx, '0.10.5');
    expect(plan.skippedFuture.map(m => m.version)).toContain('0.11.0');
    expect(plan.pending).toEqual([]);
  });

  test('Codex H9 regression: installed > migration version → still runs (not skipped)', () => {
    // This is the critical bug Codex caught: the plan was "apply when version >
    // installed", which would SKIP v0.11.0 when running v0.11.1. The correct
    // rule is "apply when not in completed.jsonl AND version ≤ installed".
    const idx = indexCompleted([]);
    const plan = buildPlan(idx, '0.12.0');
    expect(plan.pending.map(m => m.version)).toContain('0.11.0');
    // v0.12.2, v0.13.0, v0.13.1, v0.14.0, v0.16.0, v0.18.0, v0.18.1, v0.21.0,
    // v0.22.4, v0.28.0, v0.29.1, v0.31.0 were added later; installed=0.12.0
    // means they belong in skippedFuture, not pending. v0.11.0 and v0.12.0
    // stay pending despite being ≤ installed — that is the H9 invariant.
    expect(plan.skippedFuture.map(m => m.version)).toEqual(['0.12.2', '0.13.0', '0.13.1', '0.14.0', '0.16.0', '0.18.0', '0.18.1', '0.21.0', '0.22.4', '0.28.0', '0.29.1', '0.31.0', '0.32.2', '0.43.0', '0.46.3', '0.53.0', '0.60.31']);
  });

  test('--migration filter narrows to one version', () => {
    const idx = indexCompleted([]);
    const plan = buildPlan(idx, '0.11.1', '0.11.0');
    expect(plan.pending.map(m => m.version)).toEqual(['0.11.0']);
  });

  test('--migration filter for unknown version → empty plan', () => {
    const idx = indexCompleted([]);
    const plan = buildPlan(idx, '0.11.1', '99.99.99');
    expect(plan.applied).toEqual([]);
    expect(plan.pending).toEqual([]);
    expect(plan.partial).toEqual([]);
    expect(plan.skippedFuture).toEqual([]);
  });
});

describe('force-retry escape hatch', () => {
  test("complete then retry-latest → pending and buildPlan lists the version as pending", () => {
    const idx = indexCompleted([
      { version: '0.11.0', status: 'complete' },
      { version: '0.11.0', status: 'retry' },
    ]);

    expect(statusForVersion('0.11.0', idx)).toBe('pending');
    const plan = buildPlan(idx, '0.11.1', '0.11.0');
    expect(plan.pending.map(m => m.version)).toEqual(['0.11.0']);
    expect(plan.applied).toEqual([]);
    expect(plan.partial).toEqual([]);
    expect(plan.wedged).toEqual([]);
  });

  test('complete then stray partial without retry → still complete', () => {
    const idx = indexCompleted([
      { version: '0.11.0', status: 'complete' },
      { version: '0.11.0', status: 'partial' },
    ]);

    expect(statusForVersion('0.11.0', idx)).toBe('complete');
  });

  test('retry followed by a newer complete → complete', () => {
    const idx = indexCompleted([
      { version: '0.11.0', status: 'complete' },
      { version: '0.11.0', status: 'retry' },
      { version: '0.11.0', status: 'complete' },
    ]);

    expect(statusForVersion('0.11.0', idx)).toBe('complete');
  });
});

// v0.36.1.x (cherry-pick #1062): list, dry-run, and "all migrations up to
// date" paths must exit 0 so shell scripts gating on the exit code work.
// Pre-fix, these `return` statements left the CLI dispatcher's implicit
// non-zero exit code in place when callers checked $?.
// #4364 amendment: list/dry-run exit via listExit, which is 0 EXCEPT under
// the opt-in --require-db flag when the DB probe failed (then 1).
describe('runApplyMigrations exit codes (v0.36.1.x #1062)', () => {
  test('source contains process.exit(listExit) on list/dry-run and exit(0) up-to-date', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync('src/commands/apply-migrations.ts', 'utf8');
    expect(src).toMatch(/const listExit = cli\.requireDb && dbProbe\.status === 'unreachable' \? 1 : 0;/);
    expect(src).toMatch(/cli\.list\s*\)\s*\{\s*printList\(plan,\s*installed,\s*dbProbe\);\s*return listExit;/);
    expect(src).toMatch(/cli\.dryRun\s*\)\s*\{[\s\S]*printDryRun\(plan,\s*installed,\s*dbProbe\)/);
    expect(src).toContain('return listExit || (previews.some(preview => preview.error) ? 1 : 0);');
    expect(src).toMatch(/All migrations up to date[\s\S]{0,80}return 0;/);
    expect(src).toContain('if (exitCode !== undefined) process.exit(exitCode);');
  });
});

// #921: a failed orchestrator must print each failed phase's detail to
// stderr — not just "reported status=failed" — so the operator can act
// without digging through the ledger.
describe('failed migration prints phase detail (#921)', () => {
  test('runner loops result.phases and console.errors failed phase details', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync('src/commands/apply-migrations.ts', 'utf8');
    expect(src).toMatch(
      /reported status=failed[\s\S]{0,400}for \(const p of result\.phases\)[\s\S]{0,200}p\.status === 'failed'[\s\S]{0,200}console\.error\([\s\S]{0,80}p\.name[\s\S]{0,80}p\.detail/,
    );
  });
});

// #1530: apply-migrations must not report "All migrations up to date" (exit 0)
// while the SCHEMA is behind. --yes runs the schema migrations in the
// pre-flight; interactive runs flag schemaBehind and exit 1.
describe('resolveSchemaBehind (#1530)', () => {
  test('schema up to date → false, migrations not run', async () => {
    let ran = false;
    const behind = await resolveSchemaBehind({
      schemaVer: 5,
      latest: 5,
      autoApply: true,
      run: async () => { ran = true; return { applied: 0, current: 5 }; },
    });
    expect(behind).toBe(false);
    expect(ran).toBe(false);
  });

  test('behind + autoApply → runs schema migrations, no longer behind', async () => {
    let ran = false;
    const behind = await resolveSchemaBehind({
      schemaVer: 3,
      latest: 5,
      autoApply: true,
      run: async () => { ran = true; return { applied: 2, current: 5 }; },
    });
    expect(behind).toBe(false);
    expect(ran).toBe(true);
  });

  test('behind + interactive → warns and stays behind, migrations not run', async () => {
    let ran = false;
    const behind = await resolveSchemaBehind({
      schemaVer: 3,
      latest: 5,
      autoApply: false,
      run: async () => { ran = true; return { applied: 2, current: 5 }; },
    });
    expect(behind).toBe(true);
    expect(ran).toBe(false);
  });

  test('behind + autoApply + migration failure → stays behind', async () => {
    const behind = await resolveSchemaBehind({
      schemaVer: 3,
      latest: 5,
      autoApply: true,
      run: async () => { throw new Error('boom'); },
    });
    expect(behind).toBe(true);
  });

  // The exit when the schema stays behind is pinned by behavior (#6089):
  // test/e2e/apply-migrations-schema-exit.test.ts and test/apply-migrations-schema-exit.test.ts.
});

describe('apply-migrations refuses unsupported --skip-verify (#10997)', () => {
  test('CLI flag validator rejects --skip-verify on apply-migrations', () => {
    expect(validateCommandFlags('apply-migrations', ['--skip-verify'])).toBe('--skip-verify');
    expect(validateCommandFlags('apply-migrations', ['--yes', '--migration', '0.32.2'])).toBeNull();
  });

  test('curated help omits --skip-verify', () => {
    expect(applyMigrationsHelp.flags.some(f => f.name === '--skip-verify')).toBe(false);
  });

  test.each([
    [['--skip-verify']],
    [['--skip-verify', '--yes']],
    [['--skip-verify=true']],
  ])('parseArgs refuses %j with exit code 2', (argv) => {
    const realExit = process.exit;
    const realErr = console.error;
    const realWrite = process.stderr.write.bind(process.stderr);
    let exitCode: number | undefined;
    let parsed: unknown;
    (process as { exit: (code?: number) => never }).exit = (code?: number) => {
      exitCode = code;
      throw new Error(`EXIT:${code}`);
    };
    console.error = () => {};
    (process.stderr as { write: typeof process.stderr.write }).write = (() => true) as typeof process.stderr.write;
    try {
      expect(() => { parsed = parseArgs(argv); }).toThrow('EXIT:2');
    } finally {
      process.exit = realExit;
      console.error = realErr;
      process.stderr.write = realWrite;
    }
    expect(parsed).toBeUndefined();
    expect(exitCode).toBe(2);
  });

  test('parseArgs reports a usage error (not unknown flag) for --flag=value on known flags', () => {
    const capture = (argv: string[]) => {
      const realExit = process.exit;
      const realErr = console.error;
      const realWrite = process.stderr.write.bind(process.stderr);
      let stderr = '';
      (process as { exit: (code?: number) => never }).exit = (code?: number) => { throw new Error(`EXIT:${code}`); };
      console.error = (...parts: unknown[]) => { stderr += parts.join(' ') + '\n'; };
      (process.stderr as { write: typeof process.stderr.write }).write = ((chunk: string | Uint8Array) => {
        stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stderr.write;
      try {
        expect(() => parseArgs(argv)).toThrow('EXIT:2');
      } finally {
        process.exit = realExit;
        console.error = realErr;
        process.stderr.write = realWrite;
      }
      return stderr;
    };

    const valErr = capture(['--mode=always', '--yes']);
    expect(valErr).not.toContain('unknown flag --mode');
    expect(valErr).toContain('--mode');
    expect(valErr).not.toContain('always');

    const boolErr = capture(['--yes=true']);
    expect(boolErr).not.toContain('unknown flag --yes');
    expect(boolErr).toContain('--yes');
  });

  test('parseArgs refuses trailing flags after -- instead of executing them', () => {
    const realExit = process.exit;
    const realErr = console.error;
    const realWrite = process.stderr.write.bind(process.stderr);
    let parsed: unknown;
    (process as { exit: (code?: number) => never }).exit = (code?: number) => { throw new Error(`EXIT:${code}`); };
    console.error = () => {};
    (process.stderr as { write: typeof process.stderr.write }).write = (() => true) as typeof process.stderr.write;
    try {
      expect(() => { parsed = parseArgs(['--', '--force', '--skip-verify']); }).toThrow('EXIT:2');
    } finally {
      process.exit = realExit;
      console.error = realErr;
      process.stderr.write = realWrite;
    }
    expect(parsed).toBeUndefined();
  });

  test('parseArgs refuses a value flag missing its value before a following switch like --dry-run', () => {
    const realExit = process.exit;
    const realErr = console.error;
    const realWrite = process.stderr.write.bind(process.stderr);
    let parsed: unknown;
    (process as { exit: (code?: number) => never }).exit = (code?: number) => { throw new Error(`EXIT:${code}`); };
    console.error = () => {};
    (process.stderr as { write: typeof process.stderr.write }).write = (() => true) as typeof process.stderr.write;
    try {
      expect(() => { parsed = parseArgs(['--host-dir', '--dry-run', '--yes']); }).toThrow('EXIT:2');
      expect(() => { parsed = parseArgs(['--host-dir']); }).toThrow('EXIT:2');
    } finally {
      process.exit = realExit;
      console.error = realErr;
      process.stderr.write = realWrite;
    }
    expect(parsed).toBeUndefined();
  });

  test('CLI subprocess refuses gbrain apply-migrations --skip-verify --yes --json with exit 2', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-apply-mig-10997-'));
    try {
      const res = spawnSync(
        process.execPath,
        ['src/cli.ts', 'apply-migrations', '--skip-verify', '--yes', '--json'],
        {
          encoding: 'utf8',
          cwd: join(import.meta.dir, '..'),
          env: { ...process.env, HOME: tmp, GBRAIN_HOME: tmp, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
        },
      );
      expect(res.status).toBe(2);
      const envelope = JSON.parse(res.stdout.trim()) as { code?: string; error?: string; message?: string };
      expect(envelope.code ?? envelope.error).toBe('unknown_flag');
      expect(envelope.message).toContain('--skip-verify');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('formatDbProbeLine + --require-db flag (#4364)', () => {
  test('connected → schema/latest summary line', () => {
    expect(__testing.formatDbProbeLine({ status: 'connected', schemaVer: 7, latest: 9 }))
      .toBe('Database: connected, schema v7 (latest 9)');
  });

  test('unreachable → loud UNREACHABLE line carrying the reason', () => {
    const line = __testing.formatDbProbeLine({ status: 'unreachable', reason: 'connect ECONNREFUSED' });
    expect(line).toContain('UNREACHABLE');
    expect(line).toContain('connect ECONNREFUSED');
  });

  test('skipped → not-probed line carrying the reason', () => {
    const line = __testing.formatDbProbeLine({ status: 'skipped', reason: 'pglite manages schema in-process' });
    expect(line).toContain('not probed');
    expect(line).toContain('pglite');
  });

  test('--require-db defaults to false and flips true when passed', () => {
    expect(__testing.parseArgs([]).requireDb).toBe(false);
    expect(__testing.parseArgs(['--require-db']).requireDb).toBe(true);
  });
});
