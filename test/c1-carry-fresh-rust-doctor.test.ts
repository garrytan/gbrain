/**
 * C1 carry: `gbrain doctor` on a fresh `gbrain init --rust` brain names unavailable diagnostics,
 * instead of reporting a failed database connection and sending the agent to `gbrain db-repair`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract, Rust brain (fresh init, a small import, then `gbrain doctor --json`):
 *      - the connection check is not a failure and is not counted at p0; nothing on stdout, in the JSON or on stderr
 *        names `gbrain db-repair`;
 *      - no synthetic `engine_db_checks` check is emitted; each unavailable query warns under its real check name,
 *        with `reason: engine_capability_missing`, so its result is unknown rather than zero;
 *      - capability warnings lower the score and the alert is unknown (not none): missing evidence is not clear;
 *      - the result remains actionable as unknown, but it is not a failed connection: the run exits 0 and automation
 *        must inspect the unknown alert rather than equating exit 0 with a clean database check.
 *  - Contract, SQL brains (unchanged from master): a fresh db-only PGLite brain emits no `engine_db_checks`; a
 *    Postgres brain whose server refuses the connection keeps master's connection check byte for byte (status fail,
 *    p0, the db-repair fix), exit code 1.
 *  - Regression: the Rust engine refuses doctor's raw SQL reads with engine_capability_missing, and doctor's
 *    fallback treated that refusal as a dead database: "connection: fail", p0, "Run: gbrain db-repair".
 *  - Seam: none. Real CLI init, import and doctor in child processes.
 *
 * The Rust case is gated like test/c1-carry-fresh-rust-capabilities.test.ts: it skips without the built addon; any
 * addon-requiring flag with no addon fails the run. The SQL cases need no server (the Postgres URL points at a
 * closed port).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1'
  || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
  || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`an addon-requiring arm was set (GBRAIN_TEST_REQUIRE_RUST_ADDON, GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_RUST_ARM) but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const CLI = resolve(import.meta.dir, '../src/cli.ts');

type Check = { name: string; status: string; message: string; category?: string; priority?: string; readiness_state?: string; details?: Record<string, unknown>; fix?: unknown };
type Report = { status: string; checks: Check[]; top_issues: Array<Record<string, unknown>>; priority_counts: Record<string, number> };
type Run = { code: number; out: string; err: string; report: Report };

const homes: string[] = [];
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-c1-doctor-'));
  homes.push(home);
  mkdirSync(join(home, 'tmp'), { recursive: true });
  return home;
}

async function cli(home: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const env = {
    PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), LANG: 'C.UTF-8', TZ: 'UTC',
    GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1',
  };
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

async function ok(home: string, args: string[]): Promise<void> {
  const r = await cli(home, args);
  expect({ args, code: r.code, err: r.code === 0 ? '' : r.err }).toEqual({ args, code: 0, err: '' });
}

/** A fresh brain of `shape` with two imported notes, then `gbrain doctor --json`. */
async function doctorOnFreshBrain(shape: string[]): Promise<Run> {
  const home = newHome();
  const notes = join(home, 'notes');
  mkdirSync(join(notes, 'sub'), { recursive: true });
  writeFileSync(join(notes, 'zephyr.md'), '---\ntype: note\ntitle: Zephyr\n---\nA west wind.\n');
  writeFileSync(join(notes, 'sub', 'gale.md'), '---\ntype: note\ntitle: Gale\n---\nA strong wind.\n');
  await ok(home, ['init', ...shape, '--json']);
  await ok(home, ['import', notes, '--no-embed']);
  const r = await cli(home, ['doctor', '--json']);
  return { ...r, report: JSON.parse(r.out) as Report };
}

const byName = (report: Report, name: string): Check | undefined => report.checks.find((c) => c.name === name);

describe('C1 carry: doctor on a fresh Rust brain names the Rust limit, not a dead database', () => {
  withAddon('the connection is not a failure, nothing names db-repair, and the run is not a pass', async () => {
    const run = await doctorOnFreshBrain(['--rust']);
    const names = (text: string): Record<string, boolean> => ({ dbRepair: text.includes('db-repair'), unclassified: text.includes('Unclassified database error') });
    expect({ stdout: names(run.out), stderr: names(run.err) }).toEqual({
      stdout: { dbRepair: false, unclassified: false }, stderr: { dbRepair: false, unclassified: false },
    });
    const conn = byName(run.report, 'connection');
    expect(conn?.status).not.toBe('fail');
    expect(run.report.checks.filter((c) => c.status === 'fail').map((c) => c.name)).toEqual([]);
    expect(run.report.priority_counts.p0_failures).toBe(0);
    expect(run.report.priority_counts.p0_warnings + run.report.priority_counts.p0_unknown).toBeGreaterThan(0);
    expect(byName(run.report, 'engine_db_checks')).toBeUndefined();
    // Named limits keep the native refusal actionable and prevent a false clean p0 report.
    expect(['legacy_job_authority', 'unscoped_multi_user_token'].map(name => {
      const check = byName(run.report, name);
      return { name, status: check?.status, priority: check?.priority, reason: check?.details?.reason };
    })).toEqual([
      { name: 'legacy_job_authority', status: 'warn', priority: 'p0', reason: 'engine_capability_missing' },
      { name: 'unscoped_multi_user_token', status: 'warn', priority: 'p0', reason: 'engine_capability_missing' },
    ]);
    expect(run.report.status).toBe('warnings');
    // The checks that did not run read as unknown, never as clear: the brain score and the alert say so.
    const report = run.report as Report & { unknown_scores?: string[]; alert: { level: string; items: unknown[]; unknown: unknown[] } };
    expect(report.unknown_scores ?? []).toEqual([]);
    expect({ level: report.alert.level, acts: report.alert.items.length, unknown: report.alert.unknown.length > 0 }).toEqual({ level: 'unknown', acts: 0, unknown: true });
    expect(run.code).toBe(0);
  }, 180_000);
});

describe('C1 carry: doctor on SQL brains is unchanged', () => {
  test('a fresh db-only PGLite brain emits no engine_db_checks and its connection check passes', async () => {
    const run = await doctorOnFreshBrain(['--pglite', '--db-only']);
    expect(byName(run.report, 'engine_db_checks')).toBeUndefined();
    expect(byName(run.report, 'connection')?.status).toBe('ok');
    expect(run.code).toBe(0);
  }, 180_000);

  test('a Postgres brain whose server refuses the connection keeps master\'s connection check and db-repair fix', async () => {
    const home = newHome();
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgresql://postgres@127.0.0.1:1/gbrain_c1_closed', embedding_disabled: true }));
    const r = await cli(home, ['doctor', '--json']);
    const report = JSON.parse(r.out) as Report;
    expect(byName(report, 'engine_db_checks')).toBeUndefined();
    const conn = JSON.parse(JSON.stringify(byName(report, 'connection')).replaceAll(home, '<home>')) as Check & { elapsed_ms?: number };
    delete conn.elapsed_ms;
    const hint = 'Connection refused: nothing accepted the connection at the configured host and port. Check that the database server is running and that the URL names the right host and port.';
    expect(conn).toEqual({
      name: 'connection',
      status: 'fail',
      message: 'Cannot connect to database: connect ECONNREFUSED  <REDACTED:ipv4>:1. Fix: Check the database URL; `gbrain engine status --probe` names where it comes from (environment variable or the config file under GBRAIN_HOME) (database URL from database_url in <home>/.gbrain/config.json)',
      details: { reason: 'conn_refused', transient: true, fix_hint: `${hint} Run: gbrain db-repair`, url_source: 'database_url in <home>/.gbrain/config.json' },
      readiness_state: 'unknown',
      fix: {
        argv: ['gbrain', 'db-repair', '--brain', 'host'], command: 'gbrain db-repair --brain host', consent: [], actor: 'agent', next: 'run',
        why: `${hint} \`gbrain db-repair\` diagnoses the database URL and access without changing anything (it prints the --yes command for a safe fix).`,
        verify: { argv: ['gbrain', 'doctor', '--only', 'connection', '--json', '--brain', 'host'] },
        docs: 'https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#engine-detection-and-access-repair',
        requires_exclusive: false,
      },
      category: 'ops',
      priority: 'p0',
    });
    expect(r.err).toContain(`GBRAIN_DB_ACCESS conn_refused\n${hint} Run: gbrain db-repair`);
    expect(r.code).toBe(1);
  }, 120_000);
});
