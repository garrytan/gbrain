import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';

// The required addon check must test the commit under review. On a pull request, actions/checkout without a ref gets
// the synthetic merge of the pull request into master, so a green run says nothing about the pull request's own head.
type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Workflow = { jobs: Record<string, { steps: Step[] }> };
const text = readFileSync(join(import.meta.dir, '../../.github/workflows/rust-addon-required.yml'), 'utf8');
const steps = (load(text) as Workflow).jobs['rust-addon-required']!.steps;
const checkouts = steps.filter(step => step.uses?.startsWith('actions/checkout@'));
const EXPRESSION = '${{ github.event.pull_request.head.sha || github.sha }}';
// A missing property is empty in a workflow expression, so read every property with optional chaining.
const evaluate = (expression: string, context: object): unknown =>
  runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '').replace(/\./g, '?.'), JSON.parse(JSON.stringify(context)));

describe('rust-addon-required tests the commit under review', () => {
  test('both checkout attempts name the commit, never the default ref', () => {
    expect(checkouts).toHaveLength(2);
    for (const step of checkouts) expect(step.with?.ref).toBe(EXPRESSION);
  });

  test('the commit is the pull request head on a pull request and the pushed commit on a push', () => {
    const ref = String(checkouts[0]!.with?.ref);
    expect(evaluate(ref, { github: { event_name: 'pull_request', sha: 'merge-sha', event: { pull_request: { head: { sha: 'head-sha' } } } } })).toBe('head-sha');
    expect(evaluate(ref, { github: { event_name: 'push', sha: 'push-sha', event: {} } })).toBe('push-sha');
  });

  const guardIndex = steps.findIndex(step => /git rev-parse HEAD/.test(step.run ?? ''));
  const guard = steps[guardIndex];

  test('a step right after the checkouts fails the job when HEAD is not the expected commit', () => {
    expect(guard).toBeDefined();
    expect(guardIndex).toBeGreaterThan(steps.indexOf(checkouts[1]!));
    expect(steps.slice(steps.indexOf(checkouts[1]!) + 1, guardIndex).filter(step => step.uses?.startsWith('./') || /bun /.test(step.run ?? ''))).toEqual([]);
    expect(guard!.if).toBeUndefined();
    expect(guard!.env).toEqual({
      EVENT_NAME: '${{ github.event_name }}',
      PR_HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
      PUSH_SHA: '${{ github.sha }}',
    });
  });

  describe('the lane-file check, run on a checkout that lacks a listed test file', () => {
    const body = steps.find(step => /^\s*missing=\(\)/m.test(step.run ?? ''))?.run ?? '';
    const check = /^( *)missing=\(\)\n[\s\S]*?\n\1fi\n/m.exec(body)?.[0] ?? '';

    test('sits after the lane list and before the pool starts', () => {
      expect(check).not.toBe('');
      expect(body.indexOf(check)).toBeGreaterThan(body.indexOf('done < <(ls -S test/engine-parity/*.test.ts)'));
      expect(body.indexOf(check)).toBeLessThan(body.indexOf('xargs -P'));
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
