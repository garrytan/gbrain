/**
 * ao-arm.sh's argument checks and ao-predictions.ts's row mapping, keyless. The launcher's paid steps (clones, uv,
 * Docker, the proxy, NVIDIA's harness) need a VM and keys and are not run here; every case below exits before any
 * of them, and runs under a scrubbed environment with no provider key.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gymRolloutsToPredictions, TaskJoinRefusal } from '../../eval/runner/ontology-sql/ao-predictions.ts';
import type { OsqlTask } from '../../eval/runner/ontology-sql/types.ts';

const REPO = resolve(import.meta.dir, '../..');
const SCRIPT = join(REPO, 'eval/runner/ontology-sql/ao-arm.sh');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function launch(args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'osql-ao-arm-'));
  dirs.push(home);
  const work = join(home, 'work');
  const output = join(home, 'out');
  const r = Bun.spawnSync(['bash', SCRIPT, '--work', work, '--output', output, ...args], { env: { PATH: process.env.PATH ?? '', HOME: home }, cwd: home });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString(), work, output };
}
const FULL = ['--arm', 'AO', '--dataset', 'wwi', '--model', 'claude-opus-5-5', '--tasks', 'tasks.jsonl', '--budget-ledger', 'ledger.sqlite'];

describe('ao-arm.sh refuses before any side effect', () => {
  test('without --paid', () => {
    const r = launch([...FULL, '--budget-run-id', 'run-1']);
    expect(r.code).toBe(2);
    expect(r.stderr).toStartWith('REFUSED AO_ARM_NOT_PAID: ');
    expect(r.stderr).toContain('Fix: open a budget run');
    expect(existsSync(r.work)).toBe(false);
    expect(existsSync(r.output)).toBe(false);
  });

  test('without --budget-run-id, even with --paid and --check-args', () => {
    const r = launch([...FULL, '--paid', '--check-args']);
    expect(r.code).toBe(2);
    expect(r.stderr).toStartWith('REFUSED AO_ARM_NOT_PAID: ');
    expect(r.stdout).toBe('');
  });

  test.each([
    [['--arm', 'GB'], 'AO_ARM_BAD_ARGS'],
    [['--dataset', 'beaver-dw'], 'AO_ARM_DATASET_UNWIRED'],
    [['--dataset', 'ci-slice'], 'AO_ARM_BAD_ARGS'],
    [['--model', 'gpt-unlisted-1'], 'AO_ARM_BAD_ARGS'],
    [['--model', 'claude-opus-4-8'], 'AO_ARM_BAD_ARGS'],
    [['--model', 'gpt-6.2-sol', '--mode', 'as-shipped'], 'AO_ARM_BAD_ARGS'],
    [['--concurrency', '0'], 'AO_ARM_BAD_ARGS'],
    [['--bogus'], 'AO_ARM_BAD_ARGS'],
  ])('%p is refused with %s', (extra, code) => {
    const r = launch([...FULL, '--paid', '--budget-run-id', 'run-1', '--check-args', ...extra]);
    expect(r.code).toBe(2);
    expect(r.stderr).toStartWith('REFUSED ' + code + ': ');
    expect(r.stderr).toContain('Fix: ');
    expect(existsSync(r.work)).toBe(false);
  });

  test('a missing key is refused by name after the argument checks, without starting anything', () => {
    const r = launch([...FULL, '--paid', '--budget-run-id', 'run-1']);
    expect(r.code).toBe(2);
    expect(r.stderr).toStartWith('REFUSED AO_ARM_KEY_MISSING: ');
    expect(r.stderr).toMatch(/(ANTHROPIC|VOYAGE)_API_KEY is not set/);
    expect(existsSync(r.work)).toBe(false);
    expect(existsSync(r.output)).toBe(false);
  });

  test('--check-args prints the plan and the keys the proxy will need, and touches nothing', () => {
    const r = launch([...FULL, '--model', 'particle:particle-1', '--paid', '--budget-run-id', 'run-1', '--ontology', 'reuse', '--check-args']);
    expect(r.code).toBe(0);
    const plan = JSON.parse(r.stdout);
    expect(plan).toMatchObject({ arm: 'AO', server: 'auto_ontology_sql', aoe_dataset: 'wideworldimporters', model: 'particle:particle-1', mode: 'matched', ontology: 'reuse', keys_needed: 'PARTICLE_API_KEY VOYAGE_API_KEY' });
    expect(plan.pins).toEqual({ 'auto-ontology-eval': '871bb9244ae8efc57a950721e4496dbb4c3adbb5', 'auto-ontology': 'e83ea37c74408bf1babdc6a2f75a0abd9f85f7a7', gym: '5d6429f5b1362af47954d8cf72f03cbe443ff941' });
    expect(existsSync(r.work)).toBe(false);
    const c1 = JSON.parse(launch(['--arm', 'C1', '--dataset', 'bird-minidev', '--model', 'gpt-6.2-sol', '--tasks', 't', '--budget-ledger', 'l', '--paid', '--budget-run-id', 'r', '--check-args']).stdout);
    expect(c1).toMatchObject({ server: 'schema_only_sql', aoe_dataset: 'bird', ontology: 'n/a', keys_needed: 'OPENAI_API_KEY' });
  });
});

describe('gymRolloutsToPredictions', () => {
  const task = (id: string, question: string): OsqlTask => ({ id, dataset: 'wwi', db_id: 'wideworldimporters', question, evidence: null, gold_sql: 'SELECT 1', dialect: 'postgres' });
  const tasks = [task('wwi-q01', 'How many orders?'), task('wwi-q02', 'Top customer?'), task('wwi-q03', 'Sales by year?'), task('wwi-q04', 'Late deliveries?'), task('wwi-q05', 'Stock items?')];
  const row = (n: number, question: string, extra: Record<string, unknown>) => ({ task_id: 'wideworldimporters-' + n, db_id: 'wideworldimporters', question, ...extra });

  test('maps answers, misses, harness errors and failed or missing rollouts, joined on db_id and question', () => {
    const rows = [
      row(1, 'How many orders?', { extracted_sql: 'SELECT count(*) FROM orders', failure_reason: 'none', agent_input_tokens: 900, agent_output_tokens: 80 }),
      row(2, 'Top customer?', { extracted_sql: null, failure_reason: 'no_model_output' }),
      row(3, ' Sales by year? ', { extracted_sql: null, failure_reason: 'unknown_error', agent_error: 'graph crashed' }),
      row(4, 'Late deliveries?', { _ng_failure_class: 'agent_request_failed' }),
    ];
    const dispatched = [1, 2, 3, 4].map(n => ({ task_id: 'wideworldimporters-' + n })).concat([{ task_id: 'wideworldimporters-5', db_id: 'wideworldimporters', question: 'Stock items?' } as any]);
    const out = gymRolloutsToPredictions(rows, dispatched, tasks, { arm: 'AO', model: 'claude-opus-5-5', evidenceCondition: 'with-evidence' });
    expect(out.map(p => [p.task_id, p.outcome, p.sql])).toEqual([
      ['wwi-q01', 'answered', 'SELECT count(*) FROM orders'],
      ['wwi-q02', 'no_output', null],
      ['wwi-q03', 'harness_error', null],
      ['wwi-q04', 'transport_error', null],
      ['wwi-q05', 'transport_error', null],
    ]);
    expect(out[0]).toMatchObject({ arm: 'AO', model: 'claude-opus-5-5', attempt: 1, usage: { input_tokens: 900, output_tokens: 80, usd: null } });
  });

  test('the control arm reads its tokens from the Responses usage', () => {
    const out = gymRolloutsToPredictions([row(1, 'How many orders?', { extracted_sql: 'SELECT 1', response: { usage: { input_tokens: 50, output_tokens: 7 } } })], null, tasks, { arm: 'C1', model: 'gpt-6.2-sol', evidenceCondition: 'with-evidence' });
    expect(out[0].usage).toEqual({ input_tokens: 50, output_tokens: 7, usd: null });
  });

  test('a row that matches no task refuses the whole conversion', () => {
    expect(() => gymRolloutsToPredictions([row(9, 'A question we never loaded', { extracted_sql: 'SELECT 1' })], null, tasks, { arm: 'AO', model: 'claude-opus-5-5', evidenceCondition: 'with-evidence' })).toThrow(TaskJoinRefusal);
  });
});
