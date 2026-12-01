/**
 * ao-arm.sh's argument checks and ao-predictions.ts's row mapping, keyless. The launcher's paid steps (clones, uv,
 * Docker, the proxy, NVIDIA's harness) need a VM and keys and are not run here; every case below exits before any
 * of them, and runs under a scrubbed environment with no provider key.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { budgetRefusals, finalPredictions, gymRolloutsToPredictions, gymRowsFor, retrySet, selectTasks, TaskJoinRefusal, TaskSelectRefusal } from '../../eval/runner/ontology-sql/ao-predictions.ts';
import type { OsqlTask, Prediction } from '../../eval/runner/ontology-sql/types.ts';

const REPO = resolve(import.meta.dir, '../..');
const SCRIPT = join(REPO, 'eval/runner/ontology-sql/ao-arm.sh');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function launch(args: string[], extraEnv: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'osql-ao-arm-'));
  dirs.push(home);
  const work = join(home, 'work');
  const output = join(home, 'out');
  writeFileSync(join(home, 'tasks.jsonl'), '');
  const r = Bun.spawnSync(['bash', SCRIPT, '--work', work, '--output', output, ...args], { env: { PATH: process.env.PATH ?? '', HOME: home, ...extraEnv }, cwd: home });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString(), work, output };
}
const FULL = ['--arm', 'AO', '--dataset', 'wwi', '--model', 'claude-opus-5-5', '--tasks', 'tasks.jsonl', '--budget-ledger', 'ledger.sqlite', '--paid-window', 'pw-test', '--window-cap-usd', '10'];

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
    [['--evidence-condition', 'no-evidence'], 'AO_ARM_UNWIRED'],
    [['--evidence-condition', 'none'], 'AO_ARM_BAD_ARGS'],
    [['--bogus'], 'AO_ARM_BAD_ARGS'],
  ])('%p is refused with %s', (extra, code) => {
    const r = launch([...FULL, '--paid', '--budget-run-id', 'run-1', '--check-args', ...extra]);
    expect(r.code).toBe(2);
    expect(r.stderr).toStartWith('REFUSED ' + code + ': ');
    expect(r.stderr).toContain('Fix: ');
    expect(existsSync(r.work)).toBe(false);
  });

  test('a paid run without the granted window is refused before anything starts', () => {
    const noWindow = FULL.slice(0, FULL.indexOf('--paid-window'));
    const r = launch([...noWindow, '--paid', '--budget-run-id', 'run-1', '--check-args']);
    expect(r.code).toBe(2);
    expect(r.stderr).toStartWith('REFUSED AO_ARM_NO_WINDOW: ');
    expect(r.stdout).toBe('');
  });

  test('a budget run the window check cannot confirm is refused after the key check, with nothing created', () => {
    const r = launch([...FULL, '--paid', '--budget-run-id', 'run-1'], { ANTHROPIC_API_KEY: 'not-a-key', VOYAGE_API_KEY: 'not-a-key' });
    expect(r.code).toBe(2);
    expect(r.stderr).toStartWith('REFUSED AO_ARM_NO_WINDOW: ');
    expect(existsSync(r.work)).toBe(false);
    expect(existsSync(r.output)).toBe(false);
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
    expect(plan).toMatchObject({ evidence_condition: 'with-evidence', paid_window: 'pw-test' });
    const c1 = JSON.parse(launch(['--arm', 'C1', '--dataset', 'bird-minidev', '--model', 'gpt-6.2-sol', '--tasks', 't', '--budget-ledger', 'l', '--paid', '--budget-run-id', 'r', '--paid-window', 'w', '--window-cap-usd', '1', '--evidence-condition', 'no-evidence', '--check-args']).stdout);
    expect(c1).toMatchObject({ server: 'schema_only_sql', aoe_dataset: 'bird', ontology: 'n/a', keys_needed: 'OPENAI_API_KEY', evidence_condition: 'no-evidence' });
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

describe('choosing what NVIDIA\'s harness runs (exception-14 notes on ao-arm.sh:276, :286 and :287)', () => {
  const task = (id: string, question: string, db = 'wideworldimporters'): OsqlTask => ({ id, dataset: 'wwi', db_id: db, question, evidence: null, gold_sql: 'SELECT 1', dialect: 'postgres' });
  const tasks = [task('wwi-1', 'Q one?'), task('wwi-18', 'Q eighteen?'), task('wwi-25', 'Q twenty-five?'), task('wwi-3', 'Q three?')];
  const gym = [3, 1, 25, 18, 7].map(n => ({ task_id: 'wideworldimporters-' + n, db_id: 'wideworldimporters', question: { 1: 'Q one?', 3: 'Q three?', 18: 'Q eighteen?', 25: 'Q twenty-five?', 7: 'Q seven?' }[n] }));

  test('--task-ids and --limit pick exactly our tasks, in file order, refusing an unknown or repeated id', () => {
    expect(selectTasks(tasks, ['wwi-25', 'wwi-18'], null).map(t => t.id)).toEqual(['wwi-18', 'wwi-25']);
    expect(selectTasks(tasks, null, 2).map(t => t.id)).toEqual(['wwi-1', 'wwi-18']);
    expect(() => selectTasks(tasks, ['wwi-99'], null)).toThrow(TaskSelectRefusal);
    expect(() => selectTasks(tasks, ['wwi-1', 'wwi-1'], null)).toThrow(TaskSelectRefusal);
  });

  test('NVIDIA\'s task file keeps only the selected questions, and a question it lacks or holds twice refuses', () => {
    expect(gymRowsFor(gym, selectTasks(tasks, ['wwi-18', 'wwi-25'], null)).map(r => r.task_id)).toEqual(['wideworldimporters-18', 'wideworldimporters-25']);
    expect(() => gymRowsFor(gym, [task('wwi-9', 'Not in NVIDIA\'s file?')])).toThrow(TaskJoinRefusal);
    expect(() => gymRowsFor([...gym, gym[0]!], [tasks[3]!])).toThrow(TaskJoinRefusal);
  });

  test('FDABench\'s repeated question on one database joins by question id in both directions', () => {
    const q = 'What is the percentage of the teams who had post season (playoff) were ranked number 1?';
    const fda = (id: string): OsqlTask => ({ id, dataset: 'fdabench-lite', db_id: 'professional_basketball', question: q, evidence: null, gold_sql: 'SELECT 1', dialect: 'sqlite' });
    const rows = ['FDA0805', 'FDA1418'].map(id => ({ task_id: 'fdabench-' + id, id, db_id: 'professional_basketball', question: q }));
    expect(gymRowsFor(rows, [fda('fdabench-lite-FDA1418')]).map(r => r.task_id)).toEqual(['fdabench-FDA1418']);
    const both = [fda('fdabench-lite-FDA0805'), fda('fdabench-lite-FDA1418')];
    const out = gymRolloutsToPredictions([{ ...rows[1], extracted_sql: 'SELECT 2' }], null, both, { arm: 'C1', model: 'claude-opus-5-5', evidenceCondition: 'with-evidence' });
    expect(out.map(p => [p.task_id, p.sql])).toEqual([['fdabench-lite-FDA1418', 'SELECT 2']]);
    expect(() => gymRowsFor([...rows, rows[1]], [fda('fdabench-lite-FDA1418')])).toThrow(TaskJoinRefusal);
  });

  test('a selected question with no rollout row and no dispatch record is a transport error, and is retried once', () => {
    const picked = selectTasks(tasks, ['wwi-1', 'wwi-3'], null);
    const first = gymRolloutsToPredictions([{ ...gym[1], extracted_sql: 'SELECT 2' }], null, picked, { arm: 'C1', model: 'claude-opus-5-5', evidenceCondition: 'no-evidence', variant: 'matched', allDispatched: true });
    expect(first.map(p => [p.task_id, p.outcome, p.variant, p.evidence_condition])).toEqual([['wwi-1', 'answered', 'matched', 'no-evidence'], ['wwi-3', 'transport_error', 'matched', 'no-evidence']]);
    const again = retrySet(gymRowsFor(gym, picked), picked, first);
    expect(again.tasks.map(t => t.id)).toEqual(['wwi-3']);
    expect(again.rows.map(r => r.task_id)).toEqual(['wideworldimporters-3']);
    const second = gymRolloutsToPredictions([{ ...gym[0], extracted_sql: 'SELECT 3' }], null, again.tasks, { arm: 'C1', model: 'claude-opus-5-5', evidenceCondition: 'no-evidence', variant: 'matched', attempt: 2, allDispatched: true });
    expect(finalPredictions([...first, ...second]).map(p => [p.task_id, p.attempt, p.outcome])).toEqual([['wwi-1', 1, 'answered'], ['wwi-3', 2, 'answered']]);
    expect(() => finalPredictions([...first, first[0]!])).toThrow(TaskSelectRefusal);
  });

  test('the as-shipped variant is labelled on every row', () => {
    const out = gymRolloutsToPredictions([{ ...gym[1], extracted_sql: 'SELECT 1' }], null, [tasks[0]!], { arm: 'AO', model: 'claude-opus-5-5', evidenceCondition: 'with-evidence', variant: 'as-shipped' });
    expect(out[0]!.variant).toBe('as-shipped');
  });

  test('budget refusals in the proxy log are counted, and a particle resend refusal (409) is not one', () => {
    const home = mkdtempSync(join(tmpdir(), 'osql-ao-log-'));
    dirs.push(home);
    const log = join(home, 'proxy-requests.jsonl');
    writeFileSync(log, [{ refused: false, status: 200 }, { refused: true, status: 409 }, { refused: true, status: 402 }].map(l => JSON.stringify(l)).join('\n') + '\n');
    expect(budgetRefusals(log)).toBe(1);
    expect(budgetRefusals(join(home, 'none.jsonl'))).toBe(0);
  });
});
