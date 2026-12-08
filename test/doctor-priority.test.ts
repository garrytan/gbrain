/**
 * GST-4426: doctor check priority (p0 vs hygiene) and `gbrain doctor --priority p0|hygiene|all`.
 *
 * - Registry guard: every categorized check name is in exactly one of P0_CHECK_NAMES / HYGIENE_CHECK_NAMES
 *   (doctor-categories.test.ts already holds the categorized names equal to every emitted name), so a new
 *   check that declares no priority fails here. Every page-class and lost-write check is p0.
 * - A p0 run skips the entries that emit no p0 check, reports only p0 checks (plus a failed connection),
 *   and its exit decision ignores hygiene failures; the default (all) is unchanged.
 * - Every report carries priority_counts, with unknowns counted apart from warnings.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAIN_CHECK_NAMES, META_CHECK_NAMES, OPS_CHECK_NAMES, PAGE_CHECK_NAMES, SKILL_CHECK_NAMES } from '../src/core/doctor-categories.ts';
import { HYGIENE_CHECK_NAMES, P0_CHECK_NAMES } from '../src/core/doctor-priority.ts';
import { DOCTOR_CHECK_REGISTRY, LOST_WRITE_CHECKS, doctorCheckNames, parseOnlyChecks, runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { lastKnownMode } from '../src/commands/doctor/last-known.ts';
import { parseDoctorPriority, startDoctorDeadline } from '../src/commands/doctor/budget.ts';
import { assertOnlyMatchesPriority, checkPriority, checksAtPriority, entryRunsAtPriority, priorityCounts, priorityLine, priorityRunNames } from '../src/commands/doctor/priority.ts';
import { alertRanChecks } from '../src/commands/doctor/alert.ts';
import { computeDoctorReport, type Check } from '../src/commands/doctor.ts';
import type { DoctorContext, DoctorEntry } from '../src/commands/doctor/context.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const SKIP_SUBPROCESS = process.env.GBRAIN_TEST_SKIP_SUBPROCESS === '1';

/** The brief's floor: these must page as p0. */
const REQUIRED_P0 = ['privacy_label_ignored', 'wedged_queue', 'sync_overwritten_db_edits', 'persistence_terminal_failures',
  'lost_caller_writes', 'embed_backfill_stalled', 'google_oauth', 'secret_store'];

describe('doctor priority registry guard', () => {
  const categorized = new Set([...BRAIN_CHECK_NAMES, ...SKILL_CHECK_NAMES, ...OPS_CHECK_NAMES, ...META_CHECK_NAMES]);

  test('every categorized check declares exactly one priority', () => {
    const both = [...P0_CHECK_NAMES].filter((n) => HYGIENE_CHECK_NAMES.has(n));
    expect(both).toEqual([]);
    const undeclared = [...categorized].filter((n) => !P0_CHECK_NAMES.has(n) && !HYGIENE_CHECK_NAMES.has(n)).sort();
    expect(undeclared).toEqual([]);
    const stale = [...P0_CHECK_NAMES, ...HYGIENE_CHECK_NAMES].filter((n) => !categorized.has(n)).sort();
    expect(stale).toEqual([]);
  });

  test('every check the registry can emit has a declared priority', () => {
    const undeclared = [...doctorCheckNames()].filter((n) => !P0_CHECK_NAMES.has(n) && !HYGIENE_CHECK_NAMES.has(n)).sort();
    expect(undeclared).toEqual([]);
  });

  test('p0 holds the required checks, every page-class check and every lost-write check', () => {
    for (const n of [...REQUIRED_P0, ...PAGE_CHECK_NAMES, ...LOST_WRITE_CHECKS]) expect([n, checkPriority(n)]).toEqual([n, 'p0']);
  });

  test('p0 stays a small, high-signal share of the checks', () => {
    expect(P0_CHECK_NAMES.size).toBeLessThan(categorized.size / 5);
  });

  test('an unclassified name counts as p0, never hidden from paging', () => {
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(checkPriority('no_such_check_gst4426')).toBe('p0');
      expect(String(stderr.mock.calls[0]?.[0])).toContain("unclassified check name 'no_such_check_gst4426'");
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('--priority parsing', () => {
  test('defaults to all; accepts p0, hygiene, all in both forms; refuses anything else before any work', () => {
    expect(parseDoctorPriority([])).toBe('all');
    expect(parseDoctorPriority(['--priority', 'p0'])).toBe('p0');
    expect(parseDoctorPriority(['--priority=hygiene'])).toBe('hygiene');
    expect(parseDoctorPriority(['--priority', 'all'])).toBe('all');
    expect(() => parseDoctorPriority(['--priority', 'P1'])).toThrow(/Unknown doctor priority: P1/);
    expect(() => startDoctorDeadline(['--priority', 'urgent'])).toThrow(/Unknown doctor priority/);
  });
});

const ok = (name: string): Check => ({ name, status: 'ok', message: 'fine' });
const warn = (name: string): Check => ({ name, status: 'warn', message: 'look' });
const fail = (name: string): Check => ({ name, status: 'fail', message: 'broken' });
const unknown = (name: string): Check => ({ name, status: 'warn', message: 'unknown', details: { health: 'unknown', reason: 'budget' } });

describe('priority selection', () => {
  function ctx(priority: 'p0' | 'hygiene' | 'all'): DoctorContext {
    return { engine: null, args: [], jsonOutput: true, fastMode: false, doFix: false, dryRun: false, scope: 'brain', orphanRatioSourceId: undefined,
      progress: { finish() {} } as unknown as DoctorContext['progress'], skillsDirResolution: { dir: null, source: 'none' }, skillsDir: null,
      autoFixReport: null, schemaVersion: 0, connectionFailed: false, only: null, tier: 'standard', priority };
  }

  test('a p0 run skips entries that emit no p0 check; hygiene skips p0-only entries; all runs both', async () => {
    const ran: string[] = [];
    const entries: DoctorEntry[] = [
      { name: 'orphan_ratio', emits: ['orphan_ratio'], run: async () => { ran.push('hygiene'); return [warn('orphan_ratio')]; } },
      { name: 'secret_store', emits: ['secret_store'], run: async () => { ran.push('p0'); return [ok('secret_store')]; } },
      { name: 'mixed', emits: ['wedged_queue', 'stale_locks'], run: async () => { ran.push('mixed'); return [ok('wedged_queue'), warn('stale_locks')]; } },
    ];
    const expected = { p0: ['p0', 'mixed'], hygiene: ['hygiene', 'mixed'], all: ['hygiene', 'p0', 'mixed'] } as const;
    for (const priority of ['p0', 'hygiene', 'all'] as const) {
      ran.length = 0;
      await runDoctorRegistry(ctx(priority), entries);
      expect([priority, ran]).toEqual([priority, [...expected[priority]]]);
    }
  });

  test('entryRunsAtPriority agrees with the real registry: a p0 run skips most entries and keeps every p0 emitter', () => {
    const p0Entries = DOCTOR_CHECK_REGISTRY.filter((e) => entryRunsAtPriority(e, 'p0'));
    expect(p0Entries.length).toBeLessThan(DOCTOR_CHECK_REGISTRY.length / 2);
    for (const n of P0_CHECK_NAMES) {
      const emitter = DOCTOR_CHECK_REGISTRY.find((e) => e.emits.includes(n));
      if (emitter) expect([n, entryRunsAtPriority(emitter, 'p0')]).toEqual([n, true]);
    }
  });

  test('a p0 report keeps only p0 checks and a failed connection; its exit decision ignores hygiene failures', () => {
    const checks = [ok('connection'), fail('orphan_ratio'), warn('secret_store'), ok('wedged_queue')];
    const all = computeDoctorReport(checksAtPriority(checks, 'all'), { priority: 'all' });
    expect(all.status).toBe('unhealthy');
    expect(all.priority_filter).toBeUndefined();
    const p0 = computeDoctorReport(checksAtPriority(checks, 'p0'), { priority: 'p0' });
    expect(p0.checks.map((c) => c.name)).toEqual(['connection', 'secret_store', 'wedged_queue']);
    expect(p0.status).toBe('warnings');
    expect(p0.priority_filter).toBe('p0');
    const hygiene = checksAtPriority(checks, 'hygiene');
    expect(hygiene.map((c) => c.name)).toEqual(['orphan_ratio']);
    const down = checksAtPriority([fail('connection'), warn('orphan_ratio')], 'hygiene');
    expect(down.map((c) => c.name)).toEqual(['connection', 'orphan_ratio']);
  });

  test('every check carries its priority and the report rolls them up, unknowns apart', () => {
    const report = computeDoctorReport([fail('wedged_queue'), warn('secret_store'), unknown('privacy_label_ignored'), warn('orphan_ratio'), fail('stale_locks'), unknown('salience_health'), ok('integrity')]);
    expect(Object.fromEntries(report.checks.map((c) => [c.name, c.priority]))).toEqual({ wedged_queue: 'p0', secret_store: 'p0', privacy_label_ignored: 'p0',
      orphan_ratio: 'hygiene', stale_locks: 'hygiene', salience_health: 'hygiene', integrity: 'hygiene' });
    expect(report.priority_counts).toEqual({ p0_failures: 1, p0_warnings: 1, p0_unknown: 1, hygiene_failures: 1, hygiene_warnings: 1, hygiene_unknown: 1 });
    expect(priorityLine(report.priority_counts)).toBe('Priority:      P0 1 failed, 1 warning(s), 1 unknown; hygiene 1 failed, 1 warning(s), 1 unknown');
    expect(priorityLine(report.priority_counts, 'p0')).toBe('Priority:      P0 only: 1 failed, 1 warning(s), 1 unknown (--priority p0; the other checks did not run)');
    expect(priorityCounts([ok('secret_store')])).toEqual({ p0_failures: 0, p0_warnings: 0, p0_unknown: 0, hygiene_failures: 0, hygiene_warnings: 0, hygiene_unknown: 0 });
  });
});

async function runCli(args: string[], env: Record<string, string>, timeoutMs: number) {
  const proc = Bun.spawn(['bun', 'run', `${REPO}/src/cli.ts`, ...args], { cwd: REPO, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const killer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* exited */ } }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(killer);
  }
}

describe('gbrain doctor --priority (subprocess, PGLite)', () => {
  test.skipIf(SKIP_SUBPROCESS)('p0 and hygiene runs report only their checks, a bad value exits 2', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-doctor-priority-'));
    try {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite'), embedding_dimensions: 1536 }) + '\n');
      const env = { HOME: home, GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: join(home, 'audit') };
      expect((await runCli(['init', '--migrate-only'], env, 90_000)).exitCode).toBe(0);

      const bad = await runCli(['doctor', '--priority', 'urgent', '--json'], env, 60_000);
      expect(bad.exitCode).toBe(2);
      expect(bad.stdout + bad.stderr).toContain('invalid_params');
      expect(bad.stdout + bad.stderr).toMatch(/p0\|hygiene\|all; got 'urgent'/);

      for (const priority of ['p0', 'hygiene'] as const) {
        const run = await runCli(['doctor', '--priority', priority, '--scope=brain', '--json'], env, 120_000);
        if (run.exitCode !== 0) console.error(run.stdout.slice(0, 2000), run.stderr.slice(0, 2000));
        expect(run.exitCode).toBe(0);
        const report = JSON.parse(run.stdout) as { priority_filter: string; priority_counts: Record<string, number>; checks: Array<{ name: string; status: string; priority: string }> };
        expect(report.priority_filter).toBe(priority);
        expect(report.checks.length).toBeGreaterThan(0);
        expect(report.checks.filter((c) => c.priority !== priority && !(c.name === 'connection' && c.status !== 'ok'))).toEqual([]);
        expect(Object.keys(report.priority_counts).sort()).toEqual(['hygiene_failures', 'hygiene_unknown', 'hygiene_warnings', 'p0_failures', 'p0_unknown', 'p0_warnings']);
      }

      const quick = await runCli(['doctor', '--tier', 'quick', '--priority', 'p0', '--json'], env, 120_000);
      const q = JSON.parse(quick.stdout) as { complete: boolean; priority_counts: Record<string, number>; checks: Array<{ name: string; priority: string; details?: { unknown_checks?: string[] } }> };
      expect(q.priority_counts.p0_unknown).toBeGreaterThanOrEqual(1);
      expect(q.complete).toBe(false);
      const lk = q.checks.find((c) => c.name === 'doctor_last_known');
      expect(lk?.priority).toBe('p0');
      expect(lk?.details?.unknown_checks).toContain('privacy_label_ignored');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 300_000);
});

describe('GST-4426 review fixes: unknowns and the last-known aggregate', () => {
  const lastKnown = (names: string[]): Check => ({ name: 'doctor_last_known', status: 'warn', message: `${names.length} check(s) have no result from the last 24 h; their health is unknown, not clear.`,
    details: { health: 'unknown', reason: 'not_measured', exact: false, unknown_checks: names } });

  test('a p0 run keeps doctor_last_known narrowed to its unmeasured p0 checks, counted as p0 unknown', () => {
    const kept = checksAtPriority([lastKnown(['rls', 'orphan_ratio', 'secret_store'])], 'p0');
    expect(kept.map((c) => [c.name, c.details?.unknown_checks, (c as Check & { priority?: string }).priority])).toEqual([['doctor_last_known', ['rls', 'secret_store'], 'p0']]);
    expect(kept[0].message.startsWith('2 p0 check(s)')).toBe(true);
    expect(priorityCounts(kept).p0_unknown).toBe(1);
    expect(checksAtPriority([lastKnown(['orphan_ratio'])], 'p0')).toEqual([]);
    expect(checksAtPriority([lastKnown(['rls', 'orphan_ratio'])], 'hygiene').map((c) => c.details?.unknown_checks)).toEqual([['orphan_ratio']]);
  });

  test('the default run counts doctor_last_known as p0 when a p0 check is unmeasured', () => {
    const report = computeDoctorReport([lastKnown(['rls', 'orphan_ratio'])]);
    expect(report.priority_counts.p0_unknown).toBe(1);
    expect(computeDoctorReport([lastKnown(['orphan_ratio'])]).priority_counts.hygiene_unknown).toBe(1);
  });

  test('an ok row whose readiness is unknown and an errored check count as unknown; an advisory warning is not counted', () => {
    const counts = priorityCounts([
      { name: 'sync_rows_behind_checkpoint', status: 'ok', message: 'could not read the checkout', readiness_state: 'unknown', severity: 'info' },
      { name: 'secret_store', status: 'warn', message: 'errored', fix_unavailable_reason: 'check_errored' },
      { name: 'minions_migration', status: 'warn', message: 'autopilot is not installed', details: { advisory: true } },
    ]);
    expect(counts).toEqual({ p0_failures: 0, p0_warnings: 0, p0_unknown: 2, hygiene_failures: 0, hygiene_warnings: 0, hygiene_unknown: 0 });
  });

  test('exposed Google exports, untiled page bodies, page-write outages, open shared pages and a tampered policy file are p0', () => {
    expect(['google_file_modes', 'segmented_tiling', 'pages_upsert_arbiter', 'managed_guard_schema_drift', 'open_shared_pages', 'policy_served_mismatch'].map(checkPriority))
      .toEqual(['p0', 'p0', 'p0', 'p0', 'p0', 'p0']);
  });

  test('a mixed entry runs only the names at the selected priority', () => {
    expect(priorityRunNames(null, 'all', ['timeline_history', 'privacy_label_ignored'])).toBeUndefined();
    expect([...priorityRunNames(null, 'p0', ['timeline_history', 'privacy_label_ignored'])!]).toEqual(['privacy_label_ignored']);
    expect([...priorityRunNames(new Set(['timeline_history', 'privacy_label_ignored']), 'hygiene', ['timeline_history', 'privacy_label_ignored'])!]).toEqual(['timeline_history']);
  });

  test('--alert under --priority hygiene counts no page-class check as run', () => {
    const ran = alertRanChecks([{ name: 'connection', status: 'ok' }], 'standard', null, 'hygiene');
    expect(ran.size).toBe(0);
    expect(alertRanChecks([{ name: 'connection', status: 'ok' }], 'standard', null, 'p0').size).toBeGreaterThan(0);
  });

  test('--only with no name at the selected priority is refused', () => {
    expect(() => assertOnlyMatchesPriority(new Set(['orphan_ratio']), 'p0')).toThrow(/priority/);
    expect(() => assertOnlyMatchesPriority(new Set(['orphan_ratio', 'rls']), 'p0')).not.toThrow();
    expect(() => assertOnlyMatchesPriority(null, 'p0')).not.toThrow();
    expect(assertOnlyMatchesPriority(parseOnlyChecks(['--only', 'orphan_ratio', '--only', 'rls']), 'p0')).toBe('p0');
  });

  test('a --priority run serves last-known results but records none, so it never replaces a full run\'s cache entry', () => {
    expect(lastKnownMode({ lastKnown: 'cli', tier: 'standard', priority: 'hygiene', only: null, doFix: false } as Parameters<typeof lastKnownMode>[0])).toEqual({ serve: true, record: false, refresh: true });
    expect(lastKnownMode({ lastKnown: 'cli', tier: 'quick', priority: 'p0', only: null, doFix: false } as Parameters<typeof lastKnownMode>[0])).toEqual({ serve: true, record: false, refresh: true });
    expect(lastKnownMode({ lastKnown: 'cli', tier: 'standard', priority: 'all', only: null, doFix: false } as Parameters<typeof lastKnownMode>[0])?.record).toBe(true);
  });

  test('an unread count and a remote host action in an unknown state count as unknown', () => {
    const counts = priorityCounts([
      { name: 'sync_rows_behind_checkpoint', status: 'warn', message: 'permission denied', details: { count: 'unknown' } },
      { name: 'privacy_label_ignored', status: 'warn', message: 'host action', details: { host_action: { check_id: 'privacy_label_ignored', state: 'unknown' } } },
    ]);
    expect([counts.p0_unknown, counts.p0_warnings]).toEqual([2, 0]);
  });
});
