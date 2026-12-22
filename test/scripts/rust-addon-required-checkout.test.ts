import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';

// The required addon check must test the commit under review across prepare, every shard, and the required aggregator.
// On a pull request, actions/checkout without a ref gets the synthetic merge of the pull request into master, so a green
// run says nothing about the pull request's own head.
type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = {
  name?: string;
  'runs-on'?: string;
  needs?: string | string[];
  if?: string;
  strategy?: { 'fail-fast'?: boolean; matrix?: { shard?: number[] } };
  outputs?: Record<string, string>;
  services?: Record<string, { image?: string }>;
  steps: Step[];
};
type Workflow = { jobs: Record<string, Job> };
const text = readFileSync(join(import.meta.dir, '../../.github/workflows/rust-addon-required.yml'), 'utf8');
const workflow = load(text) as Workflow;
const EXPRESSION = '${{ github.event.pull_request.head.sha || github.sha }}';
// A missing property is empty in a workflow expression, so read every property with optional chaining.
const evaluate = (expression: string, context: object): unknown =>
  runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '').replace(/\./g, '?.'), JSON.parse(JSON.stringify(context)));

describe('rust-addon-required tests the commit under review across prepare, shards, and aggregator', () => {
  const expectedJobs = ['rust-addon-prepare', 'rust-addon-shard', 'rust-addon-required'] as const;

  test('workflow splits into shared prepare, K=4 shard matrix on standard-4, and required rust-addon-required aggregator on ubicloud-standard-2 for cache co-location', () => {
    for (const jobId of expectedJobs) expect(workflow.jobs[jobId], jobId).toBeDefined();
    expect(workflow.jobs['rust-addon-prepare']!['runs-on']).toBe('ubicloud-standard-4-ubuntu-2404');
    expect(workflow.jobs['rust-addon-prepare']!.services).toBeUndefined();
    expect(workflow.jobs['rust-addon-shard']!['runs-on']).toBe('ubicloud-standard-4-ubuntu-2404');
    expect(workflow.jobs['rust-addon-shard']!.needs).toBe('rust-addon-prepare');
    expect(workflow.jobs['rust-addon-shard']!.strategy?.matrix?.shard).toEqual([1, 2, 3, 4]);
    expect(workflow.jobs['rust-addon-shard']!.strategy?.['fail-fast']).toBe(false);
    expect(workflow.jobs['rust-addon-required']!.name).toBe('rust-addon-required');
    expect(workflow.jobs['rust-addon-required']!['runs-on']).toBe('ubicloud-standard-2-ubuntu-2404');
    expect(workflow.jobs['rust-addon-required']!.needs).toEqual(['rust-addon-prepare', 'rust-addon-shard']);
    expect(workflow.jobs['rust-addon-required']!.if).toBe('always()');
  });

  test('shared prepare builds/restores the addon once and passes run-scoped artifacts safe for Re-run failed jobs (no run_attempt, overwrite: true)', () => {
    const prepareSteps = workflow.jobs['rust-addon-prepare']!.steps;
    const shardSteps = workflow.jobs['rust-addon-shard']!.steps;
    const aggSteps = workflow.jobs['rust-addon-required']!.steps;
    expect(prepareSteps.some(s => s.uses === './.github/actions/cached-rust-addon')).toBe(true);
    expect(shardSteps.some(s => s.uses === './.github/actions/cached-rust-addon')).toBe(false);
    expect(workflow.jobs['rust-addon-prepare']!.outputs?.['addon-sha256']).toBeDefined();
    const upload = prepareSteps.find(s => s.uses?.startsWith('actions/upload-artifact@') && String(s.with?.name ?? '').includes('rust-addon-binary'));
    expect(upload).toBeDefined();
    expect(String(upload!.with?.name)).toContain('github.run_id');
    // Re-run failed jobs keeps passing attempt-1 jobs on attempt 1 while retried jobs advance to attempt 2:
    // artifact names/patterns must omit github.run_attempt and uploads must set overwrite: true.
    for (const jobId of expectedJobs) {
      for (const step of workflow.jobs[jobId]!.steps) {
        if (step.uses?.startsWith('actions/upload-artifact@')) {
          expect(String(step.with?.name ?? ''), `${jobId}:${step.name}`).not.toContain('github.run_attempt');
          expect(step.with?.overwrite, `${jobId}:${step.name}`).toBe(true);
        }
        if (step.uses?.startsWith('actions/download-artifact@')) {
          expect(String(step.with?.name ?? ''), `${jobId}:${step.name}`).not.toContain('github.run_attempt');
          expect(String(step.with?.pattern ?? ''), `${jobId}:${step.name}`).not.toContain('github.run_attempt');
        }
      }
    }
    const aggCheckouts = aggSteps.filter(s => s.uses?.startsWith('actions/checkout@'));
    for (const c of aggCheckouts) {
      expect(c.with?.['sparse-checkout']).toBe('scripts/ci-rust-addon-shard.ts');
      expect(c.with?.['sparse-checkout-cone-mode']).toBe(false);
    }
  });

  test('own addon cache is saved only by the aggregator after all shards pass verification, with exact key and no restore-keys', () => {
    const aggSteps = workflow.jobs['rust-addon-required']!.steps;
    const saveAddon = aggSteps.find(s => s.uses?.startsWith('actions/cache/save@') && String(s.with?.path ?? '').includes('gbrain_engine.linux-x64-glibc.node'));
    expect(saveAddon).toBeDefined();
    expect(saveAddon!.if).toContain("steps.verify.outcome == 'success'");
    expect(saveAddon!.if).toContain("engine-hit != 'true'");
    expect(saveAddon!.if).toContain("own-hit != 'true'");
    expect(String(saveAddon!.with?.key)).toContain('needs.rust-addon-prepare.outputs.own');
    // Shard weights are saved only on master pushes after all shards verify.
    const saveWeights = aggSteps.find(s => s.uses?.startsWith('actions/cache/save@') && String(s.with?.path ?? '').includes('rust-addon-weights.json'));
    expect(saveWeights).toBeDefined();
    expect(saveWeights!.if).toContain("steps.verify.outcome == 'success'");
    expect(saveWeights!.if).toContain("github.event_name == 'push'");
    expect(saveWeights!.if).toContain("github.ref == 'refs/heads/master'");
  });

  for (const jobId of expectedJobs) {
    describe(`job ${jobId} checkout & head-SHA guard`, () => {
      test('both checkout attempts name the commit, never the default ref', () => {
        const steps = workflow.jobs[jobId]!.steps;
        const checkouts = steps.filter(step => step.uses?.startsWith('actions/checkout@'));
        expect(checkouts).toHaveLength(2);
        for (const step of checkouts) {
          expect(step.with?.ref).toBe(EXPRESSION);
          expect(step.with?.['persist-credentials']).toBe(false);
        }
      });

      test('a step right after the checkouts fails the job when HEAD is not the expected commit', () => {
        const steps = workflow.jobs[jobId]!.steps;
        const checkouts = steps.filter(step => step.uses?.startsWith('actions/checkout@'));
        const guardIndex = steps.findIndex(step => /git rev-parse HEAD/.test(step.run ?? ''));
        const guard = steps[guardIndex];
        expect(guard).toBeDefined();
        expect(guardIndex).toBeGreaterThan(steps.indexOf(checkouts[1]!));
        expect(
          steps.slice(steps.indexOf(checkouts[1]!) + 1, guardIndex).filter(step => step.uses?.startsWith('./') || /bun /.test(step.run ?? '')),
        ).toEqual([]);
        expect(guard!.if).toBeUndefined();
        expect(guard!.env).toEqual({
          EVENT_NAME: '${{ github.event_name }}',
          PR_HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
          PUSH_SHA: '${{ github.sha }}',
        });
      });
    });
  }

  test('the commit is the pull request head on a pull request and the pushed commit on a push', () => {
    const checkouts = workflow.jobs['rust-addon-prepare']!.steps.filter(step => step.uses?.startsWith('actions/checkout@'));
    const ref = String(checkouts[0]!.with?.ref);
    expect(evaluate(ref, { github: { event_name: 'pull_request', sha: 'merge-sha', event: { pull_request: { head: { sha: 'head-sha' } } } } })).toBe('head-sha');
    expect(evaluate(ref, { github: { event_name: 'push', sha: 'push-sha', event: {} } })).toBe('push-sha');
  });

  describe('fail-closed digest and upstream-result gates execute as real bash steps', () => {
    const shardVerifyStep = workflow.jobs['rust-addon-shard']!.steps.find(
      s => /sha256sum/.test(s.run ?? '') && /EXPECTED_WEIGHTS_SHA256/.test(s.run ?? ''),
    )!;
    const aggGateStep = workflow.jobs['rust-addon-required']!.steps.find(
      s => /PREPARE_RESULT/.test(s.run ?? '') && /SHARD_RESULT/.test(s.run ?? ''),
    )!;
    const aggCacheVerifyStep = workflow.jobs['rust-addon-required']!.steps.find(
      s => /refusing to cache addon/.test(s.run ?? ''),
    )!;

    const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

    test('shard digest verification accepts matching files and rejects missing, empty-expected, or tampered addon/weights', () => {
      const dir = mkdtempSync(join(tmpdir(), 'addon-digest-'));
      try {
        mkdirSync(join(dir, 'rust/target/addon'), { recursive: true });
        mkdirSync(join(dir, '.context/shard-weights'), { recursive: true });
        const addonPath = join(dir, 'rust/target/addon/gbrain_engine.linux-x64-glibc.node');
        const weightsPath = join(dir, '.context/shard-weights/rust-addon-weights.json');
        const addonBody = 'binary-addon-bytes';
        const weightsBody = '{"shadow-seed-pieces":270000}\n';
        writeFileSync(addonPath, addonBody);
        writeFileSync(weightsPath, weightsBody);
        const goodAddon = sha256(addonBody);
        const goodWeights = sha256(weightsBody);

        const run = (env: Record<string, string>) =>
          spawnSync('bash', ['-e', '-c', shardVerifyStep.run!], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH!, ...env } });

        expect(run({ EXPECTED_ADDON_SHA256: goodAddon, EXPECTED_WEIGHTS_SHA256: goodWeights }).status).toBe(0);
        expect(run({ EXPECTED_ADDON_SHA256: '', EXPECTED_WEIGHTS_SHA256: goodWeights }).status).not.toBe(0);
        expect(run({ EXPECTED_ADDON_SHA256: '0'.repeat(64), EXPECTED_WEIGHTS_SHA256: goodWeights }).status).not.toBe(0);
        expect(run({ EXPECTED_ADDON_SHA256: goodAddon, EXPECTED_WEIGHTS_SHA256: '' }).status).not.toBe(0);
        expect(run({ EXPECTED_ADDON_SHA256: goodAddon, EXPECTED_WEIGHTS_SHA256: 'f'.repeat(64) }).status).not.toBe(0);
        rmSync(addonPath);
        expect(run({ EXPECTED_ADDON_SHA256: goodAddon, EXPECTED_WEIGHTS_SHA256: goodWeights }).status).not.toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('aggregator upstream gate passes only when both prepare and shard results are success', () => {
      const run = (PREPARE_RESULT: string, SHARD_RESULT: string) =>
        spawnSync('bash', ['-e', '-c', aggGateStep.run!], { encoding: 'utf8', env: { PATH: process.env.PATH!, PREPARE_RESULT, SHARD_RESULT } });
      expect(run('success', 'success').status).toBe(0);
      expect(run('failure', 'skipped').status).not.toBe(0);
      expect(run('success', 'failure').status).not.toBe(0);
      expect(run('success', 'cancelled').status).not.toBe(0);
    });

    test('aggregator weights sha256 gate passes on match and refuses mismatch or empty expected digest', () => {
      const aggWeightsVerifyStep = workflow.jobs['rust-addon-required']!.steps.find(
        s => /EXPECTED_WEIGHTS_SHA256/.test(s.run ?? ''),
      )!;
      expect(aggWeightsVerifyStep).toBeDefined();
      const dir = mkdtempSync(join(tmpdir(), 'addon-agg-weights-'));
      try {
        mkdirSync(join(dir, '.context/shard-weights'), { recursive: true });
        const body = '{"shadow-seed-pieces":270000}\n';
        writeFileSync(join(dir, '.context/shard-weights/rust-addon-weights.json'), body);
        const good = sha256(body);
        const run = (EXPECTED_WEIGHTS_SHA256: string) =>
          spawnSync('bash', ['-e', '-c', aggWeightsVerifyStep.run!], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH!, EXPECTED_WEIGHTS_SHA256 } });
        expect(run(good).status).toBe(0);
        expect(run('').status).not.toBe(0);
        expect(run('2'.repeat(64)).status).not.toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('aggregator pre-cache sha256 gate passes on match and refuses mismatch or empty expected digest', () => {
      const dir = mkdtempSync(join(tmpdir(), 'addon-cache-verify-'));
      try {
        mkdirSync(join(dir, 'rust/target/addon'), { recursive: true });
        const body = 'verified-addon-payload';
        writeFileSync(join(dir, 'rust/target/addon/gbrain_engine.linux-x64-glibc.node'), body);
        const good = sha256(body);
        const run = (EXPECTED_ADDON_SHA256: string) =>
          spawnSync('bash', ['-e', '-c', aggCacheVerifyStep.run!], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH!, EXPECTED_ADDON_SHA256 } });
        expect(run(good).status).toBe(0);
        expect(run('').status).not.toBe(0);
        expect(run('1'.repeat(64)).status).not.toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('the lane-file check, run on a checkout that lacks a listed test file', () => {
    const shardSteps = workflow.jobs['rust-addon-shard']?.steps ?? [];
    const body = shardSteps.find(step => /^\s*missing=\(\)/m.test(step.run ?? ''))?.run ?? '';
    const check = /^( *)missing=\(\)\n[\s\S]*?\n\1fi\n/m.exec(body)?.[0] ?? '';

    test('sits after the lane list and before shard selection and pool start', () => {
      expect(check).not.toBe('');
      expect(body.indexOf(check)).toBeGreaterThan(body.indexOf('done < <(LC_ALL=C ls -S test/engine-parity/*.test.ts)'));
      expect(body.indexOf(check)).toBeLessThan(body.indexOf('scripts/ci-rust-addon-shard.ts select'));
      expect(body.indexOf('scripts/ci-rust-addon-shard.ts select')).toBeLessThan(body.indexOf('xargs -P'));
    });

    const runCheck = (present: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), 'addon-lanes-'));
      try {
        mkdirSync(join(dir, 'pool'));
        writeFileSync(join(dir, 'pool', 'order.txt'), '001\n');
        writeFileSync(join(dir, 'pool', '001.file'), 'test/newer.test.ts\n');
        if (present) {
          mkdirSync(join(dir, 'test'));
          writeFileSync(join(dir, 'test', 'newer.test.ts'), '');
        }
        const result = spawnSync('bash', ['-e', '-c', `set -euo pipefail\n${check}`], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH!, pool: join(dir, 'pool') } });
        return { status: result.status, output: result.stdout + result.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    test('passes when every listed file exists', () => {
      expect(runCheck(true).status).toBe(0);
    });

    test('fails naming the file and telling the author to merge master', () => {
      const result = runCheck(false);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('test/newer.test.ts');
      expect(result.output).toContain('merge master into it');
      expect(result.output).toContain('renamed or removed');
    });
  });

  describe('the guard step, run in a real repository', () => {
    const guard = workflow.jobs['rust-addon-prepare']?.steps.find(step => /git rev-parse HEAD/.test(step.run ?? ''));
    const run = (event: 'pull_request' | 'push', prHead: string, pushSha: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'addon-checkout-'));
      try {
        const git = (...args: string[]) => spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' });
        git('init', '-q');
        git('commit', '-q', '--allow-empty', '-m', 'one');
        const head = git('rev-parse', 'HEAD').stdout.trim();
        const result = spawnSync('bash', ['-e', '-c', guard!.run!], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH!, EVENT_NAME: event, PR_HEAD_SHA: prHead === 'HEAD' ? head : prHead, PUSH_SHA: pushSha === 'HEAD' ? head : pushSha } });
        return { status: result.status, output: result.stdout + result.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';

    test('passes on a pull request when HEAD is the pull request head', () => {
      expect(run('pull_request', 'HEAD', OTHER).status).toBe(0);
    });

    test('passes on a push when HEAD is the pushed commit', () => {
      expect(run('push', '', 'HEAD').status).toBe(0);
    });

    test('fails when HEAD is some other commit, such as the merge of the pull request into master', () => {
      const result = run('pull_request', OTHER, 'HEAD');
      expect(result.status).not.toBe(0);
      expect(result.output).toContain(OTHER);
    });

    test('fails on a pull request with no head commit, even when HEAD is the merge commit', () => {
      expect(run('pull_request', '', 'HEAD').status).not.toBe(0);
    });

    test('fails on a push with no commit', () => {
      expect(run('push', '', '').status).not.toBe(0);
    });
  });
});
