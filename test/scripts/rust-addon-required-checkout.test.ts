import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
    expect(guard!.env?.EXPECTED_SHA).toBe(EXPRESSION);
  });

  describe('the guard step, run in a real repository', () => {
    const run = (expected: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'addon-checkout-'));
      try {
        const git = (...args: string[]) => spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' });
        git('init', '-q');
        git('commit', '-q', '--allow-empty', '-m', 'one');
        const head = git('rev-parse', 'HEAD').stdout.trim();
        const result = spawnSync('bash', ['-e', '-c', guard!.run!], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH!, EXPECTED_SHA: expected === 'HEAD' ? head : expected } });
        return { status: result.status, output: result.stdout + result.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    test('passes when HEAD is the expected commit', () => {
      expect(run('HEAD').status).toBe(0);
    });

    test('fails when HEAD is some other commit, such as the merge of the pull request into master', () => {
      const result = run('0123456789abcdef0123456789abcdef01234567');
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('0123456789abcdef0123456789abcdef01234567');
    });

    test('fails when no expected commit is given', () => {
      expect(run('').status).not.toBe(0);
    });
  });
});
