/**
 * Refactor wave 1 (W0): `gbrain doctor --json` goldens on PGLite.
 *
 * Real CLI subprocesses (the path agents and smoke tests consume), hermetic
 * env from test/helpers/doctor-json-golden.ts, normalizer `doctor-json-v1`.
 * Each golden is captured twice from two independent fresh homes and must
 * normalize to identical bytes (expectNormalizerStable) before it is compared.
 *
 * Variants:
 *   - pglite-fresh:     `gbrain init --pglite --no-embedding`, then doctor --json
 *   - pglite-fast:      same home, doctor --json --fast (DB checks skipped)
 *   - pglite-degraded:  same home, config declares openai:text-embedding-3-large
 *                       at 3072 dims (no key, column is vector(1024)) — warns
 *                       without any network
 *   - no-config:        empty home — the CLI refuses before doctor runs
 *   - postgres-unreachable: config points at a closed loopback port — the
 *                       dead-DB fallback (buildChecks(null, ..., connectError))
 *   - postgres-unreachable-fast: same config with --fast
 *
 * No variant may attempt a network call (fetch is refused and logged).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { expectGolden, expectNormalizerStable, defineNormalizer } from './helpers/golden.ts';
import {
  doctorJsonNormalizer,
  expectSchemaLatestMatchesRegistry,
  makeDoctorHome,
  networkAttempts,
  patchConfig,
  runGbrain,
  type DoctorHome,
  type GbrainRun,
} from './helpers/doctor-json-golden.ts';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';

const REPO = join(import.meta.dir, '..');

const DOCTOR_JSON = doctorJsonNormalizer();
const homes: DoctorHome[] = [];
afterAll(() => {
  for (const h of homes) h.cleanup();
});

function home(prefix: string): DoctorHome {
  const h = makeDoctorHome(prefix);
  homes.push(h);
  return h;
}

type Captures = Record<string, GbrainRun>;
const ALL = defineNormalizer<Captures>(DOCTOR_JSON.name, (c) =>
  Object.fromEntries(Object.entries(c).map(([k, v]) => [k, DOCTOR_JSON.apply(v)])),
);

async function capturePglite(): Promise<Captures> {
  const h = home('doctor-golden-pglite');
  const init = await runGbrain(h, ['init', '--pglite', '--no-embedding']);
  if (init.exitCode !== 0) throw new Error(`gbrain init failed (${init.exitCode}): ${init.stderr}`);
  const fresh = await runGbrain(h, ['doctor', '--json', '--skills-dir', h.skillsDir]);
  const fast = await runGbrain(h, ['doctor', '--json', '--fast', '--skills-dir', h.skillsDir]);
  patchConfig(h, (cfg) => {
    delete cfg.embedding_disabled;
    cfg.embedding_model = 'openai:text-embedding-3-large';
    cfg.embedding_dimensions = 3072;
  });
  const degraded = await runGbrain(h, ['doctor', '--json', '--skills-dir', h.skillsDir]);
  expect(networkAttempts(h)).toEqual([]);
  return { fresh, fast, degraded };
}

async function captureEarlyStops(): Promise<Captures> {
  const empty = home('doctor-golden-noconfig');
  const noConfig = await runGbrain(empty, ['doctor', '--json', '--skills-dir', empty.skillsDir]);
  expect(networkAttempts(empty)).toEqual([]);

  const dead = home('doctor-golden-deadpg');
  mkdirSync(join(dead.home, '.gbrain'), { recursive: true });
  writeFileSync(
    join(dead.home, '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'postgres', database_url: 'postgresql://gbrain@127.0.0.1:1/gbrain' }) + '\n', /* allow-pg-url-literal */
  );
  const unreachable = await runGbrain(dead, ['doctor', '--json', '--skills-dir', dead.skillsDir]);
  const unreachableFast = await runGbrain(dead, ['doctor', '--json', '--fast', '--skills-dir', dead.skillsDir]);
  expect(networkAttempts(dead)).toEqual([]);
  return { noConfig, unreachable, unreachableFast };
}

describe('gbrain doctor --json goldens (PGLite + early stops)', () => {
  test('PGLite fresh / --fast / degraded config', async () => {
    const c = await expectNormalizerStable(capturePglite, ALL);
    expect(c.fresh.json).not.toBeNull();
    expect(c.fast.json).not.toBeNull();
    expect(c.degraded.json).not.toBeNull();
    expectSchemaLatestMatchesRegistry(c.fresh);
    expectSchemaLatestMatchesRegistry(c.degraded);
    expectGolden('doctor/json-pglite-fresh', c.fresh, DOCTOR_JSON);
    expectGolden('doctor/json-pglite-fast', c.fast, DOCTOR_JSON);
    expectGolden('doctor/json-pglite-degraded', c.degraded, DOCTOR_JSON);
  }, 240_000);

  test('a run slow enough to print read-heartbeat lines normalizes like a fast one', () => {
    const start = '[gbrain] reading doctor checks; large brains can take minutes. Progress prints here every 10 s; the result prints on stdout when it is ready.';
    const run = (stderr: string[]): GbrainRun => ({ args: ['doctor', '--json'], exitCode: 0, stdout: '{}', stderr: stderr.join('\n') + '\n', json: {}, roots: {} });
    const fast = DOCTOR_JSON.apply(run([start]));
    const slow = DOCTOR_JSON.apply(run([start, '[gbrain] still reading doctor checks (10 s so far); no result yet.', '[gbrain] still reading doctor checks (20 s so far); no result yet.']));
    expect(slow).toEqual(fast);
    expect((fast as { stderr: string[] }).stderr).toEqual([start]);
  });

  test('a human run slow enough to print a check heartbeat normalizes like a fast one, and every other progress line stays', () => {
    const run = (stderr: string[]): GbrainRun => ({ args: ['doctor'], exitCode: 0, stdout: 'ok\n', stderr: stderr.join('\n') + '\n', json: null, roots: {} });
    const stderrOf = (lines: string[]) => (DOCTOR_JSON.apply(run(lines)) as { stderr: string[] }).stderr;
    const fast = ['[doctor.db_checks] start', '[doctor.db_checks] done'];
    expect(stderrOf(fast)).toEqual(fast);
    expect(stderrOf([fast[0]!, '[doctor.db_checks] core_memory', '[doctor.db_checks] scanning queue health…', fast[1]!])).toEqual(fast);
    const notes = [...new Bun.Glob('src/commands/doctor/checks/*.ts').scanSync(REPO)].flatMap(file =>
      [...readFileSync(join(REPO, file), 'utf-8').matchAll(/\.heartbeat\((['`])(.+?)\1\)|\bstartHeartbeat\(progress, (['`])(.+?)\3\)/g)].map(m => (m[2] ?? m[4]!).replace(/\$\{[^}]*\}/g, 'x')));
    expect(notes.length).toBeGreaterThan(50);
    expect(notes).toContain('scanning queue health…');
    expect(stderrOf([fast[0]!, ...notes.map(note => '[doctor.db_checks] ' + note), fast[1]!])).toEqual(fast);
    const kept = ['[doctor.db_checks] 3/10 (30%) core_memory', '[doctor.db_checks] core_memory failed: boom', '[doctor.pglite_probe] core_memory'];
    expect(stderrOf(kept)).toEqual(kept);
  });

  test('the check a slow run names in its progress line does not change the normalized report', () => {
    const run = (stderr: string[]): GbrainRun => ({ args: ['doctor'], exitCode: 0, stdout: '', stderr: stderr.join('\n') + '\n', json: null, roots: {} });
    const lines = (stderr: string[]) => (DOCTOR_JSON.apply(run(stderr)) as { stderr: string[] }).stderr;
    const fast = ['[doctor.db_checks] start', '[doctor.db_checks] done'];
    expect(lines(fast)).toEqual(fast);
    expect(lines([fast[0], '[doctor.db_checks] sync_freshness', '[doctor.db_checks] jsonb_integrity.pages.frontmatter', fast[1]])).toEqual(fast);
    const failure = '[doctor.db_checks] sync_freshness failed: connection closed';
    expect(lines([fast[0], failure, fast[1]])).toEqual([fast[0], failure, fast[1]]);
  });

  test("the host shell's harness config homes never reach the captured doctor", async () => {
    const host = mkdtempSync(join(tmpdir(), 'gbrain-doctor-golden-host-'));
    try {
      const wiring = async () => {
        const h = home('doctor-golden-host-env');
        const run = await runGbrain(h, ['doctor', '--json', '--fast', '--skills-dir', h.skillsDir]);
        return (DOCTOR_JSON.apply(run) as { report: { checks: Array<{ name: string }> } }).report.checks.find((c) => c.name === 'harness_wiring');
      };
      const clean = await withEnv({ CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, XDG_CONFIG_HOME: undefined }, wiring);
      expect(clean).toBeDefined();
      expect(await withEnv({ CLAUDE_CONFIG_DIR: host, CODEX_HOME: host, XDG_CONFIG_HOME: host }, wiring)).toEqual(clean);
    } finally {
      rmSync(host, { recursive: true, force: true });
    }
  }, 60_000);

  test('no config, unreachable Postgres, unreachable Postgres --fast', async () => {
    const c = await expectNormalizerStable(captureEarlyStops, ALL);
    expectGolden('doctor/json-no-config', c.noConfig, DOCTOR_JSON);
    expectGolden('doctor/json-postgres-unreachable', c.unreachable, DOCTOR_JSON);
    expectGolden('doctor/json-postgres-unreachable-fast', c.unreachableFast, DOCTOR_JSON);
  }, 240_000);
});
