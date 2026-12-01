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
import { billedAnyTurn, canRelabelPaused, execute, parseArgs, particleMayHaveBilled, RunRefusal, runOntologySql, shouldRetry, type Context } from '../../eval/runner/ontology-sql/run.ts';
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

describe('paused gbrain runs fail closed on unproven particle-1 failures (GST-4625)', () => {
  const particleSubmit = {
    id: 'c1', model: 'particle-ai/particle-1',
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'submit', arguments: '{"sql":"SELECT 1"}' } }] } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
  const particleQuery = {
    id: 'c0', model: 'particle-ai/particle-1',
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc0', type: 'function', function: { name: 'query', arguments: '{"query":"table"}' } }] } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
  const startStub = (respond: (reqCount: number) => { status: number; body: unknown }) => {
    let count = 0;
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        await req.text();
        const r = respond(++count);
        return typeof r.body === 'string' ? new Response(r.body, { status: r.status }) : Response.json(r.body, { status: r.status });
      },
    });
    return {
      env: { PARTICLE_API_KEY: 'test-not-a-key', PARTICLE_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
      count: () => count,
      stop: () => server.stop(true),
    };
  };

  test('canRelabelPaused and particleMayHaveBilled enforce the #287 matrix', () => {
    const p = (o: Partial<Prediction>) => ({ outcome: 'transport_error', proven_pre_send: false, usage: { input_tokens: 0, output_tokens: 0, usd: null }, model_turns: 0, ...o }) as Prediction;
    expect(canRelabelPaused('claude-opus-5-5', p({}))).toBe(true);
    expect(canRelabelPaused('gpt-6.2-sol', p({ outcome: 'harness_error', proven_pre_send: false }))).toBe(true);
    expect(canRelabelPaused('claude-opus-5-5', p({ outcome: 'budget_refused' }))).toBe(false);

    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'transport_error', proven_pre_send: false }))).toBe(false);
    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'transport_error', proven_pre_send: undefined }))).toBe(false);
    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'harness_error', proven_pre_send: false }))).toBe(false);

    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'transport_error', proven_pre_send: true, model_turns: 0 }))).toBe(true);
    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'harness_error', proven_pre_send: true, model_turns: 0 }))).toBe(true);
    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'transport_error', proven_pre_send: false, model_turns: 1 }))).toBe(true);
    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'transport_error', proven_pre_send: true, model_turns: 1 }))).toBe(true);
    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'answered', proven_pre_send: undefined, model_turns: 1 }))).toBe(true);
    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'no_output', proven_pre_send: undefined, model_turns: 0 }))).toBe(true);
    expect(canRelabelPaused('particle:particle-1', p({ outcome: 'model_refusal', proven_pre_send: undefined, model_turns: 0 }))).toBe(true);

    expect(particleMayHaveBilled(p({ outcome: 'budget_refused', proven_pre_send: true, model_turns: 0 }))).toBe(false);
    expect(particleMayHaveBilled(p({ outcome: 'budget_refused', proven_pre_send: undefined, model_turns: 0 }))).toBe(true);
    expect(particleMayHaveBilled(p({ outcome: 'budget_refused', proven_pre_send: false, model_turns: 0 }))).toBe(true);
    expect(particleMayHaveBilled(p({ outcome: 'budget_refused', proven_pre_send: true, model_turns: 1 }))).toBe(true);
    expect(particleMayHaveBilled(p({ outcome: 'transport_error', proven_pre_send: true, model_turns: 0 }))).toBe(false);
    expect(particleMayHaveBilled(p({ outcome: 'transport_error', proven_pre_send: false, model_turns: 0 }))).toBe(true);
    expect(particleMayHaveBilled(p({ outcome: 'transport_error', proven_pre_send: undefined, model_turns: 0 }))).toBe(true);
    expect(particleMayHaveBilled(p({ outcome: 'no_output', proven_pre_send: undefined, model_turns: 0 }))).toBe(true);
  });

  test('an unproven particle-1 transport_error while paused is not relabelled budget_refused and never resends on resume', async () => {
    const output = join(work, 'particle-unproven-pause');
    const opts = parseArgs(['--dataset', 'ci-slice', '--arm', 'GB', '--model', 'particle:particle-1', '--output', output, '--limit', '2', '--concurrency', '1', '--scorer', STUB_SCORER]);
    let isPaused = false;
    const stub = startStub(n => {
      if (n === 1) {
        isPaused = true;
        return { status: 504, body: '{"error":{"type":"mpw_proxy_upstream_lost"}}' };
      }
      return { status: 200, body: particleSubmit };
    });
    try {
      const first = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(first.paused).toBe(true);
      expect(stub.count()).toBe(1);
      const attempts1 = jsonl(join(output, 'attempts.jsonl')) as Prediction[];
      const preds1 = jsonl(join(output, 'predictions.jsonl')) as Prediction[];
      expect(attempts1).toHaveLength(1);
      expect(attempts1[0]).toMatchObject({ outcome: 'transport_error', proven_pre_send: false });
      expect(preds1).toHaveLength(1);
      expect(preds1[0]).toMatchObject({ outcome: 'transport_error', proven_pre_send: false });
      const trace1 = JSON.parse(readFileSync(join(output, attempts1[0]!.trace_path!), 'utf8'));
      expect(trace1.outcome).toBe('transport_error');

      isPaused = false;
      const resumed = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(resumed.paused).toBe(false);
      expect(stub.count()).toBe(2);
      const preds2 = jsonl(join(output, 'predictions.jsonl')) as Prediction[];
      expect(preds2).toHaveLength(2);
      expect(preds2[0]).toMatchObject({ task_id: preds1[0]!.task_id, outcome: 'transport_error', attempt: 1 });
      expect(preds2[1]).toMatchObject({ outcome: 'answered', attempt: 1 });
      expect(preds2[1]!.task_id).not.toBe(preds1[0]!.task_id);
    } finally {
      stub.stop();
    }
  }, 120_000);

  test('a proven pre-send particle-1 transport_error while paused still relabels to budget_refused and resumes cleanly', async () => {
    const output = join(work, 'particle-presend-pause');
    const opts = parseArgs(['--dataset', 'ci-slice', '--arm', 'GB', '--model', 'particle:particle-1', '--output', output, '--limit', '1', '--concurrency', '1', '--scorer', STUB_SCORER]);
    let isPaused = false;
    const stub = startStub(n => {
      if (n === 1) {
        isPaused = true;
        return { status: 502, body: '{"error":{"type":"mpw_proxy_upstream_unreachable"}}' };
      }
      return { status: 200, body: particleSubmit };
    });
    try {
      const first = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(first.paused).toBe(true);
      expect(jsonl(join(output, 'attempts.jsonl'))).toMatchObject([{ outcome: 'budget_refused', proven_pre_send: true }]);
      expect(jsonl(join(output, 'predictions.jsonl'))).toHaveLength(0);

      isPaused = false;
      const resumed = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(resumed.paused).toBe(false);
      expect(stub.count()).toBe(2);
      expect(jsonl(join(output, 'predictions.jsonl'))).toMatchObject([{ outcome: 'answered', attempt: 2 }]);
    } finally {
      stub.stop();
    }
  }, 120_000);

  test('a billed particle-1 gbrain unit that finishes while paused relabels to budget_refused and is not resent on resume', async () => {
    const output = join(work, 'particle-billed-pause');
    const opts = parseArgs(['--dataset', 'ci-slice', '--arm', 'GB', '--model', 'particle:particle-1', '--output', output, '--limit', '1', '--concurrency', '1', '--scorer', STUB_SCORER]);
    let isPaused = false;
    const stub = startStub(n => {
      if (n === 1) {
        isPaused = true;
        return { status: 200, body: particleQuery };
      }
      return { status: 200, body: particleSubmit };
    });
    try {
      const first = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(first.paused).toBe(true);
      expect(stub.count()).toBe(2);
      expect(jsonl(join(output, 'predictions.jsonl'))).toMatchObject([{ outcome: 'budget_refused', sql: null, model_turns: 2 }]);

      isPaused = false;
      const resumed = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(resumed.paused).toBe(false);
      expect(stub.count()).toBe(2);
    } finally {
      stub.stop();
    }
  }, 120_000);

  test('resuming over an unproven budget_refused entry in attempts.jsonl fails closed without resending', async () => {
    const output = join(work, 'particle-prior-unproven');
    const opts = parseArgs(['--dataset', 'ci-slice', '--arm', 'GB', '--model', 'particle:particle-1', '--output', output, '--limit', '1', '--concurrency', '1', '--scorer', STUB_SCORER]);
    let isPaused = false;
    const stub = startStub(n => {
      if (n === 1) {
        isPaused = true;
        return { status: 502, body: '{"error":{"type":"mpw_proxy_upstream_unreachable"}}' };
      }
      return { status: 200, body: particleSubmit };
    });
    try {
      await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      const attemptsPath = join(output, 'attempts.jsonl');
      const [attempt] = jsonl(attemptsPath) as Prediction[];
      writeFileSync(attemptsPath, JSON.stringify({ ...attempt, outcome: 'budget_refused', proven_pre_send: false }) + '\n');

      isPaused = false;
      const resumed = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(resumed.paused).toBe(false);
      expect(stub.count()).toBe(1);
      expect(jsonl(join(output, 'predictions.jsonl'))).toMatchObject([{ outcome: 'budget_refused', proven_pre_send: false }]);
    } finally {
      stub.stop();
    }
  }, 120_000);

  test('a post-response proxy 402 charge on particle-1 is persisted and never resent, while a pre-send 402 resumes cleanly', async () => {
    const chargedOut = join(work, 'particle-post-402');
    const chargedOpts = parseArgs(['--dataset', 'ci-slice', '--arm', 'GB', '--model', 'particle:particle-1', '--output', chargedOut, '--limit', '1', '--concurrency', '1', '--scorer', STUB_SCORER]);
    const chargedStub = startStub(n => n === 1
      ? { status: 402, body: { type: 'error', error: { type: 'mpw_budget_refused', message: 'metering proxy charged particle:particle-1 for cell test (process agent) at its reservation and stops this cell\'s paid requests: unpriced tier' } } }
      : { status: 200, body: particleSubmit });
    try {
      const first = await execute(chargedOpts, { clientEnv: chargedStub.env, hermetic: true, cost: null, paused: () => false, gbrainSearch: { kind: 'keyword-only' } });
      expect(first.paused).toBe(true);
      expect(jsonl(join(chargedOut, 'predictions.jsonl'))).toMatchObject([{ outcome: 'budget_refused', proven_pre_send: false, model_turns: 0 }]);

      const resumed = await execute(chargedOpts, { clientEnv: chargedStub.env, hermetic: true, cost: null, paused: () => false, gbrainSearch: { kind: 'keyword-only' } });
      expect(resumed.paused).toBe(false);
      expect(chargedStub.count()).toBe(1);
    } finally {
      chargedStub.stop();
    }

    const refusedOut = join(work, 'particle-presend-402');
    const refusedOpts = parseArgs(['--dataset', 'ci-slice', '--arm', 'GB', '--model', 'particle:particle-1', '--output', refusedOut, '--limit', '1', '--concurrency', '1', '--scorer', STUB_SCORER]);
    const refusedStub = startStub(n => n === 1
      ? { status: 402, body: { type: 'error', error: { type: 'mpw_budget_refused', message: 'metering proxy refused particle:particle-1 for cell test (process agent): over budget. Nothing was sent upstream.' } } }
      : { status: 200, body: particleSubmit });
    try {
      const first = await execute(refusedOpts, { clientEnv: refusedStub.env, hermetic: true, cost: null, paused: () => false, gbrainSearch: { kind: 'keyword-only' } });
      expect(first.paused).toBe(true);
      expect(jsonl(join(refusedOut, 'attempts.jsonl'))).toMatchObject([{ outcome: 'budget_refused', proven_pre_send: true, model_turns: 0 }]);
      expect(jsonl(join(refusedOut, 'predictions.jsonl'))).toHaveLength(0);

      const resumed = await execute(refusedOpts, { clientEnv: refusedStub.env, hermetic: true, cost: null, paused: () => false, gbrainSearch: { kind: 'keyword-only' } });
      expect(resumed.paused).toBe(false);
      expect(refusedStub.count()).toBe(2);
      expect(jsonl(join(refusedOut, 'predictions.jsonl'))).toMatchObject([{ outcome: 'answered', attempt: 2 }]);
    } finally {
      refusedStub.stop();
    }
  }, 120_000);

  test('a paused particle-1 first-turn HTTP 400 context error is persisted as unscored budget_refused with prior reason and never resent', async () => {
    const output = join(work, 'particle-turn0-400-pause');
    const opts = parseArgs(['--dataset', 'ci-slice', '--arm', 'GB', '--model', 'particle:particle-1', '--output', output, '--limit', '1', '--concurrency', '1', '--scorer', STUB_SCORER]);
    let isPaused = false;
    const stub = startStub(n => {
      if (n === 1) {
        isPaused = true;
        return { status: 400, body: '{"error":{"message":"prompt is too long for context window"}}' };
      }
      return { status: 200, body: particleSubmit };
    });
    try {
      const first = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(first.paused).toBe(true);
      const preds = jsonl(join(output, 'predictions.jsonl')) as Prediction[];
      expect(preds).toHaveLength(1);
      expect(preds[0]).toMatchObject({ outcome: 'budget_refused', sql: null, model_turns: 0 });
      expect(preds[0]!.error).toContain('prompt is too long');

      isPaused = false;
      const resumed = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(resumed.paused).toBe(false);
      expect(stub.count()).toBe(1);
    } finally {
      stub.stop();
    }
  }, 120_000);

  test('resuming over a legacy budget_refused entry lacking proven_pre_send fails closed without resending', async () => {
    const output = join(work, 'particle-legacy-unproven');
    const opts = parseArgs(['--dataset', 'ci-slice', '--arm', 'GB', '--model', 'particle:particle-1', '--output', output, '--limit', '1', '--concurrency', '1', '--scorer', STUB_SCORER]);
    let isPaused = false;
    const stub = startStub(n => {
      if (n === 1) {
        isPaused = true;
        return { status: 502, body: '{"error":{"type":"mpw_proxy_upstream_unreachable"}}' };
      }
      return { status: 200, body: particleSubmit };
    });
    try {
      await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      const attemptsPath = join(output, 'attempts.jsonl');
      const [attempt] = jsonl(attemptsPath) as Prediction[];
      const { proven_pre_send: _, ...legacy } = attempt;
      writeFileSync(attemptsPath, JSON.stringify({ ...legacy, outcome: 'budget_refused' }) + '\n');

      isPaused = false;
      const resumed = await execute(opts, { clientEnv: stub.env, hermetic: true, cost: null, paused: () => isPaused, gbrainSearch: { kind: 'keyword-only' } });
      expect(resumed.paused).toBe(false);
      expect(stub.count()).toBe(1);
      expect(jsonl(join(output, 'predictions.jsonl'))).toMatchObject([{ outcome: 'budget_refused' }]);
    } finally {
      stub.stop();
    }
  }, 120_000);
});
