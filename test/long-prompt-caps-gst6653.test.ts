import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __setChatTransportForTests, __setGenerateTextTransportForTests, chat, configureGateway, resetGateway, type ChatResult,
} from '../src/core/ai/gateway.ts';
import { extractChatUsageFromError, knownChatUsage, measuredInputTokens, summarizeFailedCall } from '../src/core/budget/chat-usage.ts';
import { chatCallUsd, dailyLedger, estimateChatCallUsd, FENCE_REPAIR_LEDGER, settleChatCallUsd } from '../src/core/budget/daily-ledger.ts';
import { priceFor } from '../src/core/budget/reservation-cost.ts';
import { callJudgment } from '../src/core/content-repair/llm.ts';
import { judgmentParticipant } from '../src/core/content-repair/judgment.ts';
import { attemptStore } from '../src/core/fence-repair/attempts.ts';
import { pageSha, type FenceTarget } from '../src/core/fence-repair/repair-io.ts';
import { analyzeFences, runTier3 } from '../src/core/fence-repair/repair-tiers.ts';
import { recordPeopleLabelConsent, synthesizePeopleCyclePhase } from '../src/core/people/synthesize.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { BudgetLedger, judgeCallCostUsd, runJudge } from '../src/eval/shared/judge-runner.ts';
import { judgeRow } from '../src/eval/longmemeval/judge.ts';
import { judgePreflight, runJudgeBackfill } from '../src/eval/longmemeval/judge-lane.ts';
import { estimateCost as takesCost } from '../src/core/takes-quality-eval/pricing.ts';
import { runEval as runTakes, judgeCallCostUsd as projectedTakes, TAKES_JUDGE_SYSTEM_PROMPT } from '../src/core/takes-quality-eval/runner.ts';
import { renderJudgePrompt, RUBRIC_DIMENSIONS } from '../src/core/takes-quality-eval/rubric.ts';
import { estimateTokens } from '../src/core/search/token-budget.ts';
import {
  estimateCost, estimateCrossModalPromptTokens, estimateSlotCallMicros, priceCrossModalCallMicros, runEval,
} from '../src/core/cross-modal-eval/runner.ts';
import { runEvalCrossModal } from '../src/commands/eval-cross-modal.ts';

const astra = 'openai:gpt-6.3-astra';
const haiku = 'anthropic:claude-haiku-5-5';
const tiers = [
  { model: astra, threshold: 272_000, cap: 3, short: [8, 40, 0.4], long: [16, 60, 0.8] },
  { model: haiku, threshold: 100_000, cap: 0.05, short: [0.1, 0.5, 0.01], long: [0.5, 2.5, 0.05] },
] as const;
const row = { question_id: 'q1', question_type: 'multi-session', question: 'Which?', answer: 'one', hypothesis: 'one' };
const usage = (input_tokens: number, output_tokens = 0) => ({ input_tokens, output_tokens, cache_read_tokens: 0, cache_creation_tokens: 0 });
const reply = (model: string, text = 'yes', counts: ChatResult['usage'] = usage(100)): ChatResult =>
  ({ text, model, providerId: model.split(':')[0]!, stopReason: 'end', blocks: [], usage: counts });
const valid = JSON.stringify({ scores: { QUALITY: { score: 10, feedback: 'ok' } }, improvements: [] });
const takesValid = JSON.stringify({ scores: Object.fromEntries(RUBRIC_DIMENSIONS.map(k => [k, { score: 9 }])), improvements: [] });
const judgeOpts = { model: astra, prompt: 'judge', maxTokens: 16, temperature: 0, parse: () => 'correct' as const, backoffMs: 0 };
let dir: string;
let calls: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'long-prompt-caps-'));
  configureGateway({ env: {} });
  calls = 0;
  __setChatTransportForTests(async opts => { calls++; return reply(opts.model!, valid); });
});

afterEach(() => {
  __setChatTransportForTests(null);
  __setGenerateTextTransportForTests(null);
  resetGateway();
  rmSync(dir, { recursive: true, force: true });
});

function takes(claim: string, model: string, budgetUsd: number) {
  const engine = {
    getConfig: async () => null,
    executeRaw: async () => [{ claim, kind: 'fact', holder: 'world', weight: 1 }],
  } as unknown as BrainEngine;
  return runTakes(engine, { models: [model], budgetUsd, cycles: 1 });
}

function flags(model: string) {
  return ['--dimensions', 'QUALITY', '--cycles', '1', '--max-tokens', '1000',
    '--slot-a-model', model, '--slot-b-model', model, '--slot-c-model', model];
}

function batch(model: string, cap: number, hypotheses: string[], implicit = false) {
  const path = join(dir, 'input.jsonl');
  writeFileSync(path, hypotheses.map((hypothesis, i) => JSON.stringify({ ...row, question_id: `q${i}`, hypothesis })).join('\n'));
  return runEvalCrossModal([
    '--batch', path, '--output', join(dir, 'summary.json'), '--max-usd', String(cap), '--concurrent', '1',
    ...(implicit ? [] : ['--limit', String(hypotheses.length)]), ...flags(model),
  ], { useConfiguredGateway: true });
}

for (const { model, threshold, cap, short, long } of tiers) {
  test(`${model}: prices the whole request at the tier selected by total input`, () => {
    for (const [tokens, [input, output, read]] of [[threshold, short], [threshold + 1, long]] as const) {
      const total = (tokens * input + output) / 1e6;
      const cached = (input + (tokens - 1) * read + output) / 1e6;
      const counts = { ...usage(tokens, 1), cache_read_tokens: tokens - 1 };
      expect(chatCallUsd(model, { inputTokens: tokens, outputTokens: 1 }).usd).toBeCloseTo(total, 12);
      expect(judgeCallCostUsd(model, usage(tokens, 1))).toBeCloseTo(total, 12);
      expect(takesCost(model, tokens, 1)).toBeCloseTo(total, 12);
      expect(estimateSlotCallMicros({ id: 'A', model }, 1, tokens)).toBe(Math.ceil(tokens * input + output));
      expect(settleChatCallUsd(model, counts, 9).usd).toBeCloseTo(cached, 12);
      expect(judgeCallCostUsd(model, counts)).toBeCloseTo(cached, 12);
      expect(takesCost(model, tokens, 1, undefined, { cacheReadTokens: tokens - 1 })).toBeCloseTo(cached, 12);
      expect(priceCrossModalCallMicros(model, counts)).toBe(Math.ceil(cached * 1e6));
    }
  });

  test(`${model}: long rendered prompts refuse before judge, takes and batch dispatch`, async () => {
    const hypothesis = 'x'.repeat(threshold * 4);
    const input = { ...row, hypothesis };
    const preflight = judgePreflight({
      judgeModel: model, maxUsd: cap, yes: false, available: true, live: [], readerMaxTokens: 0, backfill: [input],
    });
    expect(preflight).toMatchObject({ ok: false, exitCode: 2 });
    expect(await judgeRow(input, { client: chat, model, ledger: new BudgetLedger(cap, null), configHashFor: () => 'test' }))
      .toMatchObject({ judge_skipped: 'budget', judge_attempts: 0, judge_cost_usd: null });
    expect(await takes(hypothesis, model, cap)).toMatchObject({ budgetAborted: true, receipt: { cycles_run: 0, cost_usd: 0 } });
    expect(await batch(model, cap, [hypothesis])).toBe(1);
    if (model === astra) expect(await batch(model, 1, [hypothesis], true)).toBe(1);
    expect(calls).toBe(0);
  });
}

test('split and aggregate cache writes, flat and tiered overrides, and omitted write rates', () => {
  for (const [tokens, input, write] of [[100_000, 0.1, 0.125], [100_001, 0.5, 0.625]] as const) {
    const counts = { ...usage(tokens), cache_creation_tokens: 100, cache_write_5m_tokens: 40, cache_write_1h_tokens: 60 };
    const expected = ((tokens - 100) * input + 40 * write + 60 * input * 2) / 1e6;
    expect(judgeCallCostUsd(haiku, counts)).toBeCloseTo(expected, 12);
    expect(settleChatCallUsd(haiku, counts, 9).usd).toBeCloseTo(expected, 12);
    expect(takesCost(haiku, tokens, 0, undefined, { cacheWriteTokens: 100, cacheWrite5mTokens: 40, cacheWrite1hTokens: 60 }))
      .toBeCloseTo(expected, 12);
    expect(priceCrossModalCallMicros(haiku, counts)).toBe(Math.ceil(expected * 1e6));
  }
  const flat = { [haiku]: { input: 3, output: 7 } };
  const hourly = { ...usage(100_001), cache_creation_tokens: 100_001, cache_write_ttl: '1h' as const };
  expect(judgeCallCostUsd(haiku, hourly, flat)).toBeCloseTo(0.300003, 12);
  expect(settleChatCallUsd(haiku, hourly, 1, flat).usd).toBeCloseTo(0.300003, 12);
  expect(takesCost(haiku, 100_001, 0, flat)).toBeCloseTo(0.300003, 12);
  const tiered = { [astra]: { input: 1, output: 1, long_prompt: { threshold_tokens: 10, input: 4, output: 5 } } };
  for (const [input, micros] of [[10, 11], [11, 49]] as const) {
    expect(estimateSlotCallMicros({ id: 'A', model: astra }, 1, input, tiered)).toBe(micros);
    expect(judgeCallCostUsd(astra, usage(input, 1), tiered)).toBeCloseTo(micros / 1e6, 12);
    expect(chatCallUsd(astra, { inputTokens: input, outputTokens: 1 }, tiered).usd).toBeCloseTo(micros / 1e6, 12);
    expect(takesCost(astra, input, 1, tiered)).toBeCloseTo(micros / 1e6, 12);
  }
});

test('judge retry charges each reported attempt separately, including failed calls', async () => {
  const outcome = await runJudge({ ...judgeOpts, client: async () => {
    if (++calls === 1) throw Object.assign(new Error('timeout'), { usage: usage(150_000) });
    return reply(astra, 'yes', usage(150_000));
  } });
  expect(outcome.usage).toEqual({ input_tokens: 300_000, output_tokens: 0 });
  expect(outcome.cost_usd).toBeCloseTo(2.4, 12);
  const terminal = await runJudge({ ...judgeOpts, client: async () => {
    throw Object.assign(new Error('failed'), { usage: usage(300_000) });
  } });
  expect(terminal.cost_usd).toBeCloseTo(4.8, 12);
});

test('in-flight backfill reservations block a concurrent call and release after settlement', async () => {
  const ledger = new BudgetLedger(1, null);
  const rows = ['a', 'b'].map(question_id => ({ ...row, question_id, hypothesis: 'x'.repeat(400_000) }));
  const result = await runJudgeBackfill(rows, {
    model: astra, ledger, configHashFor: () => 'test',
    client: async () => { calls++; await Promise.resolve(); return reply(astra, 'yes', usage(100_000)); },
  }, { concurrency: 2, questionByQid: new Map() });
  expect(result).toEqual({ judged: 1, skipped: 1, errors: 0 });
  expect(calls).toBe(1);
  expect(ledger.inFlightUsd).toBe(0);
  expect(ledger.actualUsd).toBeCloseTo(0.8, 12);
  expect(ledger.canAfford(null)).toBe(false);
  expect(ledger.canAfford(NaN)).toBe(false);
  expect(ledger.canAfford(-1)).toBe(false);
});

test('an explicit judge override funds preflight and settlement; a thrown retry hook releases its reservation', async () => {
  const model = 'ollama:example';
  const args = { judgeModel: model, maxUsd: 1, yes: false, available: true, live: [], readerMaxTokens: 0, backfill: [row] };
  expect(judgePreflight(args).ok).toBe(false);
  const overrides = { [model]: { input: 1, output: 3 } };
  const preflight = judgePreflight({ ...args, overrides });
  if (!preflight.ok) throw new Error(preflight.message);
  const { ledger } = preflight;
  const ctx = { model, ledger, overrides, configHashFor: () => 'test' };
  const result = await judgeRow(row, { ...ctx, client: async () => reply(model, 'yes', usage(100_000)) });
  expect(result.judge_cost_usd).toBeCloseTo(0.1, 12);
  await expect(judgeRow(row, {
    ...ctx, client: async () => { throw new Error('timeout'); }, sleep: async () => { throw new Error('interrupted'); },
  })).rejects.toThrow('interrupted');
  expect(ledger.inFlightUsd).toBe(0);
  expect(ledger.actualUsd).toBeCloseTo(0.1, 12);
  expect(ledger.unknownHoldUsd).toBeGreaterThan(0);
});

test('SDK unknown usage holds cap headroom without inventing actual spend', async () => {
  __setChatTransportForTests(null);
  configureGateway({ chat_model: haiku, env: { ANTHROPIC_API_KEY: 'synthetic' } });
  __setGenerateTextTransportForTests(async () => ({
    content: [{ type: 'text', text: 'yes' }], finishReason: 'stop', ...(calls++ ? { usage: {} } : {}),
  }) as never);
  const first = await chat({ model: haiku, messages: [{ role: 'user', content: 'test' }] });
  expect(first.usage.unknown_usage).toBe(true);
  expect(settleChatCallUsd(haiku, first.usage, 0.5)).toEqual({ usd: 0.5, estimated: true, source: 'fallback' });
  expect((await runJudge({ ...judgeOpts, model: haiku, client: chat })).cost_usd).toBeNull();
  const ledger = new BudgetLedger(0.012, null);
  const ctx = { client: chat, model: haiku, ledger, configHashFor: () => 'test' };
  const input = { ...row, hypothesis: 'x'.repeat(300_000) };
  expect((await judgeRow(input, ctx)).judge_cost_usd).toBeNull();
  expect(ledger.snapshot()).toMatchObject({ actual_usd: 0, unpriced_calls: 1, calls: 1 });
  expect(ledger.unknownHoldUsd).toBeGreaterThan(0.007);
  expect((await judgeRow(input, ctx)).judge_skipped).toBe('budget');
  expect(calls).toBe(3);
  expect(priceCrossModalCallMicros(haiku, first.usage)).toBeNull();
  expect(takesCost(haiku, 0, 0, undefined, { unknownUsage: true })).toBeNull();
  for (const bad of [NaN, Infinity, -1]) {
    expect(judgeCallCostUsd(haiku, usage(bad))).toBeNull();
    expect(judgeCallCostUsd(haiku, { ...usage(10, 1), cache_read_tokens: bad })).toBeNull();
    expect(settleChatCallUsd(haiku, usage(1, bad), 0.5).source).toBe('fallback');
    expect(settleChatCallUsd(haiku, { ...usage(10, 1), cache_write_5m_tokens: bad }, 0.5).source).toBe('fallback');
    expect(takesCost(haiku, bad, 0)).toBeNull();
    expect(takesCost(haiku, 10, 1, undefined, { cacheReadTokens: bad })).toBeNull();
    expect(priceCrossModalCallMicros(haiku, usage(1, bad))).toBeNull();
    expect(priceCrossModalCallMicros(haiku, { ...usage(10, 1), cache_creation_tokens: bad })).toBeNull();
  }
});

test('judge per-attempt cap stops billed timeout retries and preserves known charges beside unknown attempts', async () => {
  const input = { ...row, hypothesis: 'x'.repeat(300_000) };
  const tight = new BudgetLedger(0.01, null);
  let tightCalls = 0;
  const tightOut = await judgeRow(input, {
    model: haiku, ledger: tight, configHashFor: () => 'test', backoffMs: 0,
    client: async () => { tightCalls++; throw Object.assign(new Error('timeout'), { usage: usage(75_000) }); },
  });
  expect(tightOut.judge_error).toBe('timeout');
  expect(tightCalls).toBe(1);
  expect(tight.actualUsd).toBeCloseTo(0.0075, 10);
  expect(tight.inFlightUsd).toBe(0);

  const ledger = new BudgetLedger(10, null);
  let attempt = 0;
  const ctx = {
    model: astra, ledger, configHashFor: () => 'test', backoffMs: 0,
    client: async () => {
      attempt++;
      if (attempt === 1) throw Object.assign(new Error('timeout'), { usage: usage(300_000) });
      return reply(astra, 'yes', { ...usage(0), unknown_usage: true });
    },
  };
  const first = await judgeRow({ ...row, hypothesis: 'short' }, ctx);
  expect(first.judge_cost_usd).toBeCloseTo(4.8, 10);
  expect(first.judge_unknown_attempts).toBe(1);
  expect(first.judge_unknown_hold_usd).toBeGreaterThan(0);
  expect(first.judge_attempts).toBe(2);
  expect(ledger.actualUsd).toBeCloseTo(4.8, 10);
  expect(ledger.unknownHoldUsd).toBeGreaterThan(0);
  expect(ledger.inFlightUsd).toBe(0);
});

test('gateway-wrapped SDK error usage and partial input-only telemetry tighten judge, takes, and batch caps', async () => {
  __setChatTransportForTests(null);
  configureGateway({ chat_model: haiku, env: { ANTHROPIC_API_KEY: 'synthetic' } });
  let sdkCalls = 0;
  __setGenerateTextTransportForTests(async () => {
    sdkCalls++;
    throw Object.assign(new Error('Request timed out'), { name: 'TimeoutError', usage: { inputTokens: 150_000, outputTokens: 0 } });
  });
  const ledger = new BudgetLedger(0.08, null);
  const out = await judgeRow({ ...row, hypothesis: 'short' }, {
    client: chat, model: haiku, ledger, configHashFor: () => 'test', backoffMs: 0,
  });
  expect(out.judge_error).toBe('timeout');
  expect(sdkCalls).toBe(1);
  expect(ledger.actualUsd).toBeCloseTo(0.075, 10);

  __setGenerateTextTransportForTests(null);
  const partialUsage = { input_tokens: 150_000, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, unknown_usage: true as const };
  expect(settleChatCallUsd(haiku, partialUsage, 0.001).usd).toBeCloseTo(0.075, 10);
  __setChatTransportForTests(async () => { calls++; return reply(haiku, valid, partialUsage); });
  expect(await batch(haiku, 0.01, ['one', 'two'])).toBe(2);
  expect(calls).toBe(3);

  calls = 0;
  __setChatTransportForTests(async () => {
    calls++;
    if (calls === 1) throw new Error('upstream timeout');
    return reply(haiku, 'bad', usage(5_000, 2_000));
  });
  const engine = {
    getConfig: async () => null,
    executeRaw: async () => [{ claim: 'short', kind: 'fact', holder: 'world', weight: 1 }],
  } as unknown as BrainEngine;
  const panelCap = projectedTakes(haiku)! * 2;
  const panelRes = await runTakes(engine, { models: [haiku, haiku], budgetUsd: panelCap, cycles: 1 });
  expect(calls).toBe(2);
  expect(panelRes.receipt.corrections?.[0]?.skipped_reason).toBe('budget');
});

test('takes correction input size does not inflate the next cycle base estimate', async () => {
  const takesLow = JSON.stringify({ scores: Object.fromEntries(RUBRIC_DIMENSIONS.map(k => [k, { score: 5 }])), improvements: ['more detail'] });
  let step = 0;
  __setChatTransportForTests(async () => {
    step++;
    if (step === 1) return reply(haiku, 'bad', usage(95_000));
    if (step === 2) return reply(haiku, takesLow, usage(95_000));
    if (step === 3) return reply(haiku, takesLow, usage(105_000));
    return reply(haiku, takesValid, usage(95_000));
  });
  const engine = {
    getConfig: async () => null,
    executeRaw: async () => [{ claim: 'short', kind: 'fact', holder: 'world', weight: 1 }],
  } as unknown as BrainEngine;
  const res = await runTakes(engine, { models: [haiku, haiku], budgetUsd: 0.10, cycles: 2 });
  expect(res.budgetAborted).toBe(false);
  expect(res.receipt.cycles_run).toBe(2);
  expect(step).toBe(5);
});

test('SDK split cache usage reaches the settlement helper without double counting', async () => {
  __setChatTransportForTests(null);
  configureGateway({ chat_model: haiku, env: { ANTHROPIC_API_KEY: 'synthetic' } });
  __setGenerateTextTransportForTests(async () => ({
    content: [{ type: 'text', text: 'yes' }], finishReason: 'stop',
    usage: { inputTokens: 100_001, outputTokens: 0, raw: { cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 2 } } },
  }) as never);
  const result = await chat({ model: haiku, messages: [{ role: 'user', content: 'test' }],
    providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } });
  expect(result.usage).toMatchObject({ input_tokens: 100_001, cache_creation_tokens: 3, cache_write_5m_tokens: 1, cache_write_1h_tokens: 2, cache_write_ttl: '1h' });
  expect(settleChatCallUsd(haiku, result.usage, 1).usd).toBeCloseTo((99_998 * 0.5 + 0.625 + 2) / 1e6, 12);
});

test('takes corrections honor the measured floor, settle each short call, and keep unknown holds out of receipts', async () => {
  __setChatTransportForTests(async () => { calls++; return reply(astra, 'bad', usage(272_000)); });
  const measured = await takes('short', astra, 5);
  expect(measured.receipt.corrections?.[0]?.skipped_reason).toBe('budget');
  expect(measured.receipt.cost_usd).toBe(2.176);
  expect(calls).toBe(1);
  __setChatTransportForTests(async () => reply(astra, ++calls === 2 ? 'bad' : takesValid, usage(150_000)));
  const retried = await takes('short', astra, 3);
  expect(retried.receipt.corrections?.[0]?.corrected).toBe('valid');
  expect(retried.receipt.cost_usd).toBe(2.4);
  expect(calls).toBe(3);
  __setChatTransportForTests(async () => { calls++; return reply(astra, 'bad', { ...usage(0), unknown_usage: true }); });
  const unknown = await takes('short', astra, projectedTakes(astra)!);
  expect(unknown.receipt.cost_usd).toBe(0);
  expect(unknown.receipt.corrections?.[0]?.skipped_reason).toBe('budget');
  expect(calls).toBe(4);
});

test('takes correction can cross a tier on the rendered suffix alone', async () => {
  const { prompt } = renderJudgePrompt('- fact | holder=world | weight=1 | since=— | src=—\n  ');
  const overhead = estimateTokens(TAKES_JUDGE_SYSTEM_PROMPT) + estimateTokens(prompt);
  __setChatTransportForTests(async () => { calls++; return reply(haiku, 'bad', usage(100)); });
  const result = await takes('x'.repeat(4 * (100_000 - overhead)), haiku, 0.025);
  expect(calls).toBe(1);
  expect(result.receipt.corrections?.[0]?.skipped_reason).toBe('budget');
});

test('batch prices rows in order and blocks retries and later dispatch after a dense prompt overruns', async () => {
  expect(await batch(haiku, 0.003, ['one', 'x'.repeat(400_000)], true)).toBe(0);
  expect(calls).toBe(3);
  __setChatTransportForTests(async () => { calls++; return reply(haiku, 'bad', usage(100)); });
  expect(await batch(haiku, 0.003, ['one'])).toBe(2);
  expect(calls).toBe(6);
  __setChatTransportForTests(async () => { calls++; return reply(haiku, 'bad', usage(100_001)); });
  expect(await batch(haiku, 0.01, ['one', 'two'])).toBe(2);
  expect(calls).toBe(9);
});

test('batch reserves a measured correction at its own tier and counts overruns from retries', async () => {
  __setChatTransportForTests(async () => reply(haiku, ++calls === 1 ? 'bad' : valid, usage(calls === 1 ? 100_000 : 1)));
  expect(await batch(haiku, 0.03, ['one'])).toBe(0);
  expect(calls).toBe(3);
  __setChatTransportForTests(async () => reply(haiku, ++calls === 4 ? 'bad' : valid, usage(calls === 7 ? 100_001 : 1)));
  expect(await batch(haiku, 0.008, ['one', 'two'])).toBe(2);
  expect(calls).toBe(7);
});

test('batch multi-cycle upgrades cycle 2 preflight to cycle 1 measured input floor and exact microdollar parity holds', async () => {
  expect(estimateSlotCallMicros({ id: 'A', model: haiku }, 1000, 5010)).toBe(1001);
  expect(priceCrossModalCallMicros(haiku, usage(5010, 1000))).toBe(1001);
  __setChatTransportForTests(async () => { calls++; return reply(haiku, valid, usage(5010, 1000)); });
  expect(await batch(haiku, 0.006006, ['a', 'b'])).toBe(0);
  expect(calls).toBe(6);

  calls = 0;
  const failJson = JSON.stringify({ scores: { QUALITY: { score: 5, feedback: 'needs work' } }, improvements: ['fix'] });
  const path = join(dir, 'cycles2.jsonl');
  writeFileSync(path, JSON.stringify({ ...row, question_id: 'q0', hypothesis: 'dense' }));
  __setChatTransportForTests(async () => { calls++; return reply(haiku, failJson, usage(150_000)); });
  const code = await runEvalCrossModal([
    '--batch', path, '--output', join(dir, 'summary2.json'), '--max-usd', '0.25', '--concurrent', '1',
    '--limit', '1', '--dimensions', 'QUALITY', '--cycles', '2', '--max-tokens', '1000',
    '--slot-a-model', haiku, '--slot-b-model', haiku, '--slot-c-model', haiku,
  ], { useConfiguredGateway: true });
  expect(code).toBe(2);
  expect(calls).toBe(3);
});

test('cross-modal correction measures the suffix above the first input and settles per attempt', async () => {
  const costs: Array<number | null> = [];
  let correctionTokens = 0;
  __setChatTransportForTests(async () => reply(astra, ++calls === 1 ? 'bad' : valid, usage(272_000)));
  await runEval({ task: 'check', output: 'sample', dimensions: ['QUALITY'], slots: [{ id: 'A', model: astra }], cycles: 1, receiptDir: dir,
    canRetry: (_, ctx) => { correctionTokens = ctx!.correctionInputTokens; return true; },
    onCallSettled: event => costs.push(priceCrossModalCallMicros(event.slot.model, event.usage)),
  });
  expect(correctionTokens).toBeGreaterThan(272_000);
  expect(costs).toEqual([2_176_000, 2_176_000]);
});

test('single-task banner quotes the rendered long tier without gating dispatch', async () => {
  const output = 'x'.repeat(1_088_000);
  const path = join(dir, 'sample.txt');
  writeFileSync(path, output);
  const tokens = estimateCrossModalPromptTokens('check', ['QUALITY'], output);
  const estimate = estimateCost(['A', 'B', 'C'].map(id => ({ model: astra, id })), 1, 1000, tokens);
  expect(estimate.perCycleUSD).toBeGreaterThan(13);
  const write = process.stderr.write;
  let banner = '';
  try {
    process.stderr.write = ((chunk: string) => { banner += chunk; return true; }) as typeof write;
    expect(await runEvalCrossModal(['--task', 'check', '--output', path, '--receipt-dir', dir, ...flags(astra)],
      { useConfiguredGateway: true })).toBe(0);
  } finally {
    process.stderr.write = write;
  }
  expect(banner).toContain(`~$${estimate.perCycleUSD.toFixed(2)}/cycle`);
  expect(calls).toBe(3);
});

describe('daily repair and people caps', () => {
  let engine: PGLiteEngine;
  const header = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|';
  let incarnation: string;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
    incarnation = source!.incarnation;
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM budget_reservations');
    await engine.executeRaw('DELETE FROM budget_ledger');
  });

  async function fence(model: string, cap: number, claim: string) {
    const slug = `test/fence-${claim.length}`;
    const page = {
      compiled_truth: `<!--- gbrain:facts:begin -->\n${header}\n| 1 | ${claim} | fact | 0.8 | private | low | 2026-02-01 |\n<!--- gbrain:facts:end -->\n`,
      timeline: '',
    };
    const target = {
      mode: 'db', sourceId: 'default', key: slug, slug, path: null, sourcePath: null, page, content: null,
      before: pageSha(page), snapshot: null, hold: null, ctx: { pageVisibility: 'private' },
    } as FenceTarget;
    const analysis = await analyzeFences(engine, target, { pageId: null });
    if (analysis.status !== 'llm') throw new Error(`unexpected fixture analysis: ${analysis.status}`);
    const now = () => new Date('2025-01-10T12:00:00Z');
    return runTier3(target, analysis, incarnation, {
      ledger: dailyLedger(engine, FENCE_REPAIR_LEDGER, { now }), store: attemptStore(engine, { now }), model, capSource: 'user',
      perPageUsd: cap, perDayUsd: 50, timeoutMs: 30_000, now,
    });
  }

  for (const { model, threshold, cap } of tiers) {
    test(`${model}: fence, content and people refuse before dispatch`, async () => {
      const text = 'x'.repeat(threshold * 3);
      expect(await fence(model, cap, text)).toMatchObject({ reason: 'budget_exhausted', spentUsd: 0 });
      const path = `test/held-${threshold}.md`;
      const held = judgmentParticipant({ path, slug: 'test/held', content: 'body', otherSlug: null });
      const judgment = await callJudgment(engine, model, {
        held: { ...held, head_lines: [text] }, named: null, reason: 'frontmatter_slug_conflict',
      }, {
        sourceId: 'default', incarnation, path, capSource: 'user', perPageUsd: cap, perDayUsd: 50, timeoutMs: 30_000,
        memo: { heldSha256: 'a'.repeat(64), namedSha256: null, heldPageId: null, namedPageId: null },
      });
      expect(judgment).toMatchObject({ reason: 'budget_exhausted', spentUsd: 0 });
      await engine.executeRaw("DELETE FROM facts WHERE entity_slug = 'alex-example'");
      for (const [i, day] of [12, 12, 8, 8, 2].entries()) {
        await engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,confidence,source_markdown_slug,created_at)
          VALUES('default','alex-example',$1,'fact','cli:extract-conversation-facts','private',0.9,$2,$3::timestamptz)`,
        [`note ${i}: ${text.slice(0, text.length / 5)}`, `conversations/day-${day}/chat-example`, new Date(Date.now() - day * 86400000).toISOString()]);
      }
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await engine.setConfig('cycle.synthesize_people.model', model);
      await engine.setConfig('cycle.synthesize_people.max_daily_cost_usd', String(cap));
      await recordPeopleLabelConsent(engine);
      expect((await synthesizePeopleCyclePhase(engine, false)).details).toMatchObject({ stopped: 'budget_exhausted', spent_usd: 0 });
      expect(calls).toBe(0);
    });
  }

  test('fence correction settles each short attempt at its own rate and unknown SDK usage retains reservation', async () => {
    const fixed = `${header}\n| 1 | synthetic | fact | 0.8 | private | low | 2026-02-01 |  |  |  |`;
    const extra = `${fixed}\n| 2 | added | fact | 1.0 | private | low |  |  |  |  |`;
    __setChatTransportForTests(async () => reply(astra, ++calls === 1 ? extra : fixed, usage(150_000)));
    const result = await fence(astra, 3, 'synthetic');
    expect(result.ok).toBe(true);
    expect(result.spentUsd).toBeCloseTo(2.4, 10);
    expect(calls).toBe(2);

    calls = 0;
    const fixedUnknown = fixed.replace('synthetic', 'synthetic-unknown');
    __setChatTransportForTests(async () => { calls++; return reply(astra, fixedUnknown, { ...usage(0), unknown_usage: true }); });
    const unknownRes = await fence(astra, 3, 'synthetic-unknown');
    expect(unknownRes.ok).toBe(true);
    expect(unknownRes.spentUsd).toBeGreaterThan(0.1);
    expect(calls).toBe(1);
  });

  test('daily repair partial long-tier usage retains reserved output ceiling and blocks follow-up call', async () => {
    const partialHaiku = { ...usage(100_001, 0), unknown_usage: true };
    expect(settleChatCallUsd(haiku, partialHaiku, 0.011548, undefined, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd)
      .toBeCloseTo((100_001 * 0.5 + 4_096 * 2.5) / 1e6, 10);
    const partialAstra = { input_tokens: 300_000, output_tokens: 0, unknown_usage: true };
    expect(settleChatCallUsd(astra, partialAstra, 2.16, undefined, { inputTokens: 250_000, maxOutputTokens: 4_000 }).usd)
      .toBeCloseTo(5.04, 10);

    // End-to-end through runTier3: partial Haiku 100,001 input without output must hold
    // 100,001 * $0.50/1M ($0.0500005) + reserved maxOutputTokens * $2.50/1M (>= $0.0525),
    // exhausting a $0.052 daily cap so a second page is blocked before dispatch.
    const fixed = `${header}\n| 1 | partial-cap-a | fact | 0.8 | private | low | 2026-02-01 |  |  |  |`;
    const now = () => new Date('2025-01-11T12:00:00Z');
    const ledger = dailyLedger(engine, FENCE_REPAIR_LEDGER, { now });
    const runWithCap = async (claim: string) => {
      const slug = `test/fence-${claim}`;
      const page = {
        compiled_truth: `<!--- gbrain:facts:begin -->\n${header}\n| 1 | ${claim} | fact | 0.8 | private | low | 2026-02-01 |\n<!--- gbrain:facts:end -->\n`,
        timeline: '',
      };
      const target = {
        mode: 'db', sourceId: 'default', key: slug, slug, path: null, sourcePath: null, page, content: null,
        before: pageSha(page), snapshot: null, hold: null, ctx: { pageVisibility: 'private' },
      } as FenceTarget;
      const analysis = await analyzeFences(engine, target, { pageId: null });
      if (analysis.status !== 'llm') throw new Error(`unexpected fixture analysis: ${analysis.status}`);
      return runTier3(target, analysis, incarnation, {
        ledger, store: attemptStore(engine, { now }), model: haiku, capSource: 'user',
        perPageUsd: 1, perDayUsd: 0.052, timeoutMs: 30_000, now,
      });
    };
    __setChatTransportForTests(async () => { calls++; return reply(haiku, fixed, partialHaiku); });
    const first = await runWithCap('partial-cap-a');
    expect(first.ok).toBe(true);
    expect(first.spentUsd).toBeGreaterThan(0.052);
    const second = await runWithCap('partial-cap-b');
    expect(second).toMatchObject({ ok: false, reason: 'budget_exhausted', spentUsd: 0 });
    expect(calls).toBe(1);
  });

  test('fence-repair tier-3 carries round-0 measured input plus correction suffix into correction cap checks', async () => {
    const slug = 'test/fence-measured-corr-cap';
    const page = {
      compiled_truth: `<!--- gbrain:facts:begin -->\n${header}\n| 1 | dense-claim | fact | 0.8 | private | low | 2026-02-01 |\n<!--- gbrain:facts:end -->\n`,
      timeline: '',
    };
    const target = {
      mode: 'db', sourceId: 'default', key: slug, slug, path: null, sourcePath: null, page, content: null,
      before: pageSha(page), snapshot: null, hold: null, ctx: { pageVisibility: 'private' },
    } as FenceTarget;
    const analysis = await analyzeFences(engine, target, { pageId: null });
    if (analysis.status !== 'llm') throw new Error('expected llm analysis');
    const wrongRows = `${header}\n| 1 | dense-claim | fact | 0.8 | private | low | 2026-02-01 |  |  |  |\n| 2 | extra-row | fact | 0.8 | private | low | 2026-02-01 |  |  |  |`;
    const fixedRows = `${header}\n| 1 | dense-claim | fact | 0.8 | private | low | 2026-02-01 |  |  |  |`;
    let fCalls = 0;
    __setChatTransportForTests(async () => {
      fCalls++;
      if (fCalls === 1) return reply(haiku, wrongRows, usage(100_000, 40));
      return reply(haiku, fixedRows, usage(100_500, 40));
    });
    const now = () => new Date('2025-01-12T12:00:00Z');
    const out = await runTier3(target, analysis, incarnation, {
      ledger: dailyLedger(engine, FENCE_REPAIR_LEDGER, { now }),
      store: attemptStore(engine, { now }), model: haiku, capSource: 'user',
      perPageUsd: 0.04, perDayUsd: 0.04, timeoutMs: 30_000, now,
    });
    expect(fCalls).toBe(1);
    expect(out).toMatchObject({ ok: false, reason: 'row_count_changed' });
    expect(out.spentUsd).toBeLessThanOrEqual(0.04);
  });
});

test('SDK RetryError.errors accounts for mixed 503+429, earlier usage, and multiple billed attempts under judgeRow cap', async () => {
  const longRow = { ...row, hypothesis: 'x'.repeat(1_200_000) };
  // 1A: billed 503 followed by terminal 429 without usage must NOT be treated as unbilled.
  let c1 = 0;
  const l1 = new BudgetLedger(5.0, null);
  const out1 = await judgeRow(longRow, {
    model: astra, ledger: l1, configHashFor: () => 'retry-1a', retries: 2, backoffMs: 0, sleep: async () => {},
    client: async () => {
      c1++;
      const err503 = Object.assign(new Error('upstream 503'), { status: 503 });
      const err429 = Object.assign(new Error('rate limit 429'), { status: 429 });
      throw Object.assign(new Error('Failed after 2 attempts: rate limit 429'), {
        name: 'AI_RetryError', lastError: err429, errors: [err503, err429],
      });
    },
  });
  expect(out1.judge_error).toBe('rate_limit');
  expect(c1).toBe(1);
  expect(l1.unknownHoldUsd).toBeGreaterThanOrEqual(4.8);

  // 1B: billed 503 carrying exact 300k usage followed by terminal 429 preserves $4.80 and stops retry.
  let c2 = 0;
  const l2 = new BudgetLedger(5.0, null);
  await judgeRow(longRow, {
    model: astra, ledger: l2, configHashFor: () => 'retry-1b', retries: 2, backoffMs: 0, sleep: async () => {},
    client: async () => {
      c2++;
      const err503 = Object.assign(new Error('upstream 503'), { status: 503, usage: usage(300_000, 0) });
      const err429 = Object.assign(new Error('rate limit 429'), { status: 429 });
      throw Object.assign(new Error('Failed after 2 attempts: rate limit 429'), {
        name: 'AI_RetryError', lastError: err429, errors: [err503, err429],
      });
    },
  });
  expect(c2).toBe(1);
  expect(l2.actualUsd).toBeCloseTo(4.8, 10);

  // 1C: two billed 503 attempts in one SDK RetryError hold 2x reservations, stopping a 3rd call under $10 cap.
  let c3 = 0;
  const l3 = new BudgetLedger(10.0, null);
  await judgeRow(longRow, {
    model: astra, ledger: l3, configHashFor: () => 'retry-1c', retries: 2, backoffMs: 0, sleep: async () => {},
    client: async () => {
      c3++;
      const a = Object.assign(new Error('timeout 503 a'), { status: 503 });
      const b = Object.assign(new Error('timeout 503 b'), { status: 503 });
      throw Object.assign(new Error('Failed after 2 attempts: timeout'), {
        name: 'AI_RetryError', lastError: b, errors: [a, b],
      });
    },
  });
  expect(c3).toBe(1);
  expect(l3.unknownHoldUsd).toBeGreaterThanOrEqual(9.6);

  // 1D: two short-tier 150k Astra attempts in one RetryError settle at 2x $1.20 = $2.40 (not 300k long tier $4.80).
  const l4 = new BudgetLedger(10.0, null);
  await judgeRow({ ...row, hypothesis: 'short' }, {
    model: astra, ledger: l4, configHashFor: () => 'retry-1d', retries: 0, backoffMs: 0, sleep: async () => {},
    client: async () => {
      const a = Object.assign(new Error('503 a'), { status: 503, usage: usage(150_000, 0) });
      const b = Object.assign(new Error('503 b'), { status: 503, usage: usage(150_000, 0) });
      throw Object.assign(new Error('Failed after 2 attempts: 503'), { name: 'AI_RetryError', lastError: b, errors: [a, b] });
    },
  });
  expect(l4.actualUsd).toBeCloseTo(2.4, 10);
  expect(l4.unknownHoldUsd).toBe(0);

  // 1E: mixed billed 300k + unknown 503 in one RetryError records both $4.80 actual and >=$4.80 unknown hold.
  const l5 = new BudgetLedger(12.0, null);
  await judgeRow(longRow, {
    model: astra, ledger: l5, configHashFor: () => 'retry-1e', retries: 0, backoffMs: 0, sleep: async () => {},
    client: async () => {
      const a = Object.assign(new Error('503 a'), { status: 503, usage: usage(300_000, 0) });
      const b = Object.assign(new Error('503 b'), { status: 503 });
      throw Object.assign(new Error('Failed after 2 attempts: 503'), { name: 'AI_RetryError', lastError: b, errors: [a, b] });
    },
  });
  expect(l5.actualUsd).toBeCloseTo(4.8, 10);
  expect(l5.unknownHoldUsd).toBeGreaterThanOrEqual(4.8);
});

test('outer judge retry carries upgraded measured input floor into subsequent multi-attempt RetryError holds', async () => {
  const denseRow = { ...row, hypothesis: 'x'.repeat(900_000) };
  let count = 0;
  const ledger = new BudgetLedger(15.0, null);
  await judgeRow(denseRow, {
    model: astra, ledger, configHashFor: () => 'retry-upgrade-floor', retries: 2, backoffMs: 0, sleep: async () => {},
    client: async () => {
      count++;
      if (count === 1) {
        throw Object.assign(new Error('timeout after 300k'), { status: 503, usage: usage(300_000, 0) });
      }
      const a = Object.assign(new Error('timeout 503 a'), { status: 503 });
      const b = Object.assign(new Error('timeout 503 b'), { status: 503 });
      throw Object.assign(new Error('Failed after 2 attempts: timeout'), { name: 'AI_RetryError', lastError: b, errors: [a, b] });
    },
  });
  expect(count).toBe(2);
  expect(ledger.actualUsd).toBeCloseTo(4.8, 10);
  expect(ledger.unknownHoldUsd).toBeGreaterThanOrEqual(9.6);
});

test('diagnostic .errors arrays on single attempts do not discard direct usage or misclassify unbilled 400s', async () => {
  const denseRow = { ...row, hypothesis: 'x'.repeat(900_000) };
  let count = 0;
  const ledger = new BudgetLedger(5.0, null);
  await judgeRow(denseRow, {
    model: astra, ledger, configHashFor: () => 'retry-diagnostic', retries: 2, backoffMs: 0, sleep: async () => {},
    client: async () => {
      count++;
      const err429 = Object.assign(new Error('rate limit 429'), { status: 429 });
      const err503 = Object.assign(new Error('timeout 503'), {
        status: 503,
        usage: usage(300_000, 0),
        errors: [{ message: 'diagnostic' }],
      });
      throw Object.assign(new Error('Failed after 2 attempts: timeout'), {
        name: 'AI_RetryError', lastError: err503, errors: [err429, err503],
      });
    },
  });
  expect(count).toBe(1);
  expect(ledger.actualUsd).toBeCloseTo(4.8, 10);
  expect(ledger.unknownHoldUsd).toBe(0);

  // Standalone error carrying authoritative usage + diagnostic .errors array
  let count2 = 0;
  const ledger2 = new BudgetLedger(5.0, null);
  await judgeRow(denseRow, {
    model: astra, ledger: ledger2, configHashFor: () => 'single-diagnostic', retries: 2, backoffMs: 0, sleep: async () => {},
    client: async () => {
      count2++;
      throw Object.assign(new Error('timeout 503'), {
        status: 503,
        usage: usage(300_000, 0),
        errors: [{ message: 'diagnostic' }],
      });
    },
  });
  expect(count2).toBe(1);
  expect(ledger2.actualUsd).toBeCloseTo(4.8, 10);
  expect(ledger2.unknownHoldUsd).toBe(0);

  // Unbilled 400 validation error with diagnostic .errors array stays unbilled ($0 hold)
  const ledger3 = new BudgetLedger(5.0, null);
  await judgeRow(denseRow, {
    model: astra, ledger: ledger3, configHashFor: () => 'validation-400', retries: 0, backoffMs: 0, sleep: async () => {},
    client: async () => {
      throw Object.assign(new Error('bad request'), { status: 400, errors: [{ field: 'model', message: 'invalid' }] });
    },
  });
  expect(ledger3.actualUsd).toBe(0);
  expect(ledger3.unknownHoldUsd).toBe(0);
});

test('partial error usage omitting output_tokens keeps finite totals without NaN in runJudge', async () => {
  const out = await runJudge({
    model: astra,
    prompt: 'check',
    estimatedInputTokens: 100,
    maxTokens: 16,
    temperature: 0,
    parse: () => 'correct',
    retries: 0,
    backoffMs: 0,
    client: async () => {
      const partial503 = Object.assign(new Error('timeout 503'), {
        status: 503,
        usage: { input_tokens: 300_000, unknown_usage: true },
      });
      const err429 = Object.assign(new Error('rate limit 429'), { status: 429 });
      throw Object.assign(new Error('Failed after 2 attempts: rate limit 429'), {
        name: 'AI_RetryError', lastError: err429, errors: [partial503, err429],
      });
    },
  });
  expect(out.usage.input_tokens).toBe(300_000);
  expect(Number.isFinite(out.usage.output_tokens)).toBe(true);
  expect(out.usage.output_tokens).toBe(0);
  expect(out.usage.unknown_usage).toBe(true);
});

test('retry wrapper carrying placeholder unknown usage still unwraps child attempts without double-counting lastError', async () => {
  const childA = Object.assign(new Error('timeout 503 a'), {
    status: 503, usage: { input_tokens: 150_000, output_tokens: 0, cache_read_tokens: 0 },
  });
  const childB = Object.assign(new Error('timeout 503 b'), {
    status: 503, usage: { input_tokens: 150_000, output_tokens: 0, cache_read_tokens: 0 },
  });
  const retryErr = Object.assign(new Error('Failed after 2 attempts: timeout'), {
    name: 'AI_RetryError', lastError: childB, errors: [childA, childB], usage: { unknown_usage: true },
  });

  // Direct helper check through wrappedErrorLayers iterator: exact 2x $1.20 = $2.40 (never 3x double-counted lastError, never $0 placeholder)
  const summary = summarizeFailedCall(retryErr, astra, 100_000, 16);
  expect(summary.knownCostUsd).toBeCloseTo(2.4, 10);
  expect(summary.unknownHoldUsd).toBe(0);
  expect(summary.maxReportedInputTokens).toBe(150_000);
  expect(summary.usage?.input_tokens).toBe(300_000);

  // Outer gateway wrapper carrying placeholder unknown usage around RetryError also unwraps cleanly
  const wrapped = Object.assign(new Error('gateway failed'), { cause: retryErr, usage: { unknown_usage: true } });
  const wrappedSummary = summarizeFailedCall(wrapped, astra, 100_000, 16);
  expect(wrappedSummary.knownCostUsd).toBeCloseTo(2.4, 10);
  expect(wrappedSummary.unknownHoldUsd).toBe(0);

  // Enforcement via judgeRow: cap $3.00 allows 1 call ($2.40 actual), must NOT dispatch a 2nd call ($4.80 > $3.00)
  let count = 0;
  const ledger = new BudgetLedger(3.0, null);
  await judgeRow({ ...row, hypothesis: 'short' }, {
    model: astra, ledger, configHashFor: () => 'retry-placeholder', retries: 2, backoffMs: 0, sleep: async () => {},
    client: async () => { count++; throw retryErr; },
  });
  expect(count).toBe(1);
  expect(ledger.actualUsd).toBeCloseTo(2.4, 10);
  expect(ledger.unknownHoldUsd).toBe(0);
});

test('extractChatUsageFromError preserves unknown_usage when reported error usage omits output_tokens', () => {
  const incompleteErr = Object.assign(new Error('503 partial'), {
    status: 503, usage: { input_tokens: 300_000, cache_read_tokens: 0 },
  });
  const extracted = extractChatUsageFromError(incompleteErr);
  expect(extracted).not.toBeNull();
  expect(extracted?.input_tokens).toBe(300_000);
  expect(Number.isFinite(extracted?.output_tokens)).toBe(true);
  expect(extracted?.output_tokens).toBe(0);
  expect(extracted?.unknown_usage).toBe(true);
  expect(knownChatUsage(extracted)).toBe(false);

  // Complete usage remains known (no spurious unknown_usage)
  const completeErr = Object.assign(new Error('503 complete'), {
    status: 503, usage: { input_tokens: 300_000, output_tokens: 0, cache_read_tokens: 0 },
  });
  const complete = extractChatUsageFromError(completeErr);
  expect(knownChatUsage(complete)).toBe(true);
  expect(complete?.unknown_usage).toBeUndefined();
});

test('cross-modal cycle 2 unknown usage retains cycle 1 measured floor plus correction suffix and blocks above cap', async () => {
  const failJson = JSON.stringify({ scores: { QUALITY: { score: 5, feedback: 'needs work' } }, improvements: ['fix'] });
  const batchPath = join(dir, 'cycle2-unknown-corr.jsonl');
  writeFileSync(batchPath, JSON.stringify({ ...row, question_id: 'q0', hypothesis: 'dense' }));
  // Cycle 1: 3 slots return valid failing score at 100,000 Haiku tokens ($0.010 each = $0.030).
  // Cycle 2: 3 slots return malformed output with unknown usage (holds $0.0105 each = $0.0315).
  // Total = $0.0615. Under --max-usd 0.08, remaining $0.0185 would admit a short-tier correction
  // (~$0.0105) if the historical 100k floor + suffix were dropped, but long-tier (>100k = $0.0525+) must be rejected.
  __setChatTransportForTests(async () => {
    calls++;
    if (calls <= 3) return reply(haiku, failJson, usage(100_000, 0));
    return reply(haiku, 'bad', { ...usage(0), unknown_usage: true });
  });
  const code = await runEvalCrossModal([
    '--batch', batchPath, '--output', join(dir, 'summary-c2-unknown.json'), '--max-usd', '0.08', '--concurrent', '1',
    '--limit', '1', '--dimensions', 'QUALITY', '--cycles', '2', '--max-tokens', '1000',
    '--slot-a-model', haiku, '--slot-b-model', haiku, '--slot-c-model', haiku,
  ], { useConfiguredGateway: true });
  expect(code).toBe(2);
  expect(calls).toBe(6);
});

test('takes-quality cycle 2 unknown usage adds correction suffix to cycle 1 measured floor and blocks above cap', async () => {
  const takesLow = JSON.stringify({ scores: Object.fromEntries(RUBRIC_DIMENSIONS.map(k => [k, { score: 5 }])), improvements: ['more detail'] });
  let step = 0;
  // Cycle 1 (2 slots): valid low scores at 100,000 Haiku tokens ($0.010 each = $0.020).
  // Cycle 2 (2 slots): malformed outputs with unknown usage (holds 100k + 4096 out at short tier = $0.012048 each = $0.024096).
  // Spent + held = $0.044096. Under budgetUsd 0.075, remaining $0.030904 fits a 100k short-tier correction ($0.012048),
  // but 100,000 + correction suffix crosses >100k into long tier ($0.06024+) and must be skipped before dispatch.
  __setChatTransportForTests(async () => {
    step++;
    if (step <= 2) return reply(haiku, takesLow, usage(100_000, 0));
    return reply(haiku, 'bad', { ...usage(0), unknown_usage: true });
  });
  const engine = {
    getConfig: async () => null,
    executeRaw: async () => [{ claim: 'short', kind: 'fact', holder: 'world', weight: 1 }],
  } as unknown as BrainEngine;
  const res = await runTakes(engine, { models: [haiku, haiku], budgetUsd: 0.075, cycles: 2 });
  expect(res.receipt.cycles_run).toBe(2);
  expect(step).toBe(4);
  expect(res.receipt.corrections?.map(c => c.skipped_reason)).toEqual(['budget', 'budget']);
});

test('daily partial-usage settlement uses priceFor semantics for daily aliases, overrides, cache buckets, and true-zero control', () => {
  // Daily alias (claude-cli:haiku) resolves through priceFor, retains reserved output bound at long tier.
  const partial150k = { ...usage(150_000, 0), unknown_usage: true };
  const aliasShortFallback = chatCallUsd('claude-cli:haiku', { inputTokens: 95_000, outputTokens: 4_096 }).usd;
  const aliasExpectedLong = chatCallUsd('claude-cli:haiku', { inputTokens: 150_000, outputTokens: 4_096 }).usd;
  expect(settleChatCallUsd('claude-cli:haiku', partial150k, aliasShortFallback, undefined, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd)
    .toBeCloseTo(aliasExpectedLong, 10);

  // Provider wildcard, canonical-key, and exact-alias overrides all apply to daily alias with retained output bound.
  const wcOverrides = { 'claude-cli:*': { input: 1, output: 5, long_prompt: { threshold_tokens: 100_000, input: 4, output: 10 } } };
  expect(priceFor('claude-cli:haiku', 'chat', wcOverrides)?.source).toBe('provider_wildcard');
  expect(settleChatCallUsd('claude-cli:haiku', partial150k, 0.11548, wcOverrides, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd)
    .toBeCloseTo(150_000 * 4 / 1e6 + 4_096 * 10 / 1e6, 10);
  const canonOverrides = { 'claude-cli:claude-haiku-5-5': { input: 0.2, output: 1, long_prompt: { threshold_tokens: 100_000, input: 2, output: 6 } } };
  expect(priceFor('claude-cli:haiku', 'chat', canonOverrides)?.source).toBe('override');
  expect(settleChatCallUsd('claude-cli:haiku', partial150k, 0.023, canonOverrides, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd)
    .toBeCloseTo(150_000 * 2 / 1e6 + 4_096 * 6 / 1e6, 10);
  const exactOverrides = { 'claude-cli:haiku': { input: 0.3, output: 1.5, long_prompt: { threshold_tokens: 100_000, input: 3, output: 8 } } };
  expect(priceFor('claude-cli:haiku', 'chat', exactOverrides)?.source).toBe('override');
  expect(settleChatCallUsd('claude-cli:haiku', partial150k, 0.034644, exactOverrides, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd)
    .toBeCloseTo(150_000 * 3 / 1e6 + 4_096 * 8 / 1e6, 10);

  // Cache-only partial usage (input_tokens: 0, cache_read_tokens: 150k) still triggers long-tier settlement floor.
  const partialCacheOnly = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 150_000, cache_creation_tokens: 0, unknown_usage: true };
  expect(settleChatCallUsd('claude-cli:haiku', partialCacheOnly, aliasShortFallback, undefined, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd)
    .toBeCloseTo(aliasExpectedLong, 10);

  // Partial usage with 1h cache writes on daily alias preserves the higher cache-write rate.
  const partial1h = { input_tokens: 150_000, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 150_000, cache_write_ttl: '1h' as const, unknown_usage: true };
  expect(settleChatCallUsd('claude-cli:haiku', partial1h, aliasShortFallback, undefined, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd)
    .toBeCloseTo(chatCallUsd('claude-cli:haiku', { inputTokens: 150_000, outputTokens: 4_096, cacheWriteTokens: 150_000, cacheWriteTtl: '1h' }).usd, 10);

  // Canonical controls (Astra + Haiku 5.5) remain exact.
  expect(settleChatCallUsd(astra, { ...usage(300_000, 0), unknown_usage: true }, 1.76, undefined, { inputTokens: 200_000, maxOutputTokens: 4_096 }).usd)
    .toBeCloseTo(chatCallUsd(astra, { inputTokens: 300_000, outputTokens: 4_096 }).usd, 10);
  expect(settleChatCallUsd(haiku, partial150k, aliasShortFallback, undefined, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd)
    .toBeCloseTo(aliasExpectedLong, 10);

  // True zero known usage stays $0 while unknown zero usage retains fallback/reserved ceiling.
  expect(settleChatCallUsd('claude-cli:haiku', usage(0, 0), aliasShortFallback, undefined, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd).toBe(0);
  expect(settleChatCallUsd('claude-cli:haiku', { ...usage(0, 0), unknown_usage: true }, aliasShortFallback, undefined, { inputTokens: 95_000, maxOutputTokens: 4_096 }).usd)
    .toBeCloseTo(aliasShortFallback, 10);
});

test('daily partial-usage settlement keeps unpricedChatCeiling floor for unpriced models under default caps', () => {
  const unpriced = 'litellm:custom-unpriced';
  const est = estimateChatCallUsd({ model: unpriced, inputTokens: 1_000, maxOutputTokens: 2_048, capSource: 'default' });
  expect(est.ok).toBe(true);
  if (!est.ok) throw new Error('expected default cap to admit unpriced model at ceiling');
  const fallbackUsd = est.quote.usd;
  expect(fallbackUsd).toBeCloseTo(0.1124, 10);

  // Partial 200k input with unknown_usage must commit >=$2.00 ceiling (200k in + 2048 reserved out = $2.1024), never $0.1124.
  const partial200k = { ...usage(200_000, 0), unknown_usage: true };
  const expected200k = chatCallUsd(unpriced, { inputTokens: 200_000, outputTokens: 2_048 }).usd;
  expect(expected200k).toBeCloseTo(2.1024, 10);
  expect(settleChatCallUsd(unpriced, partial200k, fallbackUsd, undefined, { inputTokens: 1_000, maxOutputTokens: 2_048 }).usd)
    .toBeCloseTo(expected200k, 10);

  // Partial output-only and cache-only unknown usage also retain unpricedChatCeiling bounds.
  const partialOut = { ...usage(0, 20_000), unknown_usage: true };
  expect(settleChatCallUsd(unpriced, partialOut, fallbackUsd, undefined, { inputTokens: 1_000, maxOutputTokens: 2_048 }).usd)
    .toBeCloseTo(chatCallUsd(unpriced, { inputTokens: 1_000, outputTokens: 20_000 }).usd, 10);
  const partialCache = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 200_000, cache_creation_tokens: 0, unknown_usage: true };
  expect(settleChatCallUsd(unpriced, partialCache, fallbackUsd, undefined, { inputTokens: 1_000, maxOutputTokens: 2_048 }).usd)
    .toBeCloseTo(expected200k, 10);

  // True zero stays $0; unknown zero keeps fallback ceiling.
  expect(settleChatCallUsd(unpriced, usage(0, 0), fallbackUsd, undefined, { inputTokens: 1_000, maxOutputTokens: 2_048 }).usd).toBe(0);
  expect(settleChatCallUsd(unpriced, { ...usage(0, 0), unknown_usage: true }, fallbackUsd, undefined, { inputTokens: 1_000, maxOutputTokens: 2_048 }).usd)
    .toBeCloseTo(fallbackUsd, 10);
});

test('takes-quality retains cycle-1 measured correction floor for identical cycle-2 correction without inflating base prompts', async () => {
  const takesLow = JSON.stringify({ scores: Object.fromEntries(RUBRIC_DIMENSIONS.map(k => [k, { score: 5 }])), improvements: ['more detail'] });
  let step = 0;
  let corrCalls = 0;
  // Cycle 1: 2 base calls @ 95k ($0.0191) + 1 correction @ 105k ($0.05275, valid low score -> fail) = $0.07185.
  // Cycle 2: 2 base calls @ 95k ($0.0191, NOT inflated to 105k -> admitted under remaining $0.03815!) = $0.09095.
  // Remaining $0.01905 fits short-tier 95.1k ($0.01156) but NOT measured 105k ($0.06274) -> cycle-2 identical correction skipped!
  __setChatTransportForTests(async (opts) => {
    step++;
    const txt = String(opts.messages[0]?.content ?? '');
    const isCorr = txt.includes('previous response') || txt.includes('failed validation') || txt.includes('Return valid JSON');
    if (isCorr) {
      corrCalls++;
      return reply(haiku, takesLow, usage(105_000, 100));
    }
    const isMalformed = step === 1 || step === 4;
    return reply(haiku, isMalformed ? 'NOT_JSON_MALFORMED' : takesLow, usage(95_000, 100));
  });
  const engine = {
    getConfig: async () => null,
    executeRaw: async () => [{ claim: 'short', kind: 'fact', holder: 'world', weight: 1 }],
  } as unknown as BrainEngine;
  const res = await runTakes(engine, { models: [haiku, haiku], budgetUsd: 0.11, cycles: 2 });
  expect(res.receipt.cycles_run).toBe(2);
  expect(step).toBe(5);
  expect(corrCalls).toBe(1);
  expect(res.receipt.cost_usd).toBeLessThanOrEqual(0.11);
  expect(res.receipt.corrections?.[0]?.corrected).toBe('valid');
  expect(res.receipt.corrections?.[1]).toMatchObject({ cycle: 1, corrected: null, skipped_reason: 'budget' });
});

test('cross-modal retains cycle-1 measured correction floor for identical cycle-2 correction without inflating base prompts', async () => {
  const cmLow = JSON.stringify({ scores: { QUALITY: { score: 5, feedback: 'needs work' } }, improvements: ['fix'] });
  let step = 0;
  let corrCalls = 0;
  let spentUsd = 0;
  const capUsd = 0.11;
  const baseQuoted: number[] = [];
  const retryQuoted: number[] = [];
  __setChatTransportForTests(async (opts) => {
    step++;
    const txt = String(opts.messages[0]?.content ?? '');
    const isCorr = txt.includes('Your previous response failed JSON schema validation');
    if (isCorr) {
      corrCalls++;
      spentUsd += chatCallUsd(haiku, { inputTokens: 105_000, outputTokens: 100 }).usd;
      return reply(haiku, cmLow, usage(105_000, 100));
    }
    spentUsd += chatCallUsd(haiku, { inputTokens: 95_000, outputTokens: 100 }).usd;
    const isMalformed = step === 1 || step === 4;
    return reply(haiku, isMalformed ? 'NOT_JSON' : cmLow, usage(95_000, 100));
  });
  let remainingUsd = capUsd;
  await runEval({
    slug: 'corr-floor-repro',
    task: 'Grade this output.',
    output: 'A'.repeat(20_000),
    receiptDir: dir,
    dimensions: ['QUALITY'],
    cycles: 2,
    slots: [{ id: 'A', model: haiku }, { id: 'B', model: haiku }],
    maxTokens: 100,
    canDispatch: (_slot, info) => {
      baseQuoted.push(info.inputTokens);
      return chatCallUsd(haiku, { inputTokens: info.inputTokens, outputTokens: 100 }).usd <= remainingUsd + 1e-9;
    },
    canRetry: (_slot, info) => {
      const corrTokens = info?.correctionInputTokens ?? 0;
      retryQuoted.push(corrTokens);
      return chatCallUsd(haiku, { inputTokens: corrTokens, outputTokens: 100 }).usd <= remainingUsd + 1e-9;
    },
    onCallSettled: (ev) => {
      if (ev.usage) remainingUsd -= chatCallUsd(haiku, { inputTokens: ev.usage.input_tokens, outputTokens: ev.usage.output_tokens }).usd;
    },
  });
  expect(baseQuoted.slice(2)).toEqual([95_000, 95_000]);
  expect(retryQuoted[1]).toBe(105_000);
  expect(step).toBe(5);
  expect(corrCalls).toBe(1);
  expect(spentUsd).toBeLessThanOrEqual(capUsd);
});

test('cache-only partial usage preserves measured input floor including split writes and blocks cross-modal cycle-2 retry', async () => {
  expect(measuredInputTokens({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 105_000, unknown_usage: true })).toBe(105_000);
  expect(measuredInputTokens({
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 80_000, cache_creation_tokens: 99_000,
    cache_write_5m_tokens: 20_000, cache_write_1h_tokens: 5_000, unknown_usage: true,
  })).toBe(105_000);
  expect(measuredInputTokens(usage(0, 0))).toBe(0);

  const cmLow = JSON.stringify({ scores: { QUALITY: { score: 5, feedback: 'needs work' } }, improvements: ['fix'] });
  let step = 0;
  let corrCalls = 0;
  let knownSpentUsd = 0;
  const capUsd = 0.08;
  const retryQuoted: number[] = [];
  __setChatTransportForTests(async (opts) => {
    step++;
    const txt = String(opts.messages[0]?.content ?? '');
    const isCorr = txt.includes('Your previous response failed JSON schema validation');
    if (isCorr) {
      corrCalls++;
      if (corrCalls === 1) {
        return reply(haiku, cmLow, { input_tokens: 0, output_tokens: 0, cache_read_tokens: 105_000, cache_creation_tokens: 0, unknown_usage: true });
      }
      knownSpentUsd += chatCallUsd(haiku, { inputTokens: 105_000, outputTokens: 100 }).usd;
      return reply(haiku, cmLow, usage(105_000, 100));
    }
    knownSpentUsd += chatCallUsd(haiku, { inputTokens: 95_000, outputTokens: 100 }).usd;
    const isMalformed = step === 1 || step === 5;
    return reply(haiku, isMalformed ? 'NOT_JSON' : cmLow, usage(95_000, 100));
  });
  let remainingUsd = capUsd;
  await runEval({
    slug: 'corr-cache-only-repro',
    task: 'Grade this output.',
    output: 'A'.repeat(20_000),
    receiptDir: dir,
    dimensions: ['QUALITY'],
    cycles: 2,
    slots: [{ id: 'A', model: haiku }, { id: 'B', model: haiku }, { id: 'C', model: haiku }],
    maxTokens: 100,
    canDispatch: (_slot, info) => chatCallUsd(haiku, { inputTokens: info.inputTokens, outputTokens: 100 }).usd <= remainingUsd + 1e-9,
    canRetry: (_slot, info) => {
      const corrTokens = info?.correctionInputTokens ?? 0;
      retryQuoted.push(corrTokens);
      return chatCallUsd(haiku, { inputTokens: corrTokens, outputTokens: 100 }).usd <= remainingUsd + 1e-9;
    },
    onCallSettled: (ev) => {
      if (ev.usage && knownChatUsage(ev.usage)) {
        remainingUsd -= chatCallUsd(haiku, { inputTokens: ev.usage.input_tokens, outputTokens: ev.usage.output_tokens }).usd;
      }
    },
  });
  expect(retryQuoted[1]).toBe(105_000);
  expect(corrCalls).toBe(1);
  expect(knownSpentUsd).toBeLessThanOrEqual(capUsd);
});

