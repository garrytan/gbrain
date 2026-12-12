import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  hasAIInvocationGuard, invokeAI, isAIInvocationPolicyError, withAIInvocationGuard, withAIInvocationPreflight,
  type AIInvocation, type AIInvocationUsage,
} from '../src/core/ai/invocation-guard.ts';
import {
  hasAIInvocationGuardForKind, hasMeteredAIInvocationGuard, hasScopedPreflightForKind, withScopedAIInvocationPreflight,
} from '../src/core/ai/invocation-guard-scope.ts';
import {
  backgroundChatPermittedSql, BackgroundChatRefusedError, checkBackgroundChatSource, checkBackgroundChatSources,
  evaluateBackgroundChatConfig, intersectBackgroundChatScope, invalidSourceConfigHint, isExplicitBackgroundChatOptOut,
  listPermittedBackgroundChatSources, withBackgroundChatPreflight,
} from '../src/core/background-chat-policy.ts';
import { createGuardedGeneration } from '../src/core/ai/guarded-generation.ts';
import { ClaudeCliLanguageModel, claudeCliSpawnRetry } from '../src/core/ai/providers/claude-cli-language-model.ts';
import { registerGuardrailProvider, unregisterGuardrailProvider } from '../src/core/guardrails.ts';
import { dailyLedger, meteredCall } from '../src/core/budget/daily-ledger.ts';
import {
  chat, configureGateway, embedQuery, expand, generateOcrText, resetGateway, __setDecideTransportForTests,
  __setEmbedTransportForTests, __setGenerateTextTransportForTests, __setChatTransportForTests, toolLoop, withBudgetTracker,
} from '../src/core/ai/gateway.ts';
import { BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { BudgetMeter } from '../src/core/cycle/budget-meter.ts';
import { readDecideConfig } from '../src/core/ai/decide/config.ts';
import { runDecide } from '../src/core/ai/decide/index.ts';
import { runDecideUnpacked } from '../src/core/ai/decide/unpacked.ts';
import { flushDecideWrites } from '../src/core/ai/decide/store.ts';
import type { DecideRequest } from '../src/core/ai/decide/types.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const call: AIInvocation = { kind: 'chat', operation: 'test', model: 'test' };
const send = () => invokeAI(call, async () => 'sent', () => null);
const request = (...ids: string[]): DecideRequest => ({
  slot: 'evidence', callSite: 'search', state: { query: { text: 'query', class: 'query' } },
  questions: ids.map(id => ({ id, kind: 'noul', instructions: 'Is this evidence?', inputs: {
    c: { text: 'sample', class: 'candidates', slug: 'notes/example', source_id: 'default' },
  } })),
});
const config = readDecideConfig({
  'decide.provider': 'typesafe:jev-1.13.0', 'decide.egress.typesafe.query': 'allow',
  'decide.egress.typesafe.candidates': 'allow',
});

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES
    ('source-a', 'source-a', '{}'), ('source-b', 'source-b', '{"background_chat":false}')`);
  await engine.putPage('notes/example', { type: 'note', title: 'Example', compiled_truth: 'sample' });
  configureGateway({
    env: { TYPESAFE_API_KEY: 'test', OPENAI_API_KEY: 'test' }, chat_model: 'openai:gpt-4o-mini',
    embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, expansion_model: 'openai:gpt-4o-mini',
  });
  __setGenerateTextTransportForTests(async () => { throw new Error('unexpected dispatch'); });
}, 60_000);

afterAll(async () => {
  __setDecideTransportForTests(null);
  __setEmbedTransportForTests(null);
  __setGenerateTextTransportForTests(null);
  resetGateway();
  await engine.disconnect();
});

test('a refused dispatch settles a daily ledger at zero, freeing the entire hold', async () => {
  const ledger = dailyLedger(engine, { scope: 'llm_repair', resolver: 'test' });
  const refusal = new Error('refused');
  await expect(meteredCall(ledger, { estimateUsd: 0.5, capUsd: 0.5 }, async () => ({
    value: await withAIInvocationPreflight(async () => { throw refusal; }, send), actualUsd: 0.1,
  }))).rejects.toBe(refusal);
  expect(await ledger.readDay()).toMatchObject({ reservedUsd: 0, committedUsd: 0 });
});

test('refusing the first decide batch releases the tracker and writes no spend row', async () => {
  await engine.executeRaw('DELETE FROM decide_spend');
  const tracker = new BudgetTracker({ label: 'test', maxCostUsd: 1 });
  const refusal = new Error('refused');
  __setDecideTransportForTests(async () => { throw new Error('unexpected dispatch'); });
  await expect(withBudgetTracker(tracker, () => withAIInvocationPreflight(async () => { throw refusal; },
    () => runDecide(request('first'), { engine, config })))).rejects.toBe(refusal);
  await flushDecideWrites();
  expect(await engine.executeRaw('SELECT * FROM decide_spend')).toHaveLength(0);
  expect(tracker.totalSpent).toBe(0);
  expect(tracker.snapshot().callsRecorded).toBe(0);
});

test('decide retains the charged 429 estimate when policy refuses the retry', async () => {
  await engine.executeRaw('DELETE FROM decide_spend');
  const tracker = new BudgetTracker({ label: 'test', maxCostUsd: 1 });
  let calls = 0;
  __setDecideTransportForTests(async () => {
    calls++;
    return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
  });
  await expect(withBudgetTracker(tracker, () => withBackgroundChatPreflight(engine,
    () => [calls ? 'source-b' : 'source-a'], () => runDecide({ ...request('retry'), lane: 'background' }, { engine, config }))))
    .rejects.toBeInstanceOf(BackgroundChatRefusedError);
  await flushDecideWrites();
  expect(calls).toBe(1);
  const rows = await engine.executeRaw<{ cost: number }>('SELECT cost_usd::float8 AS cost FROM decide_spend');
  expect(rows).toHaveLength(1);
  expect(rows[0]!.cost).toBeGreaterThan(0);
  expect(tracker.totalSpent).toBeCloseTo(rows[0]!.cost, 8);
});

test('unpacked decide stops scheduling on refusal, waits for siblings and preserves their spend', async () => {
  await engine.executeRaw('DELETE FROM decide_spend');
  let checks = 0;
  let finished = false;
  const refusal = new Error('refused');
  __setDecideTransportForTests(async (_url, init) => {
    const id = Object.keys(JSON.parse(init.body as string).questions)[0]!;
    await Bun.sleep(30);
    finished = true;
    return Response.json({ model: 'jev-1.13.0', usage: { input_tokens: 200, output_tokens: 5 },
      answers: { [id]: { type: 'noul', noul: 0.7 } } });
  });
  await expect(withAIInvocationPreflight(async () => { if (++checks === 2) throw refusal; },
    () => runDecideUnpacked(request('a', 'b', 'c'), { engine, config }, { concurrency: 2, deadlineAt: Date.now() + 5000 }))).rejects.toBe(refusal);
  expect(finished).toBe(true);
  expect(checks).toBe(2);
  await flushDecideWrites();
  expect(await engine.executeRaw('SELECT input_tokens FROM decide_spend')).toEqual([{ input_tokens: 200 }]);
});

test('the second batch refusing does not erase a completed decide charge', async () => {
  await engine.executeRaw('DELETE FROM decide_spend');
  const tracker = new BudgetTracker({ label: 'test', maxCostUsd: 1 });
  const req = request(...Array.from({ length: 40 }, (_, i) => `q${i}`));
  for (const q of req.questions) q.inputs!.c!.text = 'evidence '.repeat(1200);
  let calls = 0;
  __setDecideTransportForTests(async (_url, init) => {
    calls++;
    const answers = Object.fromEntries(Object.keys(JSON.parse(init.body as string).questions).map(id => [id, { type: 'noul', noul: 0.7 }]));
    return Response.json({ model: 'jev-1.13.0', usage: { input_tokens: 200, output_tokens: 5 }, answers });
  });
  const run = () => runDecide(req, { engine, config: { ...config, maxConcurrency: 1, backgroundConcurrency: 1 } });
  await expect(withBudgetTracker(tracker, () => withBackgroundChatPreflight(engine,
    () => [calls ? 'source-b' : 'source-a'], run))).rejects.toBeInstanceOf(BackgroundChatRefusedError);
  await flushDecideWrites();
  expect(calls).toBe(1);
  expect(tracker.snapshot().callsRecorded).toBe(1);
  expect(tracker.totalSpent).toBeGreaterThan(0);
  expect(await engine.executeRaw('SELECT input_tokens FROM decide_spend')).toEqual([{ input_tokens: 200 }]);
});

test('SQL and TypeScript agree on absent, literal booleans, nulls, strings and corrupt JSON shapes', async () => {
  const sql = backgroundChatPermittedSql('p.source_id');
  const cases = [
    '{}', '{"background_chat":true}', '{"background_chat":false}', '{"background_chat":null}',
    '{"background_chat":"true"}', '{"background_chat":"false"}', '{"background_chat":0}', '{"background_chat":{}}',
    '{"background_chat":[]}', '[]', '"str"', 'false', 'true', '0', 'null', '"{\\"background_chat\\":true}"', null,
  ];
  for (const json of cases) {
    const permitted = json === '{}' || json === '{"background_chat":true}';
    const state = evaluateBackgroundChatConfig(json === null ? null : JSON.parse(json));
    expect(state).toEqual(permitted ? { ok: true, state: 'on' }
      : { ok: false, reason: json === '{"background_chat":false}' ? 'background_chat_off' : 'invalid_source_config' });
    const rows = await engine.executeRaw(`WITH sources AS (SELECT 's' AS id, false AS archived, $1::text::jsonb AS config)
      SELECT ${sql} AS permitted FROM (SELECT 's' AS source_id) p`, [json]);
    expect(rows).toEqual([{ permitted }]);
  }
  expect(evaluateBackgroundChatConfig({ background_chat: undefined }).ok).toBe(false);
  expect(() => backgroundChatPermittedSql('p.id OR true')).toThrow();
  expect(() => backgroundChatPermittedSql('p.id;')).toThrow();
});

test('source incarnation constraints survive deduplication, even beside an unconstrained ref', async () => {
  const verdict = await checkBackgroundChatSource(engine, 'source-a');
  if (!verdict.permitted) throw new Error(verdict.reason);
  expect(verdict.incarnation).toBeTruthy();
  const pinned = { sourceId: 'source-a', expectedIncarnation: verdict.incarnation };
  expect(await checkBackgroundChatSources(engine, ['source-a', pinned, pinned])).toEqual({ permitted: ['source-a'], withheld: [] });
  const stale = { ...pinned, expectedIncarnation: 'expired' };
  expect(await checkBackgroundChatSources(engine, [pinned, stale, 'source-a'])).toEqual({ permitted: [],
    withheld: [{ permitted: false, reason: 'source_incarnation_mismatch', sourceId: 'source-a' }] });
  await expect(withBackgroundChatPreflight(engine, ['source-a', stale], send)).rejects.toMatchObject({ reason: 'source_incarnation_mismatch' });
});

test('only affirmative opt-outs are clean skips; malformed config and unavailable reads defer', async () => {
  await engine.executeRaw(`INSERT INTO sources (id, name, archived, config) VALUES
    ('archived', 'archived', true, '{}'), ('invalid', 'invalid', false, '[]')`);
  for (const [source, reason] of [
    ['missing', 'source_missing'], ['archived', 'source_archived'], ['source-b', 'background_chat_off'], ['invalid', 'invalid_source_config'],
  ] as const) {
    expect(await checkBackgroundChatSource(engine, source)).toMatchObject({ permitted: false, reason });
    expect(isExplicitBackgroundChatOptOut(reason)).toBe(source !== 'invalid');
  }
  expect(isExplicitBackgroundChatOptOut('source_incarnation_mismatch')).toBe(true);
  expect(isExplicitBackgroundChatOptOut('source_policy_lookup_failed')).toBe(false);
  const hint = invalidSourceConfigHint('invalid');
  expect(hint).toContain('gbrain doctor');
  expect(hint).toContain('source_config_shape');
  expect(hint).not.toMatch(/repair-jsonb|set-extract-atoms/);
  const list = await listPermittedBackgroundChatSources(engine);
  expect(list).toMatchObject({ ok: true, sourceIds: ['default', 'source-a'] });
  const failure = new Error('unavailable');
  const fail = async () => { throw failure; };
  const broken = { readSourceRow: fail, listActiveSourceConfigs: fail } as unknown as BrainEngine;
  expect(await checkBackgroundChatSource(broken, 'source-a')).toMatchObject({ reason: 'source_policy_lookup_failed' });
  expect(await listPermittedBackgroundChatSources(broken)).toEqual({ ok: false, error: 'unavailable' });
  await expect(withBackgroundChatPreflight(broken, ['source-a'], send)).rejects.toMatchObject({ lookupError: 'unavailable' });
  Object.assign(failure, { code: 'engine_capability_missing' });
  await expect(checkBackgroundChatSource(broken, 'source-a')).rejects.toBe(failure);
  await expect(listPermittedBackgroundChatSources(broken)).rejects.toBe(failure);
});

test('intersections never widen empty or denied scopes', () => {
  const permitted = ['source-a', 'default'];
  expect(intersectBackgroundChatScope({}, permitted)).toEqual({ empty: false, sourceIds: permitted });
  expect(intersectBackgroundChatScope({ sourceId: 'source-b' }, permitted)).toEqual({ empty: true, withheldIds: ['source-b'] });
  expect(intersectBackgroundChatScope({ sourceId: 'default', sourceIds: [] }, permitted)).toEqual({ empty: true, withheldIds: [] });
  expect(intersectBackgroundChatScope({ sourceIds: ['source-a', 'source-b'] }, permitted)).toEqual({ empty: false, sourceIds: ['source-a'] });
});

test('only verified non-brain inputs may start empty and dynamic sources are checked each turn', async () => {
  await expect(withBackgroundChatPreflight(engine, [], send)).rejects.toMatchObject({ reason: 'no_permitted_sources' });
  const sources = new Set<string>();
  await withBackgroundChatPreflight(engine, () => sources, async () => {
    expect(await send()).toBe('sent');
    sources.add('source-b');
    await expect(send()).rejects.toMatchObject({ reason: 'background_chat_off', sourceIds: ['source-b'] });
  }, { allowNonBrainOrigin: true });
});

test('scoped preflights compose, survive a replacement guard, and refuse before either spend or transport', async () => {
  const events: string[] = [];
  const refusal = new Error('refused');
  const run = () => withAIInvocationGuard(async () => {
    events.push('hold');
    return { settle: async () => {} };
  }, () => withAIInvocationPreflight(async () => { events.push('legacy'); }, async () => {
    expect(hasMeteredAIInvocationGuard()).toBe(true);
    return invokeAI(call, async () => { events.push('sent'); }, () => null);
  }));
  await expect(withScopedAIInvocationPreflight(async () => { events.push('outer'); },
    () => withScopedAIInvocationPreflight(async () => { events.push('inner'); throw refusal; }, run, { kinds: ['chat'] }),
    { kinds: ['chat'] })).rejects.toBe(refusal);
  expect(events).toEqual(['outer', 'inner']);
  expect(isAIInvocationPolicyError(refusal)).toBe(true);
  expect(hasAIInvocationGuardForKind('chat')).toBe(false);
});

test('chat policy leaves query caching and SDK defaults intact; legacy preflight still gates embeddings', async () => {
  const retries: Array<number | undefined> = [];
  __setEmbedTransportForTests((async ({ values, maxRetries }: { values: string[]; maxRetries?: number }) => {
    retries.push(maxRetries);
    return { embeddings: values.map(() => Array(1536).fill(0.1)) };
  }) as never);
  const legacy: string[] = [];
  await withBackgroundChatPreflight(engine, ['source-b'], async () => {
    expect(hasAIInvocationGuard()).toBe(false);
    expect(hasAIInvocationGuardForKind('embedding')).toBe(false);
    expect(hasScopedPreflightForKind('chat')).toBe(true);
    expect(hasScopedPreflightForKind('decide')).toBe(true);
    await embedQuery('example');
    await embedQuery('example');
    expect(retries).toEqual([undefined]);
    await withAIInvocationPreflight(async c => { legacy.push(c.kind); }, async () => {
      expect(hasMeteredAIInvocationGuard()).toBe(false);
      expect(hasAIInvocationGuardForKind('embedding')).toBe(true);
      await embedQuery('example');
      await embedQuery('example');
    });
  });
  expect(legacy).toEqual(['embedding', 'embedding']);
  expect(retries).toEqual([undefined, 0, 0]);
});

const generate = createGuardedGeneration(() => 100);

test('scoped retries stop at two, check policy per attempt and disable hidden SDK retries', async () => {
  let checks = 0;
  const attempts: number[] = [];
  const run = () => generate('test', async opts => {
    attempts.push(opts.maxRetries);
    throw Object.assign(new Error('temporary'), { statusCode: attempts.length === 1 ? 429 : 503 });
  }, {});
  await expect(withScopedAIInvocationPreflight(async () => { checks++; }, run, { kinds: ['chat'] })).rejects.toThrow('temporary');
  expect(checks).toBe(3);
  expect(attempts).toEqual([0, 0, 0]);
});

test('a revocation in backoff prevents the next provider attempt and preserves the earlier provider error', async () => {
  let calls = 0;
  await expect(withBackgroundChatPreflight(engine, () => [calls ? 'source-b' : 'source-a'], () =>
    generate('test', async () => {
      calls++;
      throw Object.assign(new Error('temporary-503'), { status: 503 });
    }, {}))).rejects.toThrow('temporary-503');
  expect(calls).toBe(1);
});

test('guardedGeneration disables retries when BudgetTracker is active and never retries a billed error with usage', async () => {
  const genWithTracker = createGuardedGeneration(() => 100, 'gateway.generate', () => true);
  let trackerCalls = 0;
  await expect(withBackgroundChatPreflight(engine, ['source-a'], () =>
    genWithTracker('test', async () => {
      trackerCalls++;
      throw Object.assign(new Error('rate-limited'), { status: 429 });
    }, {}))).rejects.toThrow('rate-limited');
  expect(trackerCalls).toBe(1);

  let billedCalls = 0;
  await expect(withBackgroundChatPreflight(engine, ['source-a'], () =>
    generate('test', async () => {
      billedCalls++;
      throw Object.assign(new Error('billed-503'), { status: 503, usage: { inputTokens: 120, outputTokens: 10 } });
    }, {}))).rejects.toThrow('billed-503');
  expect(billedCalls).toBe(1);
});

test('legacy-only and metered guards never enable outer retries', async () => {
  let calls = 0;
  const run = () => generate('test', async () => {
    calls++;
    throw Object.assign(new Error('temporary'), { status: 429 });
  }, {});
  await expect(withAIInvocationPreflight(async () => {}, run)).rejects.toThrow('temporary');
  await expect(withAIInvocationGuard(async () => ({ settle: async () => {} }),
    () => withBackgroundChatPreflight(engine, ['source-a'], run))).rejects.toThrow('temporary');
  expect(calls).toBe(2);
});

test('a refused CLI retry does not respawn and settles an already-admitted hold at zero', async () => {
  const saved = { ...claudeCliSpawnRetry };
  const settlements: Array<AIInvocationUsage | null> = [];
  let spawns = 0;
  claudeCliSpawnRetry.delaysMs = [1];
  claudeCliSpawnRetry.spawn = () => {
    spawns++;
    throw Object.assign(new Error('ENOEXEC: posix_spawn'), { code: 'ENOEXEC' });
  };
  try {
    const cli = new ClaudeCliLanguageModel('claude-sonnet-5-5');
    const run = () => invokeAI(call, () => cli.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }] }), () => null);
    await expect(withEnv({ GBRAIN_CLAUDE_CLI_USER_SETTINGS: '1' }, () =>
      withAIInvocationGuard(async () => ({ settle: async u => { settlements.push(u); } }),
        () => withBackgroundChatPreflight(engine, () => [spawns ? 'source-b' : 'source-a'], run)))).rejects.toBeInstanceOf(BackgroundChatRefusedError);
    expect(spawns).toBe(1);
    expect(settlements).toEqual([{ inputTokens: 0, outputTokens: 0 }]);
  } finally {
    Object.assign(claudeCliSpawnRetry, saved);
  }
});

test('gateway chat and expansion cannot expose blocked text to a guardrail', async () => {
  const classified: string[] = [];
  registerGuardrailProvider({ id: 'example', classify(input) { classified.push(input.content); } });
  try {
    await withBackgroundChatPreflight(engine, ['source-b'], async () => {
      await expect(chat({ messages: [{ role: 'user', content: 'sample' }] })).rejects.toBeInstanceOf(BackgroundChatRefusedError);
      await expect(expand('sample')).rejects.toBeInstanceOf(BackgroundChatRefusedError);
    });
    expect(classified).toEqual([]);
  } finally {
    unregisterGuardrailProvider('example');
  }
});

test('OCR releases its branded reservation on refusal', async () => {
  const tracker = new BudgetTracker({ label: 'test', maxCostUsd: 1 });
  const release = spyOn(tracker, 'release');
  await expect(withBudgetTracker(tracker, () => withBackgroundChatPreflight(engine, ['source-b'],
    () => generateOcrText(Buffer.from('sample'), 'image/png')))).rejects.toBeInstanceOf(BackgroundChatRefusedError);
  expect(release).toHaveBeenCalledTimes(1);
  expect(typeof release.mock.calls[0]?.[0]).toBe('string');
  expect(tracker.snapshot().callsRecorded).toBe(0);
});

test('a source revoked after chat cannot reach a tool input guardrail or tool handler', async () => {
  const events: string[] = [];
  let revoked = false;
  registerGuardrailProvider({ id: 'example', classify(input) { events.push(input.hook); } });
  __setChatTransportForTests(async () => {
    revoked = true;
    return {
      text: '', stopReason: 'tool_calls', model: 'openai:gpt-4o-mini', providerId: 'openai',
      blocks: [{ type: 'tool-call', toolCallId: 'id', toolName: 'lookup', input: { query: 'sample' } }],
      usage: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 0, cache_creation_tokens: 0 },
    };
  });
  try {
    await expect(withBackgroundChatPreflight(engine, () => [revoked ? 'source-b' : 'source-a'], () => toolLoop({
      initialMessages: [{ role: 'user', content: 'sample' }],
      tools: [{ name: 'lookup', description: 'lookup', inputSchema: { type: 'object' } }],
      toolHandlers: new Map([['lookup', { async execute() { events.push('tool'); } }]]),
      maxTurns: 1,
    }))).rejects.toBeInstanceOf(BackgroundChatRefusedError);
    expect(events).toEqual(['ai_gateway.chat']);
  } finally {
    __setChatTransportForTests(null);
    unregisterGuardrailProvider('example');
  }
});

test('meter refunds just the unsent estimate, ignores invalid amounts and audits the refund', () => {
  const dir = mkdtempSync(join(tmpdir(), 'budget-'));
  try {
    const auditPath = join(dir, 'meter.jsonl');
    const meter = new BudgetMeter({ phase: 'grade_takes', budgetUsd: 1, auditPath });
    const estimate = { modelId: 'anthropic:claude-sonnet-4-6', estimatedInputTokens: 100, maxOutputTokens: 800 };
    const first = meter.check(estimate);
    const second = meter.check(estimate);
    for (const value of [NaN, Infinity, -1, 0]) meter.refundCall(value, 'test', 'invalid');
    expect(meter.totalSpent).toBeCloseTo(first.estimatedCostUsd + second.estimatedCostUsd, 10);
    meter.refundCall(second.estimatedCostUsd, 'test', 'unsent');
    expect(meter.totalSpent).toBeCloseTo(first.estimatedCostUsd, 10);
    const records = readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(records).toHaveLength(3);
    expect(records[2]).toMatchObject({ event: 'refund', label: 'test', reason: 'unsent', estimated_cost_usd: second.estimatedCostUsd });
    meter.refundCall(1, 'test', 'unsent');
    expect(meter.totalSpent).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
