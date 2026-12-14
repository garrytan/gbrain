import { describe, expect, test } from 'bun:test';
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

  test('workflow splits into shared prepare, K=4 shard matrix on standard-4, and required rust-addon-required aggregator', () => {
    for (const jobId of expectedJobs) expect(workflow.jobs[jobId], jobId).toBeDefined();
    expect(workflow.jobs['rust-addon-prepare']!['runs-on']).toBe('ubicloud-standard-4-ubuntu-2404');
    expect(workflow.jobs['rust-addon-prepare']!.services).toBeUndefined();
    expect(workflow.jobs['rust-addon-shard']!['runs-on']).toBe('ubicloud-standard-4-ubuntu-2404');
    expect(workflow.jobs['rust-addon-shard']!.needs).toBe('rust-addon-prepare');
    expect(workflow.jobs['rust-addon-shard']!.strategy?.matrix?.shard).toEqual([1, 2, 3, 4]);
    expect(workflow.jobs['rust-addon-shard']!.strategy?.['fail-fast']).toBe(false);
    expect(workflow.jobs['rust-addon-required']!.name).toBe('rust-addon-required');
    expect(workflow.jobs['rust-addon-required']!['runs-on']).toBe('ubicloud-standard-4-ubuntu-2404');
    expect(workflow.jobs['rust-addon-required']!.needs).toEqual(['rust-addon-prepare', 'rust-addon-shard']);
    expect(workflow.jobs['rust-addon-required']!.if).toBe('always()');
  });

  test('shared prepare builds/restores the addon once and passes it via run-scoped artifact with sha256 verification', () => {
    const prepareSteps = workflow.jobs['rust-addon-prepare']!.steps;
    const shardSteps = workflow.jobs['rust-addon-shard']!.steps;
    expect(prepareSteps.some(s => s.uses === './.github/actions/cached-rust-addon')).toBe(true);
    expect(shardSteps.some(s => s.uses === './.github/actions/cached-rust-addon')).toBe(false);
    expect(workflow.jobs['rust-addon-prepare']!.outputs?.['addon-sha256']).toBeDefined();
    const upload = prepareSteps.find(s => s.uses?.startsWith('actions/upload-artifact@') && String(s.with?.name ?? '').includes('rust-addon-binary'));
    expect(upload).toBeDefined();
    expect(String(upload!.with?.name)).toContain('github.run_id');
    expect(String(upload!.with?.name)).toContain('github.run_attempt');
    const shardVerify = shardSteps.find(s => /sha256sum/.test(s.run ?? '') && /addon-sha256/.test(JSON.stringify(s.env ?? {})));
    expect(shardVerify).toBeDefined();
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

  describe('the lane-file check, run on a checkout that lacks a listed test file', () => {
    const shardSteps = workflow.jobs['rust-addon-shard']?.steps ?? [];
    const body = shardSteps.find(step => /^\s*missing=\(\)/m.test(step.run ?? ''))?.run ?? '';
    const check = /^( *)missing=\(\)\n[\s\S]*?\n\1fi\n/m.exec(body)?.[0] ?? '';

    test('sits after the lane list and before shard selection and pool start', () => {
      expect(check).not.toBe('');
      expect(body.indexOf(check)).toBeGreaterThan(body.indexOf('done < <(ls -S test/engine-parity/*.test.ts)'));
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
