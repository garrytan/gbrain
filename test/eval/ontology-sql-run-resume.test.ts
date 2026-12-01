/**
 * Results-branch fixes to the ontology-sql runner (#674 open notes run.ts:109, :319, :327 and :330), keyless:
 * the paid-window requirement, the resume identity, a budget pause that reaches gbrain's own requests, and attempt
 * numbering across a resume. The runs here use the scripted fake model and keyword-only gbrain, so nothing leaves the
 * machine; the paid-window refusal test blanks the provider keys and fails before any proxy starts.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeLedgers, initLedger } from '../../eval/runner/budget-ledger.ts';
import { billedAnyTurn, execute, parseArgs, RunRefusal, runOntologySql, shouldRetry, type Context } from '../../eval/runner/ontology-sql/run.ts';
import type { Prediction } from '../../eval/runner/ontology-sql/types.ts';

const ROOT = resolve(import.meta.dir, '../..');
const STUB_SCORER = join(ROOT, 'test/eval/fixtures/ontology-sql/stub-score.py');
const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PARTICLE_API_KEY', 'VOYAGE_API_KEY', 'GEMINI_API_KEY', 'EXA_API_KEY'];
let work: string;
beforeAll(() => { work = mkdtempSync(join(tmpdir(), 'osql-resume-')); });
afterAll(() => { closeLedgers(); rmSync(work, { recursive: true, force: true }); });

const jsonl = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const refusal = (argv: string[]) => { try { parseArgs(argv); } catch (e) { return e instanceof RunRefusal ? e.code : String(e); } return 'accepted'; };
const ctxWith = (paused: () => boolean): Context => ({ clientEnv: {}, hermetic: true, cost: null, paused, gbrainSearch: { kind: 'keyword-only' } });

describe('a paid run needs the granted paid window (run.ts:109)', () => {
  const base = ['--dataset', 'wwi', '--arm', 'C2', '--model', 'particle:particle-1', '--output', '/tmp/osql-unused', '--paid', '--budget-run-id', 'r1'];
  test('missing or half a window refuses before anything runs', () => {
    expect(refusal(base)).toBe('PAID_WINDOW');
    expect(refusal([...base, '--paid-window', 'pw-1'])).toBe('PAID_WINDOW');
    expect(refusal([...base, '--window-cap-usd', '10'])).toBe('PAID_WINDOW');
    expect(refusal([...base, '--paid-window', 'pw-1', '--window-cap-usd', '10'])).toBe('accepted');
    expect(refusal(['--dataset', 'wwi', '--arm', 'C2', '--model', 'fake:scripted', '--output', '/tmp/x', '--paid-window', 'pw-1', '--window-cap-usd', '10'])).toBe('USAGE');
    expect(refusal(['--ci-slice', '--output', '/tmp/x', '--paid-window', 'pw-1', '--window-cap-usd', '10'])).toBe('USAGE');
  });

  test('a ledger whose caps are above the window refuses before the proxy starts or anything is sent', async () => {
    const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    const fetchSpy = spyOn(globalThis, 'fetch');
    try {
      const ledgerPath = join(work, 'window-ledger.sqlite');
      initLedger({ ledgerPath, programCapUsd: 500, reason: 'paid window test' });
      const run = BudgetRun.open({ runner: 'osql-window-test', budgetUsd: 5, ledgerPath });
      const argv = ['--dataset', 'wwi', '--arm', 'C2', '--model', 'claude-opus-5-5', '--output', join(work, 'window'), '--paid', '--budget-run-id', run.runId, '--budget-ledger', ledgerPath, '--paid-window', 'pw-test', '--window-cap-usd', '10'];
      let code: string | null = null;
      try { await runOntologySql(parseArgs(argv)); } catch (e) { code = e instanceof RunRefusal ? e.code : String(e); }
      expect(code).toBe('PAID_WINDOW');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(existsSync(join(work, 'window', 'proxy'))).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  });
});

describe('--task-ids', () => {
  test('selects exact tasks and refuses alongside --limit or --leaked-only', () => {
    const ids = join(work, 'ids.txt');
    writeFileSync(ids, 'wwi-q18\nwwi-q25\n');
    const base = ['--dataset', 'wwi', '--arm', 'C2', '--model', 'fake:scripted', '--output', '/tmp/x', '--task-ids', ids];
    expect(parseArgs(base).taskIds).toEqual(['wwi-q18', 'wwi-q25']);
    expect(refusal([...base, '--limit', '2'])).toBe('USAGE');
    expect(refusal([...base, '--leaked-only'])).toBe('USAGE');
    writeFileSync(ids, 'wwi-q18\nwwi-q18\n');
    expect(refusal(base)).toBe('USAGE');
  });
});

describe('resume identity (run.ts:319)', () => {
  test('a resume with other settings, or into predictions without a cell.json, refuses', async () => {
    const output = join(work, 'identity');
    const opts = { ...parseArgs(['--ci-slice', '--output', output, '--scorer', STUB_SCORER]) };
    const first = await execute(opts, ctxWith(() => false));
    expect(first.verdict).toBe('pass');
    expect(JSON.parse(readFileSync(join(output, 'cell.json'), 'utf8'))).toMatchObject({ dataset: 'ci-slice', evidence: 'with-evidence', seed: 1, planned_tasks: 6 });
    for (const changed of [{ seed: 2 }, { evidence: 'no-evidence' as const }, { limit: 3 }]) {
      let code: string | null = null;
      try { await execute({ ...opts, ...changed }, ctxWith(() => false)); } catch (e) { code = e instanceof RunRefusal ? e.code : String(e); }
      expect([changed, code]).toEqual([changed, 'RESUME_MISMATCH']);
    }
    const same = await execute(opts, ctxWith(() => false));
    expect(same.gates.filter(g => g.outcome !== 'pass').map(g => [g.gate, g.reason])).toEqual([]);
    rmSync(join(output, 'cell.json'));
    let code: string | null = null;
    try { await execute(opts, ctxWith(() => false)); } catch (e) { code = e instanceof RunRefusal ? e.code : String(e); }
    expect(code).toBe('RESUME_MISMATCH');
  }, 120_000);
});

describe('a budget pause and the resume after it (run.ts:327, :330)', () => {
  test('a pause during gbrain units stops the run unpublished; the resume finishes it with fresh attempt numbers', async () => {
    const output = join(work, 'pause');
    const opts = parseArgs(['--ci-slice', '--output', output, '--scorer', STUB_SCORER]);
    let calls = 0;
    const paused = await execute(opts, ctxWith(() => ++calls > 4));
    expect(paused.paused).toBe(true);
    const receipt = JSON.parse(readFileSync(join(output, 'receipt.json'), 'utf8'));
    expect(receipt).toMatchObject({ run_status: 'not_run', publishable: false });
    expect(receipt.gates.find((g: { gate: string }) => g.gate === 'every-planned-unit-finished').outcome).toBe('fail');
    const refused = jsonl(join(output, 'attempts.jsonl')).filter((p: Prediction) => p.outcome === 'budget_refused');
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.every((p: Prediction) => p.arm !== 'C2' && p.sql === null)).toBe(true);
    const before = jsonl(join(output, 'predictions.jsonl')) as Prediction[];
    expect(before.length).toBeLessThan(18);
    expect(before.some(p => p.outcome === 'budget_refused')).toBe(false);

    const resumed = await execute(opts, ctxWith(() => false));
    expect(resumed.paused).toBe(false);
    expect(resumed.verdict).toBe('pass');
    const after = jsonl(join(output, 'predictions.jsonl')) as Prediction[];
    expect(after).toHaveLength(18);
    for (const r of refused) {
      const final = after.find(p => p.arm === r.arm && p.task_id === r.task_id)!;
      expect(final.attempt).toBe(r.attempt + 1);
      expect(existsSync(join(output, r.trace_path!))).toBe(true);
      expect(existsSync(join(output, final.trace_path!))).toBe(true);
    }
    const final = JSON.parse(readFileSync(join(output, 'receipt.json'), 'utf8'));
    expect(final.gates.find((g: { gate: string }) => g.gate === 'every-planned-unit-finished').outcome).toBe('pass');
    expect(JSON.parse(readFileSync(join(output, 'spend.json'), 'utf8'))).toMatchObject({ kind: 'ontology-sql-spend', hermetic: true, usd: 0 });
  }, 120_000);
});

describe('the particle-1 retry rule keeps its one retry and its proof', () => {
  const p = (o: Partial<Prediction>) => ({ outcome: 'transport_error', attempt: 3, proven_pre_send: true, usage: { input_tokens: 0, output_tokens: 0, usd: null }, model_turns: 0, ...o }) as Prediction;
  test('a resumed unit retries on its first failure only, whatever its attempt number', () => {
    expect(shouldRetry('claude-opus-5-5', p({}), true)).toBe(true);
    expect(shouldRetry('claude-opus-5-5', p({}), false)).toBe(false);
    expect(shouldRetry('claude-opus-5-5', p({}))).toBe(false);
  });
  test('particle-1 retries only when no model turn came back, even with zero reported tokens', () => {
    expect(shouldRetry('particle:particle-1', p({}), true)).toBe(true);
    expect(shouldRetry('particle:particle-1', p({ model_turns: 1 }), true)).toBe(false);
    expect(shouldRetry('particle:particle-1', p({ model_turns: 0, usage: { input_tokens: 0, output_tokens: 9, usd: null } }), true)).toBe(false);
    expect(billedAnyTurn(p({ model_turns: 0 }))).toBe(false);
    expect(billedAnyTurn(p({ model_turns: 2 }))).toBe(true);
  });
});
