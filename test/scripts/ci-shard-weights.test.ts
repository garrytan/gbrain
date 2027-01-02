import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { load } from 'js-yaml';
import { collectLaneTimings, updateLaneWeights } from '../../scripts/ci-shard-weights.ts';
import { defaultWeightsPath, loadWeights, partition, SHARD_WEIGHTS_DIR_ENV } from '../../scripts/sharding.ts';

const REPO = join(import.meta.dir, '..', '..');
const SCRIPT = join(REPO, 'scripts', 'ci-shard-weights.ts');
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function unitCaptureLog(job: string, files: Array<[string, number]>): string {
  let t = Date.UTC(2026, 11, 2, 12, 0, 0);
  const line = (text: string) => `${job}\tcapture\t${new Date(t).toISOString()} ${text}\n`;
  let body = line('##[gbrain-capture-start]');
  for (const [file, ms] of files) {
    body += line(`::group::${file}:`);
    t += ms;
  }
  body += line(' 0 fail');
  body += line(`Ran ${files.length} tests across ${files.length} files. [1ms]`);
  body += line('##[gbrain-capture-complete] exit=0');
  return body;
}

describe('scripts/ci-shard-weights.ts', () => {
  test('updates unit lane with 5-run sliding-window median, deduplicates reruns, and prunes untracked files', () => {
    const root = makeTemp('gbrain-cw-unit-');
    const outDir = join(root, 'cache');
    const tracked = new Set(['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts']);

    const runs: Array<[string, Array<[string, number]>]> = [
      ['101', [['test/a.test.ts', 1000], ['test/b.test.ts', 9000], ['test/deleted.test.ts', 4000]]],
      ['102', [['test/a.test.ts', 2000], ['test/b.test.ts', 6000]]],
      ['103', [['test/a.test.ts', 4000], ['test/b.test.ts', 3000], ['test/c.test.ts', 500]]],
      ['104', [['test/a.test.ts', 3000], ['test/b.test.ts', 5000]]],
      ['105', [['test/a.test.ts', 5000], ['test/b.test.ts', 4000]]],
      // 6th run pushes run 101 out of the 5-run window: a values [2000,4000,3000,5000,6000] -> median 4000
      ['106', [['test/a.test.ts', 6000], ['test/b.test.ts', 2000]]],
    ];

    for (const [runId, entries] of runs) {
      const fromDir = join(root, `run-${runId}`, 'timings-unit-1');
      mkdirSync(fromDir, { recursive: true });
      writeFileSync(join(fromDir, 'unit.log'), unitCaptureLog('test (1)', entries));
      const res = updateLaneWeights({
        lane: 'unit',
        fromDir: join(root, `run-${runId}`),
        outDir,
        window: 5,
        sha: `sha-${runId}`,
        runId,
        tracked,
      });
      expect(res.updated).toBe(true);
    }

    // Re-running runId 106 replaces its slot instead of duplicating it.
    const rerun = updateLaneWeights({
      lane: 'unit',
      fromDir: join(root, 'run-106'),
      outDir,
      window: 5,
      sha: 'sha-106',
      runId: '106',
      tracked,
    });
    expect(rerun.samplesKept).toBe(5);

    const weights = JSON.parse(readFileSync(join(outDir, 'test-weights.json'), 'utf8'));
    expect(weights).toEqual({
      'test/a.test.ts': 4000,
      'test/b.test.ts': 4000,
      'test/c.test.ts': 500,
    });
    expect('test/deleted.test.ts' in weights).toBe(false);

    const history = JSON.parse(readFileSync(join(outDir, 'test-weights.history.json'), 'utf8'));
    expect(history.samples.map((s: { runId: string }) => s.runId)).toEqual(['102', '103', '104', '105', '106']);
  });

  test('collects and updates serial, e2e (log + json), pg-arms, and stress lanes', () => {
    const root = makeTemp('gbrain-cw-lanes-');
    const outDir = join(root, 'cache');
    const tracked = new Set([
      'test/s1.serial.test.ts',
      'test/s2.serial.test.ts',
      'test/e2e/one.test.ts',
      'test/e2e/two.test.ts',
      'test/arm-a.test.ts',
      'test/stress-a.test.ts',
    ]);

    // Serial: complete serial-timings.json (incomplete shard ignored)
    const serialDir = join(root, 'serial');
    mkdirSync(join(serialDir, 'timings-serial-1'), { recursive: true });
    mkdirSync(join(serialDir, 'timings-serial-2'), { recursive: true });
    writeFileSync(join(serialDir, 'timings-serial-1', 'serial-timings.json'), JSON.stringify({
      lane: 'serial-1',
      complete: true,
      files: [{ file: 'test/s1.serial.test.ts', status: 'pass', durationMs: 12340 }],
    }));
    writeFileSync(join(serialDir, 'timings-serial-2', 'serial-timings.json'), JSON.stringify({
      lane: 'serial-2',
      complete: false,
      files: [{ file: 'test/s2.serial.test.ts', status: 'pass', durationMs: 99990 }],
    }));
    // Sibling serial-durations.txt beside an incomplete serial-timings.json must not bypass the complete/pass guard
    writeFileSync(join(serialDir, 'timings-serial-2', 'serial-durations.txt'), '99.99 test/s2.serial.test.ts\n');
    const serialRes = updateLaneWeights({ lane: 'serial', fromDir: serialDir, outDir, runId: '1', sha: 'a', tracked });
    expect(serialRes.updated).toBe(true);
    expect(JSON.parse(readFileSync(join(outDir, 'serial-weights.json'), 'utf8'))).toEqual({ 'test/s1.serial.test.ts': 12.34 });

    // E2E: full JSON timings + selected E2E log both work, and truncated logs are skipped
    const e2eDir = join(root, 'e2e');
    mkdirSync(join(e2eDir, 'timings-full-e2e-1'), { recursive: true });
    writeFileSync(join(e2eDir, 'timings-full-e2e-1', 'e2e-timings.json'), JSON.stringify({
      'test/e2e/one.test.ts': 15000,
    }));
    mkdirSync(join(e2eDir, 'timings-e2e-2'), { recursive: true });
    writeFileSync(join(e2eDir, 'timings-e2e-2', 'e2e.log'), [
      'Selected E2E (diff-relevant) 2\tcapture\t2026-12-01T00:00:00.000Z ##[gbrain-capture-start]',
      'Selected E2E (diff-relevant) 2\tcapture\t2026-12-01T00:00:00.100Z === two.test.ts ===',
      'Selected E2E (diff-relevant) 2\tcapture\t2026-12-01T00:00:08.000Z  1 pass',
      'Selected E2E (diff-relevant) 2\tcapture\t2026-12-01T00:00:08.000Z  0 fail',
      'Selected E2E (diff-relevant) 2\tcapture\t2026-12-01T00:00:08.000Z Ran 1 tests across 1 file. [8.00s]',
      'Selected E2E (diff-relevant) 2\tcapture\t2026-12-01T00:00:08.100Z Files: 1 total, 1 passed, 0 failed',
      'Selected E2E (diff-relevant) 2\tcapture\t2026-12-01T00:00:08.200Z ##[gbrain-capture-complete] exit=0',
    ].join('\n') + '\n');
    mkdirSync(join(e2eDir, 'timings-e2e-bad'), { recursive: true });
    writeFileSync(join(e2eDir, 'timings-e2e-bad', 'e2e.log'), [
      'Selected E2E (diff-relevant) 3\tcapture\t2026-12-01T00:00:00.000Z ##[gbrain-capture-start]',
      'Selected E2E (diff-relevant) 3\tcapture\t2026-12-01T00:00:00.100Z === one.test.ts ===',
      'Selected E2E (diff-relevant) 3\tcapture\t2026-12-01T00:00:09.000Z ##[gbrain-capture-complete] exit=1',
    ].join('\n') + '\n');
    const e2eRes = updateLaneWeights({ lane: 'e2e', fromDir: e2eDir, outDir, runId: '2', sha: 'b', tracked });
    expect(e2eRes.updated).toBe(true);
    expect(JSON.parse(readFileSync(join(outDir, 'e2e-weights.json'), 'utf8'))).toEqual({
      'test/e2e/one.test.ts': 15000,
      'test/e2e/two.test.ts': 8000,
    });

    // PG arms: JSON timings from postgres-unit-arms.ts (malformed JSON skipped cleanly)
    const armsDir = join(root, 'pg-arms');
    mkdirSync(join(armsDir, 'shard-1'), { recursive: true });
    writeFileSync(join(armsDir, 'shard-1', 'pg-arms-1.json'), JSON.stringify({ 'test/arm-a.test.ts': 42000 }));
    writeFileSync(join(armsDir, 'shard-1', 'pg-arms-bad.json'), '{not-json');
    const armsRes = updateLaneWeights({ lane: 'pg-arms', fromDir: armsDir, outDir, runId: '3', sha: 'c', tracked });
    expect(armsRes.updated).toBe(true);
    expect(JSON.parse(readFileSync(join(outDir, 'postgres-arm-weights.json'), 'utf8'))).toEqual({ 'test/arm-a.test.ts': 42000 });

    // Stress: manifest JSON iterations collapsed to per-file median, ignoring failed/timedOut iterations
    const stressDir = join(root, 'stress');
    mkdirSync(join(stressDir, 'shard-1'), { recursive: true });
    writeFileSync(join(stressDir, 'shard-1', 'manifest.json'), JSON.stringify({
      files: [{
        file: 'test/stress-a.test.ts',
        iterations: [
          { exit: 0, timedOut: false, durationMs: 10000 },
          { exit: 0, timedOut: false, durationMs: 50000 },
          { exit: 0, timedOut: false, durationMs: 20000 },
          { exit: 1, timedOut: false, durationMs: 100 },
          { exit: 0, timedOut: true, durationMs: 999999 },
        ],
      }],
    }));
    const stressRes = updateLaneWeights({ lane: 'stress', fromDir: stressDir, outDir, runId: '4', sha: 'd', tracked });
    expect(stressRes.updated).toBe(true);
    expect(JSON.parse(readFileSync(join(outDir, 'stress-iteration-weights.json'), 'utf8'))).toEqual({ 'test/stress-a.test.ts': 20000 });
  });

  test('fails soft (exits 0, preserves existing weights) on empty or missing timing directory', () => {
    const root = makeTemp('gbrain-cw-empty-');
    const outDir = join(root, 'cache');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'test-weights.json'), '{"test/keep.test.ts": 1234}\n');
    const ghOut = join(root, 'github_output.txt');
    const r = spawnSync(
      process.execPath,
      [SCRIPT, 'update', '--lane', 'unit', '--from-dir', join(root, 'missing'), '--out-dir', outDir, '--github-output-key', 'unit_updated'],
      {
        cwd: REPO,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_OUTPUT: ghOut },
      },
    );
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('skipped');
    expect(readFileSync(ghOut, 'utf8')).toContain('unit_updated=false\n');
    expect(readFileSync(join(outDir, 'test-weights.json'), 'utf8')).toBe('{"test/keep.test.ts": 1234}\n');
    expect(collectLaneTimings('unit', join(root, 'missing')).size).toBe(0);
  });

  test('cold cache fallback partitions deterministically and GBRAIN_SHARD_WEIGHTS_DIR overrides weight location', () => {
    const root = makeTemp('gbrain-cw-cold-');
    const missing = defaultWeightsPath('unit', root);
    expect(existsSync(missing)).toBe(false);
    const cold = loadWeights(missing);
    expect(cold.size).toBe(0);
    const files = ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/d.test.ts'];
    const p1 = partition(files, cold, 2);
    const p2 = partition(files, cold, 2);
    expect(p1).toEqual(p2);
    expect(p1.flat().sort()).toEqual(files);

    const custom = join(root, 'frozen');
    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, 'test-weights.json'), JSON.stringify({ 'test/d.test.ts': 9000, 'test/a.test.ts': 100 }));
    const res = spawnSync(process.execPath, [join(REPO, 'scripts', 'sharding.ts'), '1', '2', '--lane', 'unit'], {
      cwd: REPO,
      input: files.join('\n') + '\n',
      encoding: 'utf8',
      env: { ...process.env, [SHARD_WEIGHTS_DIR_ENV]: custom },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim().split('\n')).toContain('test/d.test.ts');
  });
});

describe('workflow shard-weight caching and required check preservation', () => {
  type Step = { name?: string; uses?: string; if?: string; with?: Record<string, string>; env?: Record<string, string> };
  type Job = { name?: string; needs?: string | string[]; if?: string; 'continue-on-error'?: boolean; steps?: Step[] };
  type Workflow = { jobs: Record<string, Job> };
  const readWf = (name: string) => load(readFileSync(join(REPO, '.github/workflows', name), 'utf8')) as Workflow;

  test('test.yml, e2e.yml, and persistence-validation.yml freeze shard weights per run and save only on master', () => {
    const testWf = readWf('test.yml');
    expect(testWf.jobs.changes!.steps!.some(s => s.uses?.startsWith('./.github/actions/upload-artifact') && s.with?.name === 'shard-weights')).toBe(true);
    expect(testWf.jobs.test!.steps!.some(s => s.uses?.startsWith('./.github/actions/download-artifact') && s.with?.name === 'shard-weights')).toBe(true);
    expect(testWf.jobs['serial-tests']!.steps!.some(s => s.uses?.startsWith('./.github/actions/download-artifact') && s.with?.name === 'shard-weights')).toBe(true);
    expect(testWf.jobs['enumeration-census-tests']!.steps!.some(s => s.uses?.startsWith('./.github/actions/download-artifact') && s.with?.name === 'shard-weights')).toBe(true);
    expect(testWf.jobs['serial-tests']!.steps!.filter(s => s.name === 'Upload serial timings')).toHaveLength(1);
    expect(testWf.jobs['save-shard-weights']!['continue-on-error']).toBe(true);
    expect(testWf.jobs['save-shard-weights']!.if).toContain("github.ref == 'refs/heads/master'");
    expect(testWf.jobs['save-shard-weights']!.if).toContain('!cancelled()');

    const e2eWf = readWf('e2e.yml');
    expect(e2eWf.jobs['prepare-e2e']!.steps!.some(s => s.uses?.startsWith('./.github/actions/upload-artifact') && s.with?.name === 'shard-weights')).toBe(true);
    expect(e2eWf.jobs['save-shard-weights']!['continue-on-error']).toBe(true);
    expect(e2eWf.jobs['save-shard-weights']!.if).toContain("github.ref == 'refs/heads/master'");
    expect(e2eWf.jobs['save-shard-weights']!.if).toContain('!cancelled()');
    expect(e2eWf.jobs['save-shard-weights']!.needs).toEqual(['prepare-e2e', 'selected-e2e', 'coverage-full-e2e']);

    const pgWf = readWf('persistence-validation.yml');
    expect(pgWf.jobs['prepare-pg-arms-weights']!.steps!.some(s => s.uses?.startsWith('actions/upload-artifact@') && s.with?.name === 'shard-weights-pg-arms')).toBe(true);
    expect(pgWf.jobs['unit-postgres-arms']!.needs).toContain('prepare-pg-arms-weights');
    expect(pgWf.jobs['save-pg-arms-weights']!['continue-on-error']).toBe(true);
    expect(pgWf.jobs['save-pg-arms-weights']!.if).toContain("github.ref == 'refs/heads/master'");
    expect(pgWf.jobs['save-pg-arms-weights']!.if).toContain('!cancelled()');

    const stressWf = readWf('stress.yml');
    expect(stressWf.jobs.plan!.steps!.some(s => s.uses?.startsWith('actions/cache/restore@') && s.with?.key?.includes('shard-weights-v1-stress-'))).toBe(true);
    expect(stressWf.jobs.result!.steps!.some(s => s.uses?.startsWith('actions/cache/save@') && s.with?.key?.includes('shard-weights-v1-stress-'))).toBe(true);

    for (const [wf, jobName, outputKey] of [
      [testWf, 'save-shard-weights', 'unit_updated'],
      [testWf, 'save-shard-weights', 'serial_updated'],
      [e2eWf, 'save-shard-weights', 'e2e_updated'],
      [pgWf, 'save-pg-arms-weights', 'pg_arms_updated'],
      [stressWf, 'result', 'stress_updated'],
    ] as const) {
      const saveSteps = wf.jobs[jobName]!.steps!.filter(s => s.uses?.startsWith('actions/cache/save@'));
      expect(saveSteps.some(s => s.if?.includes(`steps.update-weights.outputs.${outputKey} == 'true'`) && s.with?.key?.includes('github.run_attempt'))).toBe(true);
    }

    // actions/cache hashes the exact path list into the cache version: every restore
    // for a lane across all workflows must use the exact same path block as its save.
    const normPath = (p?: string) => (p ?? '').trim().split('\n').map(l => l.trim()).filter(Boolean).join('\n');
    const allWorkflows = [testWf, e2eWf, pgWf, stressWf];
    const savePaths = new Map<string, string>();
    const restorePaths = new Map<string, string[]>();
    for (const wf of allWorkflows) {
      for (const job of Object.values(wf.jobs)) {
        for (const step of job.steps ?? []) {
          const m = /shard-weights-v1-([a-z0-9-]+)-/.exec(step.with?.key ?? '');
          if (!m) continue;
          const lane = m[1]!;
          if (step.uses?.startsWith('actions/cache/save@')) {
            savePaths.set(lane, normPath(step.with?.path));
          } else if (step.uses?.startsWith('actions/cache/restore@')) {
            const list = restorePaths.get(lane) ?? [];
            list.push(normPath(step.with?.path));
            restorePaths.set(lane, list);
          }
        }
      }
    }
    for (const lane of ['unit', 'serial', 'e2e', 'pg-arms', 'stress']) {
      const expected = savePaths.get(lane);
      expect(expected, `missing save path for ${lane}`).toBeDefined();
      const restores = restorePaths.get(lane) ?? [];
      expect(restores.length, `missing restore steps for ${lane}`).toBeGreaterThan(0);
      for (const p of restores) {
        expect(p, `cache path mismatch for ${lane}`).toBe(expected!);
      }
    }
  });

  test('preserves all ruleset 24519255 required check job names', () => {
    const testWf = readWf('test.yml');
    for (const job of ['typecheck', 'verify', 'gitleaks', 'dependency-audit', 'executed-receipts', 'stress-changed-tests']) {
      expect(testWf.jobs[job]).toBeDefined();
    }
    expect(readWf('stress.yml').jobs.result!.name).toContain('stress-changed-tests result');
    expect(readWf('semgrep.yml').jobs.semgrep).toBeDefined();
    expect(readWf('harness-check.yml').jobs.keyless).toBeDefined();
    expect(readWf('fix-wave-gate.yml').jobs['contributor-gate']).toBeDefined();
  });

  test('run-e2e.sh writes GBRAIN_E2E_TIMINGS_OUT only when all files pass', () => {
    const root = makeTemp('gbrain-cw-e2e-out-');
    const childEnv: Record<string, string | undefined> = { ...process.env, DATABASE_URL: '' };
    delete childEnv.COVERAGE_DIR;
    delete childEnv.GBRAIN_TEST_RECEIPT_DIR;
    delete childEnv.SHARD;

    const passOut = join(root, 'pass-timings.json');
    const passRes = spawnSync('bash', [join(REPO, 'scripts', 'run-e2e.sh'), 'test/scripts/check-no-committed-shard-weights.test.ts'], {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...childEnv, GBRAIN_E2E_TIMINGS_OUT: passOut },
    });
    expect(passRes.status, passRes.stdout + passRes.stderr).toBe(0);
    expect(existsSync(passOut)).toBe(true);
    const timings = JSON.parse(readFileSync(passOut, 'utf8')) as Record<string, number>;
    expect(timings['test/scripts/check-no-committed-shard-weights.test.ts']).toBeGreaterThan(0);

    const failFile = join(root, 'fail.test.ts');
    writeFileSync(failFile, "import { test, expect } from 'bun:test'; test('boom', () => expect(1).toBe(2));\n");
    const failOut = join(root, 'fail-timings.json');
    const failRes = spawnSync('bash', [join(REPO, 'scripts', 'run-e2e.sh'), failFile], {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...childEnv, GBRAIN_E2E_TIMINGS_OUT: failOut },
    });
    expect(failRes.status).toBe(1);
    expect(existsSync(failOut)).toBe(false);
  });
});
