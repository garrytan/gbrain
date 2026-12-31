import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';
import { FAST_PASS_CUTOFF_MS, FAST_PASS_SHARDS, selectFastFiles } from '../../scripts/ci-fast-pass.ts';
import { judge } from '../../scripts/ci-unit-suite-gate.ts';
import type { WeightMap } from '../../scripts/sharding.ts';

// The fast pass (docs/ci-event-parity.md#fast-pass-first): a full-profile manual
// run starts with the unit files whose mined shard weight is under 2 s, and the
// expensive lanes start only if it passes. Nothing is skipped: the unit shards
// still run every file.

type Job = { if?: string; name?: string; needs?: string[]; steps?: Array<{ name?: string; run?: string; uses?: string; env?: Record<string, string>; with?: Record<string, unknown> }> };
type Workflow = { on: { workflow_dispatch: { inputs: Record<string, { type: string; default: unknown }> } }; jobs: Record<string, Job> };
const root = join(import.meta.dir, '..', '..');
const unit = load(readFileSync(join(root, '.github/workflows/test.yml'), 'utf8')) as Workflow;

const weights = (entries: Record<string, number>): WeightMap => new Map(Object.entries(entries));

describe('fast file selection', () => {
  test('a file is fast only when its mined weight is under the cutoff, in weights', () => {
    const all = ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'];
    const sel = selectFastFiles(all, weights({ 'test/a.test.ts': 10, 'test/b.test.ts': 1999, 'test/c.test.ts': 2000 }));
    expect(sel.files).toEqual(['test/a.test.ts', 'test/b.test.ts']);
    expect(sel).toMatchObject({ weighted: 3, unweighted: 0, slow: 1, weightsMissing: false });
    expect(sel.totalMs).toBe(2009);
    expect(FAST_PASS_CUTOFF_MS).toBe(2000);
  });

  test('a file with no weight is never fast, and missing weights select nothing', () => {
    const all = ['test/new.test.ts'];
    expect(selectFastFiles(all, weights({})).files).toEqual([]);
    expect(selectFastFiles(all, weights({})).weightsMissing).toBe(true);
    expect(selectFastFiles(all, weights({ 'test/other.test.ts': 1 }))).toMatchObject({ files: [], unweighted: 1, weightsMissing: false });
  });

  test('the script prints the fast files, and nothing (exit 0) when no weight can call a file fast', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-fast-pass-'));
    try {
      const run = (w: Record<string, number>, files: string[]) => {
        const weightsDir = join(dir, 'weights');
        spawnSync('mkdir', ['-p', weightsDir]);
        writeFileSync(join(weightsDir, 'test-weights.json'), JSON.stringify(w));
        const summary = join(dir, 'summary.md');
        const out = spawnSync(process.execPath, [join(root, 'scripts/ci-fast-pass.ts'), '--select', '--summary', summary], {
          cwd: root, input: files.join('\n') + '\n', encoding: 'utf8',
          env: { ...process.env, GBRAIN_SHARD_WEIGHTS_DIR: weightsDir },
        });
        return { out, summary: readFileSync(summary, 'utf8') };
      };
      const yes = run({ 'test/a.test.ts': 5, 'test/b.test.ts': 5000 }, ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts']);
      expect(yes.out.status).toBe(0);
      expect(yes.out.stdout.trim()).toBe('test/a.test.ts');
      expect(yes.summary).toContain('1 of 3 unit files');
      const none = run({}, ['test/a.test.ts']);
      expect(none.out.status).toBe(0);
      expect(none.out.stdout).toBe('');
      expect(none.summary).toContain('missing or empty');
      expect(none.summary).toContain('the full suite starts now and runs every file');
      const nothingUnder = run({ 'test/a.test.ts': 90000 }, ['test/a.test.ts']);
      expect(nothingUnder.out.status).toBe(0);
      expect(nothingUnder.out.stdout).toBe('');
      expect(nothingUnder.summary).toContain('No unit file has a mined weight under');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fast pass in test.yml', () => {
  const evaluate = (expression: string, context: Record<string, unknown>) =>
    runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '')
      .replace(/needs\.([\w-]+)\./g, (_, job) => `needs['${job}'].`)
      .replace(/outputs\.([\w-]+)/g, (_, key) => `outputs['${key}']`), {
      always: () => true, cancelled: () => false,
      github: { event_name: context.event },
      inputs: context.inputs ?? {},
      needs: {
        changes: { result: 'success', outputs: {} }, 'fast-pass-gate': { result: context.gate ?? 'success' },
        'dynamic-ci': { result: 'skipped', outputs: {} }, 'macos-scope': { result: 'success', outputs: {} },
      },
    }, { timeout: 100 });

  test('the dispatch input exists, is off by default, and the fast pass runs only on a full-profile dispatch', () => {
    expect(unit.on.workflow_dispatch.inputs.full_after_fast_failure).toMatchObject({ type: 'boolean', default: false });
    expect(unit.jobs['fast-pass'].needs).toEqual(['changes']);
    const full = { native_only: false, race_hunt: false, stress_files: '', stress_base: '', full_after_fast_failure: false };
    expect(Boolean(evaluate(unit.jobs['fast-pass'].if!, { event: 'workflow_dispatch', inputs: full }))).toBe(true);
    expect(Boolean(evaluate(unit.jobs['fast-pass'].if!, { event: 'workflow_dispatch', inputs: { ...full, full_after_fast_failure: true } }))).toBe(false);
    for (const event of ['pull_request', 'push', 'merge_group', 'schedule']) {
      expect(Boolean(evaluate(unit.jobs['fast-pass'].if!, { event, inputs: full })), event).toBe(false);
    }
    for (const input of ['native_only', 'race_hunt']) {
      expect(Boolean(evaluate(unit.jobs['fast-pass'].if!, { event: 'workflow_dispatch', inputs: { ...full, [input]: true } })), input).toBe(false);
    }
    for (const key of ['stress_files', 'stress_base']) {
      expect(Boolean(evaluate(unit.jobs['fast-pass'].if!, { event: 'workflow_dispatch', inputs: { ...full, [key]: 'x' } })), key).toBe(false);
    }
  });

  test('every expensive lane waits for the fast pass and runs nothing when it failed or was cancelled', () => {
    const gated = ['test', 'serial-tests', 'slow-brainbench-e2e', 'brainbench', 'slow-entity-resolve-perf', 'admin-browser',
      'shared-skills-compatibility', 'persistence-validation', 'native-locks'];
    for (const name of gated) expect(unit.jobs[name].needs, name).toContain('fast-pass-gate');
    for (const name of gated) {
      const job = unit.jobs[name];
      for (const gate of ['failure', 'cancelled']) {
        expect(Boolean(evaluate(job.if!, { event: 'workflow_dispatch', inputs: { native_only: false, race_hunt: false, stress_files: '', stress_base: '' }, gate })), `${name}: ${gate}`).toBe(false);
      }
      // A push has no fast pass, so the lane starts as it always has.
      expect(Boolean(evaluate(job.if!, { event: 'push', gate: 'skipped' })), `${name}: push`).toBe(true);
    }
    expect(FAST_PASS_SHARDS).toBe((unit.jobs['fast-pass'] as Job & { strategy: { matrix: { shard: number[] } } }).strategy.matrix.shard.length);
  });

  test('a failed or cancelled fast pass can never yield a green full run', () => {
    // The gate fails the run, and the lanes it gates are skipped, so the three
    // required checks read their needs as not-success rather than as a clean skip.
    const gate = unit.jobs['fast-pass-gate'];
    expect(gate.needs).toEqual(['fast-pass']);
    expect(gate.if).toContain('always()');
    const script = gate.steps!.find(step => step.name === 'Judge the fast pass')!.run!;
    const bash = (result: string) => spawnSync('bash', ['-e', '-c', script], {
      cwd: root, encoding: 'utf8',
      env: { PATH: process.env.PATH, FAST_PASS: result, FULL_AFTER_FAILURE: 'false', GITHUB_STEP_SUMMARY: join(tmpdir(), 'gbrain-fast-gate-note.md') },
    });
    expect(bash('success').status).toBe(0);
    expect(bash('skipped').status).toBe(0);
    for (const result of ['failure', 'cancelled']) {
      const run = bash(result);
      expect(run.status, result).toBe(1);
      expect(run.stdout, result).toContain('::error::fast pass ' + result + ' — the full suite was not started');
    }
    // test-status, full-suite and unit-suite-gate already read a skipped or failed
    // need as a red run; the fast pass adds no way for them to read it as green.
    for (const job of ['test-status', 'full-suite']) {
      expect(unit.jobs[job].if, job).toContain('always()');
    }
    const status = unit.jobs['test-status'].steps!.find(step => step.name === 'Aggregate result')!.run!;
    expect(status).toContain('!= "success"');
    expect(unit.jobs['full-suite'].if).toContain('always()');
  });

  const FULL = { native_only: false, race_hunt: false, stress_files: '', stress_base: '', full_after_fast_failure: false };
  const GATED = ['test', 'serial-tests', 'slow-brainbench-e2e', 'brainbench', 'slow-entity-resolve-perf', 'admin-browser',
    'shared-skills-compatibility', 'persistence-validation', 'native-locks'];
  const shell = (script: string, env: Record<string, string> = {}) =>
    spawnSync('bash', ['-e', '-c', script], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH!, GITHUB_STEP_SUMMARY: '/dev/null', ...env } }).status;
  const step = (job: string, name: string) => unit.jobs[job].steps!.find(s => s.name === name)!.run!;
  // What GitHub does with one dispatch: the gate's own script, each lane's condition, then the three required checks on
  // the results those leave. Every job outside the fast pass and the lanes it gates passes.
  function run(fastPass: string, inputs: Record<string, unknown> = FULL, gateOverride?: string) {
    const gate = gateOverride ?? (shell(step('fast-pass-gate', 'Judge the fast pass'), { FAST_PASS: fastPass, FULL_AFTER_FAILURE: String(inputs.full_after_fast_failure) }) === 0 ? 'success' : 'failure');
    const lanes = Object.fromEntries(GATED.map(name => [name, evaluate(unit.jobs[name].if!, { event: 'workflow_dispatch', inputs, gate }) ? 'success' : 'skipped']));
    const aggregate = step('test-status', 'Aggregate result').replace(/\$\{\{ needs\.([\w-]+)\.result \}\}/g, (_, job) => lanes[job] ?? 'success');
    const testStatus = shell(aggregate) === 0 ? 'success' : 'failure';
    return {
      started: GATED.filter(name => lanes[name] === 'success'),
      testStatus,
      fullSuite: shell(step('full-suite', 'Require test-status'), { TEST_STATUS: testStatus }) === 0 ? 'success' : 'failure',
      unitGate: judge({ event: 'workflow_dispatch', test: lanes.test!, reuse: '' }).ok ? 'success' : 'failure',
    };
  }

  test('test-status, full-suite and unit-suite-gate end red when the fast pass fails, is cancelled or times out, or its gate does not finish', () => {
    const red = { started: [], testStatus: 'failure', fullSuite: 'failure', unitGate: 'failure' };
    for (const result of ['failure', 'cancelled', 'timed_out', '']) expect(run(result), result).toEqual(red);
    for (const gate of ['failure', 'cancelled']) expect(run('success', FULL, gate), `gate ${gate}`).toEqual(red);
    // The three always run, so none of them can be skipped into a pass.
    for (const job of ['test-status', 'full-suite', 'unit-suite-gate']) expect(evaluate(unit.jobs[job].if!, { event: 'workflow_dispatch', inputs: FULL, gate: 'failure' }), job).toBe(true);
    expect(run('success')).toEqual({ started: GATED, testStatus: 'success', fullSuite: 'success', unitGate: 'success' });
  });

  test('full_after_fast_failure skips the fast pass and starts every lane', () => {
    const inputs = { ...FULL, full_after_fast_failure: true };
    expect(evaluate(unit.jobs['fast-pass'].if!, { event: 'workflow_dispatch', inputs })).toBe(false);
    expect(run('skipped', inputs)).toEqual({ started: GATED, testStatus: 'success', fullSuite: 'success', unitGate: 'success' });
  });

  test('the full-ci label dispatches a full run that starts with the fast pass', () => {
    const label = readFileSync(join(root, '.github/workflows/full-ci.yml'), 'utf8');
    const dispatches = label.split('\n').filter(line => !line.trim().startsWith('#')).flatMap(line => line.match(/gh workflow run test\.yml [^)&]*?(?= 2>&1| ;;|$)/g) ?? []);
    expect(dispatches.length).toBeGreaterThanOrEqual(3);
    for (const line of dispatches) expect(line.match(/-f \S+/g) ?? [], line).toEqual(line.includes('-f') ? ['-f macos=true'] : []);
    for (const macos of [false, true]) expect(evaluate(unit.jobs['fast-pass'].if!, { event: 'workflow_dispatch', inputs: { ...FULL, macos } })).toBe(true);
  });

  test('the fast pass leaves nothing the receipt, coverage or timing collectors read, so no test counts twice', () => {
    const uploads = unit.jobs['fast-pass'].steps!.filter(s => s.uses?.includes('upload-artifact')).map(s => String(s.with!.name));
    expect(uploads).toEqual(['fast-pass-log-${{ matrix.shard }}', 'fast-pass-receipts-${{ matrix.shard }}']);
    expect(JSON.stringify(unit.jobs.test)).not.toContain('GBRAIN_SHARD_PACK_FAST_PASS');
    for (const job of ['executed-receipts', 'coverage-report', 'save-shard-weights']) {
      const patterns = unit.jobs[job].steps!.map(s => s.with?.pattern).filter(Boolean).map(String);
      expect(patterns.length, job).toBeGreaterThan(0);
      for (const pattern of patterns) expect(new Bun.Glob(pattern).match('fast-pass-log-1'), `${job}: ${pattern}`).toBe(false);
      // Its receipts are read only by executed-receipts, and only when the gate failed, so the unit shards never ran.
      for (const s of unit.jobs[job].steps!.filter(s => s.with?.pattern && new Bun.Glob(String(s.with.pattern)).match('fast-pass-receipts-1'))) {
        expect({ job, if: (s as { if?: string }).if }).toEqual({ job: 'executed-receipts', if: "${{ needs.fast-pass-gate.result == 'failure' || needs.fast-pass-gate.result == 'cancelled' }}" });
      }
    }
  });

  test('a failed fast pass names its failing test in an incomplete manifest, and a passed one adds nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-fast-manifest-'));
    try {
      const receipt = (folder: string, lane: string, file: string, body: string, exit: number) => {
        mkdirSync(folder, { recursive: true });
        const id = join(folder, `${lane}--s1of1--primary`);
        writeFileSync(`${id}.receipt`, `version=1\nlane=${lane}\nkind=primary\nshard=1\nof=1\narm=\nsha=${'a'.repeat(40)}\nroot=\nrun_id=5\nrun_attempt=1\nstarted=1\nexit=${exit}\n`);
        writeFileSync(`${id}.files`, `${file}\n`);
        writeFileSync(`${id}.junit.xml`, `<?xml version="1.0"?><testsuites tests="1"><testsuite name="${file}" file="${file}" tests="1"><testcase name="t" file="${file}">${body}</testcase></testsuite></testsuites>`);
      };
      receipt(join(dir, 'receipts', 'receipts-verify'), 'verify', 'scripts/check.sh', '', 0);
      // One failed shard downloads straight into the folder; several each get a subfolder.
      for (const [layout, folder] of [['one', 'one'], ['many', 'many/fast-pass-receipts-1']] as const) receipt(join(dir, folder), 'unit', 'test/a.test.ts', '<failure message="x"/>', 1);
      const script = step('executed-receipts', 'Failure and execution manifest (nightly-watch evidence)')
        .replace('--receipts-dir "$RUNNER_TEMP/receipts"', `--receipts-dir ${join(dir, 'receipts')}`);
      for (const layout of ['one', 'many']) {
        for (const gate of ['failure', 'success', 'skipped']) {
          const out = join(dir, 'manifest.json');
          const run = spawnSync('bash', ['-e', '-c', script.replace('"$RUNNER_TEMP/fast-pass"', join(dir, gate === 'failure' ? layout : 'absent'))
            .replace('"$RUNNER_TEMP/ci-manifest.json"', out).replace(' --summary "$GITHUB_STEP_SUMMARY"', '')], {
            cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH!, FAST_PASS_GATE: gate, GITHUB_RUN_ID: '5', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'a'.repeat(40) },
          });
          expect({ layout, gate, status: run.status }).toEqual({ layout, gate, status: 0 });
          const manifest = JSON.parse(readFileSync(out, 'utf8'));
          expect({ layout, gate, complete: manifest.complete, failed: manifest.failures.map((f: { file: string }) => f.file) })
            .toEqual(gate === 'failure' ? { layout, gate, complete: false, failed: ['test/a.test.ts'] } : { layout, gate, complete: true, failed: [] });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the unit shards still run every file', () => {
  const list = (args: string[], weightsDir: string) => new Promise<string[]>((resolve, reject) => {
    const child = spawn('bash', ['scripts/test-shard.sh', '--dry-run-list', ...args], { cwd: root, env: { ...process.env, GBRAIN_SHARD_WEIGHTS_DIR: weightsDir } });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out.split('\n').filter(Boolean)) : reject(new Error(`exit ${code}`)));
  });

  test('every file runs once in the unit shards, fast, slow or never timed; the fast pass runs each fast file once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-fast-partition-'));
    try {
      const all = await list(['1', '1'], dir);
      const untimed = 'test/scripts/ci-fast-pass.test.ts';
      expect(all).toContain(untimed);
      const timed = all.filter(f => f !== untimed);
      const fast = timed.filter((_, i) => i % 3 !== 0);
      writeFileSync(join(dir, 'test-weights.json'), JSON.stringify(Object.fromEntries(timed.map((f, i) => [f, i % 3 === 0 ? 5000 : 500]))));
      const [unitShards, fastShards] = await Promise.all([[], ['--fast-pass']].map(mode => Promise.all(['1', '2', '3'].map(shard => list([...mode, shard, '3'], dir)))));
      expect(unitShards!.flat().sort()).toEqual([...all].sort());
      expect(fastShards!.flat().sort()).toEqual([...fast].sort());
      expect(fastShards!.every(shard => shard.length > 0)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
