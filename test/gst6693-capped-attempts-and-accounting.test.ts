import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as gw from '../src/core/ai/gateway.ts';
import * as btMod from '../src/core/budget/budget-tracker.ts';
import * as dlMod from '../src/core/budget/daily-ledger.ts';
import * as pgliteMod from '../src/core/pglite-engine.ts';
import * as peopleSynthMod from '../src/core/people/synthesize.ts';
import * as probeRoutesMod from '../src/core/cycle/nightly-probe-routes.ts';
import * as cuMod from '../src/core/budget/chat-usage.ts';
import * as crMod from '../src/core/content-repair/llm.ts';
import * as frLlmMod from '../src/core/fence-repair/llm.ts';
import * as frTailMod from '../src/core/fence-repair/llm-tail.ts';
import * as frTiersMod from '../src/core/fence-repair/repair-tiers.ts';
import * as judgeRunnerMod from '../src/eval/shared/judge-runner.ts';
import * as judgeMod from '../src/eval/longmemeval/judge.ts';
import * as qaMod from '../src/eval/longmemeval/qa-accuracy.ts';
import * as emitMod from '../src/eval/longmemeval/emit.ts';
import * as cmCmdMod from '../src/commands/eval-cross-modal.ts';
import * as tqRunMod from '../src/core/takes-quality-eval/runner.ts';

type FakeStep =
  | { status: number; body: any; headers?: Record<string, string> }
  | { throwError: Error };

const ORIG_FETCH = globalThis.fetch;
let fetchQueue: FakeStep[] = [];
let fetchDefault: ((url: string, body: any, idx: number) => FakeStep) | null = null;
let fetchLog: Array<{ url: string; model?: string; status: number | 'throw'; hasResponseFormat?: boolean }> = [];

function setFakeFetch(steps: FakeStep[], fallback?: (url: string, body: any, idx: number) => FakeStep) {
  fetchQueue = [...steps];
  fetchDefault = fallback ?? null;
  fetchLog = [];
}

function anthropicOk(text: string, inputTokens: number, outputTokens: number, model = 'claude-haiku-5-5-20260101'): FakeStep {
  return {
    status: 200,
    body: {
      id: 'msg_fake', type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    },
  };
}

function openaiResponsesOk(text: string, inputTokens: number, outputTokens: number, model = 'gpt-6.3-astra-2026-06-01'): FakeStep {
  return {
    status: 200,
    body: {
      id: 'resp_fake', object: 'response', created_at: Math.floor(Date.UTC(2026, 0, 1) / 1000), status: 'completed', model,
      output: [{ id: 'm1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
      usage: { input_tokens: inputTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: outputTokens, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: inputTokens + outputTokens },
    },
  };
}

function openaiCompatOk(text: string, inputTokens: number, outputTokens: number, model = 'llama3'): FakeStep {
  return {
    status: 200,
    body: {
      id: 'cmpl_fake', object: 'chat.completion', created: Math.floor(Date.UTC(2026, 0, 1) / 1000), model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
    },
  };
}

function httpErr(status: number, message = 'synthetic provider failure'): FakeStep {
  return { status, headers: { 'retry-after': '0' }, body: { error: { type: 'server_error', message } } };
}

function installOfflineGateway() {
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (!url.startsWith('http://fake-offline.invalid/')) throw new Error('BLOCKED_NON_OFFLINE_URL: ' + url);
    if (url.endsWith('/models')) {
      return new Response(JSON.stringify({ object: 'list', data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-unpriced-2099' }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    let body: any = null;
    try { body = typeof init?.body === 'string' ? JSON.parse(init.body) : null; } catch {}
    const idx = fetchLog.length;
    const step = fetchQueue.length > 0 ? fetchQueue.shift()! : (fetchDefault ? fetchDefault(url, body, idx) : httpErr(500, 'unexpected'));
    if ('throwError' in step) {
      fetchLog.push({ url, model: body?.model, status: 'throw', hasResponseFormat: Boolean(body?.response_format) });
      throw step.throwError;
    }
    fetchLog.push({ url, model: body?.model, status: step.status, hasResponseFormat: Boolean(body?.response_format) });
    return new Response(JSON.stringify(step.body), {
      status: step.status, headers: { 'content-type': 'application/json', ...(step.headers ?? {}) },
    });
  }) as any;

  gw.resetGateway();
  gw.__setChatTransportForTests(null);
  gw.__setGenerateTextTransportForTests(null);
  gw.configureGateway({
    env: {
      OPENAI_API_KEY: '[redacted]',
      ANTHROPIC_API_KEY: '[redacted]',
      OPENAI_BASE_URL: 'http://fake-offline.invalid/openai/v1',
      ANTHROPIC_BASE_URL: 'http://fake-offline.invalid/anthropic/v1',
      OPENROUTER_API_KEY: '[redacted]',
      LITELLM_API_KEY: '[redacted]',
    },
    base_urls: {
      ollama: 'http://fake-offline.invalid/ollama/v1',
      'llama-server': 'http://fake-offline.invalid/llama-server/v1',
      openrouter: 'http://fake-offline.invalid/openrouter/v1',
      litellm: 'http://fake-offline.invalid/litellm/v1',
    },
    chat_model: 'openai:gpt-6.3-astra',
  } as any);
}

function makeInMemDailyLedger() {
  let committed = 0, reserved = 0, seq = 0;
  const rows = new Map<string, { estimate: number; status: string; actual?: number }>();
  return {
    async reserve(estimateUsd: number, opts: { capUsd: number }) {
      if (committed + reserved + estimateUsd > opts.capUsd + 1e-9) {
        return { ok: false, reason: 'budget_exhausted', day: '2026-12-12', estimateUsd, capUsd: opts.capUsd, committedUsd: committed, reservedUsd: reserved, resetsAt: '2026-12-13T00:00:00Z' };
      }
      const id = 'res-' + (++seq);
      reserved += estimateUsd;
      rows.set(id, { estimate: estimateUsd, status: 'held' });
      // expiry-clock-ok: in-memory mock ledger stub, never compared to wall clock
      return { ok: true, reservation: { id, day: '2026-12-12', estimateUsd, expiresAt: '2026-12-12T23:59:59Z' } };
    },
    async dispatch(id: string) {
      const r = rows.get(id);
      if (!r || r.status !== 'held') return false;
      r.status = 'dispatched';
      return true;
    },
    async settle(id: string, actualUsd: number) {
      const r = rows.get(id);
      if (!r) return { settled: false, reason: 'unknown_reservation' };
      reserved = Math.max(0, reserved - r.estimate);
      committed += actualUsd;
      r.status = actualUsd > r.estimate ? 'overrun' : 'settled';
      r.actual = actualUsd;
      return { settled: true, day: '2026-12-12', actualUsd, overrunUsd: Math.max(0, actualUsd - r.estimate), prior: 'dispatched' };
    },
    async release(id: string) {
      const r = rows.get(id);
      if (!r || r.status !== 'held') return false;
      reserved = Math.max(0, reserved - r.estimate);
      r.status = 'released';
      return true;
    },
    async reclaimExpired() { return { released: 0, settledUncertain: 0 }; },
    async readDay() { return { day: '2026-12-12', reservedUsd: reserved, committedUsd: committed, capUsd: null }; },
    committed: () => committed,
    reservations: () => seq,
  } as any;
}

function makeInMemAttemptStore() {
  return {
    async claim() { return { ok: true, claim: { id: 'c1', calls: 0 } }; },
    async dispatched(claim: any) { return { ok: true, claim: { ...claim, calls: claim.calls + 1 } }; },
    async settled(claim: any) { return { ok: true, claim }; },
    async transient() {},
    async reject() {},
  } as any;
}

const VALID_CM_JSON = JSON.stringify({
  scores: { CORRECTNESS: { score: 9, feedback: 'ok' }, DIRECTNESS: { score: 9, feedback: 'ok' } },
  overall: 9, improvements: ['1. a'],
});

const VALID_TQ_JSON = JSON.stringify({
  scores: {
    accuracy: { score: 8, feedback: 'ok' },
    attribution: { score: 8, feedback: 'ok' },
    weight_calibration: { score: 8, feedback: 'ok' },
    kind_classification: { score: 8, feedback: 'ok' },
    signal_density: { score: 8, feedback: 'ok' },
  },
  overall: 8, improvements: ['1. a'],
});

beforeEach(() => { installOfflineGateway(); });
afterEach(() => {
  gw.__setChatTransportForTests(null);
  gw.__setGenerateTextTransportForTests(null);
  gw.resetGateway();
  globalThis.fetch = ORIG_FETCH;
});

describe('GST-6693 Surface A1 — cross-modal batch unpriced paid vs local $0 vs overrides', () => {
  test('refuses all-unpriced and mixed paid/local/router batches under --max-usd 0 and positive --max-usd without --yes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gst6693-a1-'));
    try {
      const batchPath = join(dir, 'batch.jsonl');
      writeFileSync(batchPath, JSON.stringify({ question_id: 'q1', question: 'What tea?', hypothesis: 'Mint tea.', answer: 'Mint' }) + '\n');

      const cases: Array<{ name: string; slots: [string, string, string]; maxUsd: string }> = [
        { name: 'all-unpriced-zero', slots: ['openai:gpt-unpriced-2099', 'openai:gpt-unpriced-2099', 'openai:gpt-unpriced-2099'], maxUsd: '0' },
        { name: 'mixed-local-unpriced-zero', slots: ['ollama:llama3', 'openai:gpt-unpriced-2099', 'ollama:llama3'], maxUsd: '0' },
        { name: 'mixed-priced-unpriced-pos', slots: ['anthropic:claude-haiku-5-5', 'openai:gpt-unpriced-2099', 'anthropic:claude-haiku-5-5'], maxUsd: '100' },
        { name: 'router-litellm-ollama-zero', slots: ['litellm:ollama/llama3', 'ollama:llama3', 'ollama:llama3'], maxUsd: '0' },
        { name: 'router-openrouter-ollama-zero', slots: ['openrouter:ollama/llama3', 'ollama:llama3', 'ollama:llama3'], maxUsd: '0' },
      ];

      for (const c of cases) {
        setFakeFetch([], () => openaiCompatOk(VALID_CM_JSON, 100, 50));
        const exit = await cmCmdMod.runEvalCrossModal([
          '--batch', batchPath, '--output', join(dir, c.name + '.json'),
          '--limit', '1', '--cycles', '1', '--max-tokens', '1000', '--max-usd', c.maxUsd,
          '--dimensions', 'CORRECTNESS,DIRECTNESS',
          '--slot-a-model', c.slots[0], '--slot-b-model', c.slots[1], '--slot-c-model', c.slots[2],
        ], { useConfiguredGateway: true });
        expect(exit, c.name).toBe(1);
        expect(fetchLog.length, c.name).toBe(0);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('allows truly local $0 (ollama, llama-server) and explicit $0 override under --max-usd 0 incl correction retries without --yes, and preserves documented --yes bypass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gst6693-a1-ok-'));
    try {
      const batchPath = join(dir, 'batch.jsonl');
      writeFileSync(batchPath, JSON.stringify({ question_id: 'q1', question: 'What tea?', hypothesis: 'Mint tea.', answer: 'Mint' }) + '\n');

      // 1. Truly local ollama under --max-usd 0 with 1 parse failure -> baseline (3) + 1 correction retry (1) = 4 HTTP calls!
      let callN = 0;
      setFakeFetch([], () => {
        callN++;
        return openaiCompatOk(callN === 2 ? JSON.stringify({ scores: 10, improvements: [] }) : VALID_CM_JSON, 100, 50, 'llama3');
      });
      const exitLocal = await cmCmdMod.runEvalCrossModal([
        '--batch', batchPath, '--output', join(dir, 'local.json'),
        '--limit', '1', '--cycles', '1', '--max-tokens', '1000', '--max-usd', '0',
        '--dimensions', 'CORRECTNESS,DIRECTNESS',
        '--slot-a-model', 'ollama:llama3', '--slot-b-model', 'llama-server:local-7b', '--slot-c-model', 'ollama:llama3',
      ], { useConfiguredGateway: true });
      expect(exitLocal).toBe(0);
      expect(fetchLog.length).toBe(4);

      // 2. Explicit $0 override under --max-usd 0 without --yes -> 4 HTTP calls
      callN = 0;
      setFakeFetch([], () => {
        callN++;
        return openaiResponsesOk(callN === 2 ? JSON.stringify({ scores: 10, improvements: [] }) : VALID_CM_JSON, 100, 50, 'gpt-unpriced-2099');
      });
      const exitOverride = await cmCmdMod.runEvalCrossModal([
        '--batch', batchPath, '--output', join(dir, 'override.json'),
        '--limit', '1', '--cycles', '1', '--max-tokens', '1000', '--max-usd', '0',
        '--dimensions', 'CORRECTNESS,DIRECTNESS',
        '--slot-a-model', 'openai:gpt-unpriced-2099', '--slot-b-model', 'openai:gpt-unpriced-2099', '--slot-c-model', 'openai:gpt-unpriced-2099',
      ], { useConfiguredGateway: true, pricingOverrides: { 'openai:gpt-unpriced-2099': { input: 0, output: 0 } } });
      expect(exitOverride).toBe(0);
      expect(fetchLog.length).toBe(4);

      // 2b. Lazy pricingOverridesLoader (CLI path reading saved gbrain pricing set rates from brain)
      let disconnected = false;
      setFakeFetch([openaiResponsesOk(VALID_CM_JSON, 100, 50, 'gpt-unpriced-2099'), openaiResponsesOk(VALID_CM_JSON, 100, 50, 'gpt-unpriced-2099'), openaiResponsesOk(VALID_CM_JSON, 100, 50, 'gpt-unpriced-2099')]);
      const exitLoader = await cmCmdMod.runEvalCrossModal([
        '--batch', batchPath, '--output', join(dir, 'loader.json'),
        '--limit', '1', '--cycles', '1', '--max-tokens', '1000', '--max-usd', '0',
        '--dimensions', 'CORRECTNESS,DIRECTNESS',
        '--slot-a-model', 'openai:gpt-unpriced-2099', '--slot-b-model', 'openai:gpt-unpriced-2099', '--slot-c-model', 'openai:gpt-unpriced-2099',
      ], {
        useConfiguredGateway: true,
        pricingOverridesLoader: () => (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => ({
          async getConfig(k: string) {
            return k === 'pricing.overrides'
              ? JSON.stringify({ 'openai:gpt-unpriced-2099': { input: 0, output: 0, source: 'https://example.invalid' } })
              : null;
          },
          async disconnect() { disconnected = true; },
        })),
      } as any);
      expect(exitLoader).toBe(0);
      expect(disconnected).toBe(true);
      expect(fetchLog.length).toBe(3);

      // 3. Documented --yes bypass preserves unpriced batch run
      callN = 0;
      setFakeFetch([], () => {
        callN++;
        return openaiResponsesOk(callN === 2 ? JSON.stringify({ scores: 10, improvements: [] }) : VALID_CM_JSON, 100, 50, 'gpt-unpriced-2099');
      });
      const exitYes = await cmCmdMod.runEvalCrossModal([
        '--batch', batchPath, '--output', join(dir, 'yes.json'),
        '--limit', '1', '--cycles', '1', '--max-tokens', '1000', '--max-usd', '0', '--yes',
        '--dimensions', 'CORRECTNESS,DIRECTNESS',
        '--slot-a-model', 'openai:gpt-unpriced-2099', '--slot-b-model', 'openai:gpt-unpriced-2099', '--slot-c-model', 'openai:gpt-unpriced-2099',
      ], { useConfiguredGateway: true });
      expect(exitYes).toBe(0);
      expect(fetchLog.length).toBe(4);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('GST-6693 Surface C2 — real SDK fake HTTP: 1 dispatch per capped reservation, uncapped defaults preserved', () => {
  test('BudgetTracker with active cap resends only a refused request inside its one reservation and suppresses unreserved schemaless retry; uncapped gateway.chat keeps SDK retries', async () => {
    // Uncapped control -> retains SDK default 3 HTTP dispatches
    setFakeFetch([httpErr(503), httpErr(503), anthropicOk('uncapped-ok', 200, 20)]);
    const uncapped = await gw.chat({ model: 'anthropic:claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }], maxTokens: 32, allowFallback: false });
    expect(uncapped.text).toBe('uncapped-ok');
    expect(fetchLog.length).toBe(3);

    // Capped BudgetTracker: a 503 was refused unbilled, so it is sent again under the same reservation (#13159)
    const refused = new btMod.BudgetTracker({ label: 'cap-refused', maxCostUsd: 0.001, capSource: 'user' });
    setFakeFetch([httpErr(503), httpErr(503), anthropicOk('capped-ok', 200, 20)]);
    const capped = await gw.withBudgetTracker(refused, () =>
      gw.chat({ model: 'anthropic:claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }], maxTokens: 1000, allowFallback: false }));
    expect(capped.text).toBe('capped-ok');
    expect(fetchLog.length).toBe(3);
    expect(refused.snapshot().callsRecorded).toBe(1);

    // A failure that may have billed -> strictly 1 HTTP dispatch!
    const tracker = new btMod.BudgetTracker({ label: 'cap-1', maxCostUsd: 0.001, capSource: 'user' });
    setFakeFetch([httpErr(500), httpErr(500), anthropicOk('should-not-dispatch', 200, 20)]);
    await expect(gw.withBudgetTracker(tracker, () =>
      gw.chat({ model: 'anthropic:claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }], maxTokens: 1000, allowFallback: false }),
    )).rejects.toThrow();
    expect(fetchLog.length).toBe(1);

    // Schemaless retry suppressed under capped BudgetTracker (1 HTTP dispatch, caches rejected recipe for next admitted call)
    const trackerSchema = new btMod.BudgetTracker({ label: 'cap-schema', maxCostUsd: 0.01, capSource: 'user' });
    setFakeFetch([
      { status: 400, body: { error: { message: 'Invalid parameter: response_format json_schema is not supported' } } },
      openaiCompatOk('{"ok":true}', 100, 10, 'llama3'),
    ]);
    await expect(gw.withBudgetTracker(trackerSchema, () =>
      gw.chat({
        model: 'ollama:llama3', messages: [{ role: 'user', content: 'hi' }], maxTokens: 32, allowFallback: false,
        responseSchema: { name: 'test_schema', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
      }),
    )).rejects.toThrow();
    expect(fetchLog.length).toBe(1);
    expect(fetchLog[0]!.hasResponseFormat).toBe(true);

    // Second separately admitted call now omits response_format and succeeds in 1 HTTP call
    const second = await gw.withBudgetTracker(trackerSchema, () =>
      gw.chat({
        model: 'ollama:llama3', messages: [{ role: 'user', content: 'hi' }], maxTokens: 32, allowFallback: false,
        responseSchema: { name: 'test_schema', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
      }),
    );
    expect(second.text).toBe('{"ok":true}');
    expect(fetchLog.length).toBe(2);
    expect(fetchLog[1]!.hasResponseFormat).toBe(false);
  });

  test('capped judgeRow, callJudgment, takes-quality, and cross-modal batch dispatch exactly 1 HTTP call per reservation on retry-then-success; judgeRow 429 stays <=3 (not 9); uncapped judgeRow retains SDK retries', async () => {
    const Q = { question_id: 'q1', question_type: 'single-session-user', question: 'Sky color?', answer: 'Blue', hypothesis: 'Blue.' };

    // 1. Capped judgeRow on [503, 503, 200] -> 1 HTTP dispatch (not 3)
    const proj = judgeRunnerMod.estimateJudgeCallUsd('openai:gpt-6.3-astra', 150, judgeMod.judgeOutputCap('openai:gpt-6.3-astra'))!;
    const l503 = new judgeRunnerMod.BudgetLedger(Number((proj * 1.3).toFixed(6)), proj);
    setFakeFetch([httpErr(503), httpErr(503), openaiResponsesOk('yes', 150, 4)]);
    const r503 = await judgeMod.judgeRow(Q, { client: gw.chat, model: 'openai:gpt-6.3-astra', ledger: l503, configHashFor: () => 'h', retries: 2, backoffMs: 0, sleep: async () => {} });
    expect(fetchLog.length).toBe(1);
    expect(r503.judge_error).toBe('provider_error');

    // 2. Capped judgeRow on all-429 with retries: 2 -> at most 3 HTTP dispatches (1 per outer attempt, not 9!)
    const l429 = new judgeRunnerMod.BudgetLedger(1.0, proj);
    setFakeFetch([], () => httpErr(429, 'rate limit'));
    const r429 = await judgeMod.judgeRow(Q, { client: gw.chat, model: 'openai:gpt-6.3-astra', ledger: l429, configHashFor: () => 'h', retries: 2, backoffMs: 0, sleep: async () => {} });
    expect(fetchLog.length).toBe(3);
    expect(r429.judge_attempts).toBe(3);

    // 3. Uncapped judgeRow (maxUsd: null) -> preserves SDK default retry-then-success (3 HTTP dispatches)
    const lOpen = new judgeRunnerMod.BudgetLedger(null, null);
    setFakeFetch([httpErr(503), httpErr(503), openaiResponsesOk('yes', 150, 4)]);
    const rOpen = await judgeMod.judgeRow(Q, { client: gw.chat, model: 'openai:gpt-6.3-astra', ledger: lOpen, configHashFor: () => 'h', retries: 2, backoffMs: 0, sleep: async () => {} });
    expect(fetchLog.length).toBe(3);
    expect(rOpen.judge_correct).toBe(true);

    // 4. callJudgment (daily ledger) -> 1 HTTP dispatch on [503, 503, 200]
    const jInput = {
      held: { slug: 'a', path: 'a.md', type: 'note', frontmatter: {}, headings: ['H1'], head_lines: ['hello'], mentions: [] },
      named: { slug: 'b', path: 'b.md', type: 'note', frontmatter: {}, headings: ['H2'], head_lines: ['world'], mentions: [] },
      reason: 'duplicate_slug',
    } as any;
    const dl = makeInMemDailyLedger();
    setFakeFetch([httpErr(503), httpErr(503), anthropicOk(JSON.stringify({ action: 'needs_human' }), 200, 30)]);
    const jRes = await crMod.callJudgment({} as any, 'anthropic:claude-haiku-5-5', jInput, {
      sourceId: 's1', incarnation: 'inc1', path: 'a.md',
      memo: { heldSha256: 'h1', namedSha256: 'h2', heldPageId: 1, namedPageId: 2 },
      capSource: 'user', perPageUsd: 0.01, perDayUsd: 0.01, timeoutMs: 5000,
      ledger: dl, store: makeInMemAttemptStore(),
    });
    expect(jRes.ok).toBe(false);
    expect(fetchLog.length).toBe(1);

    // 5. takes-quality capped (2 slots) on [503, 503, 200] x 2 -> 2 HTTP dispatches (not 6!)
    const fakeEngine = {
      async executeRaw() { return [{ claim: 'Claim A', kind: 'take', holder: 'alice-example', weight: 1, since_date: '2026-01-01', source: 'notes', page_slug: 'p1' }]; },
      async getConfig() { return null; },
    } as any;
    setFakeFetch([httpErr(503), httpErr(503), anthropicOk(VALID_TQ_JSON, 200, 50), anthropicOk(VALID_TQ_JSON, 200, 50)]);
    await tqRunMod.runEval(fakeEngine, { models: ['anthropic:claude-haiku-5-5', 'anthropic:claude-haiku-5-5'], cycles: 1, budgetUsd: 0.005, limit: 1 });
    expect(fetchLog.length).toBe(2);

    // 6. cross-modal capped batch (3 Haiku slots, 0 retry headroom) on [503...] -> 3 HTTP dispatches (not 9!)
    const dir = mkdtempSync(join(tmpdir(), 'gst6693-c2-cm-'));
    try {
      const batchPath = join(dir, 'batch.jsonl');
      writeFileSync(batchPath, JSON.stringify({ question_id: 'q1', question: 'What tea?', hypothesis: 'Mint tea.', answer: 'Mint' }) + '\n');
      setFakeFetch([httpErr(503), httpErr(503), httpErr(503), anthropicOk(VALID_CM_JSON, 100, 50), anthropicOk(VALID_CM_JSON, 100, 50), anthropicOk(VALID_CM_JSON, 100, 50)]);
      await cmCmdMod.runEvalCrossModal([
        '--batch', batchPath, '--output', join(dir, 'sum.json'),
        '--limit', '1', '--cycles', '1', '--max-tokens', '1000', '--max-usd', '0.003',
        '--dimensions', 'CORRECTNESS,DIRECTNESS',
        '--slot-a-model', 'anthropic:claude-haiku-5-5', '--slot-b-model', 'anthropic:claude-haiku-5-5', '--slot-c-model', 'anthropic:claude-haiku-5-5',
      ], { useConfiguredGateway: true });
      expect(fetchLog.length).toBe(3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('GST-6693 Surface C2 — failure usage survival across all 4 daily-ledger callers & chat-usage hardening', () => {
  test('askJudgment, callTier3, callTailClassifier, and meteredCall preserve $4.86 full, partial 300k, and 2x150k RetryError usage, without freeing on usage-free 400/429', async () => {
    const fullAstraErr = () => Object.assign(new Error('503 raw-secret-body-xyz'), { status: 503, usage: { input_tokens: 300_000, output_tokens: 1_000 } });
    const partialAstraErr = () => Object.assign(new Error('503 partial'), { status: 503, usage: { input_tokens: 300_000 } });
    const child150k = Object.assign(new Error('503 child'), { status: 503, usage: { input_tokens: 150_000, output_tokens: 0 } });
    const dupRetryErr = () => {
      const e: any = Object.assign(new Error('RetryError dup'), {
        name: 'AI_RetryError', [Symbol.for('vercel.ai.error.AI_RetryError')]: true,
        errors: [child150k],
        cause: child150k,
      });
      e.lastError = child150k;
      return e;
    };
    const distinctRetry2x150k = () => {
      const a = Object.assign(new Error('503 a'), { status: 503, usage: { input_tokens: 150_000, output_tokens: 0 } });
      const b = Object.assign(new Error('503 b'), { status: 503, usage: { input_tokens: 150_000, output_tokens: 0 } });
      const e: any = Object.assign(new Error('RetryError 2x150k'), {
        name: 'AI_RetryError', [Symbol.for('vercel.ai.error.AI_RetryError')]: true, errors: [a, b],
      });
      e.lastError = b;
      return e;
    };
    const unbilled400 = () => Object.assign(new Error('400 bad request'), { status: 400 });
    const unbilled429 = () => Object.assign(new Error('429 rate limited'), { status: 429 });

    // 1. callJudgment (askJudgment)
    const jInput = {
      held: { slug: 'a', path: 'a.md', type: 'note', frontmatter: {}, headings: ['H1'], head_lines: ['hello'], mentions: [] },
      named: { slug: 'b', path: 'b.md', type: 'note', frontmatter: {}, headings: ['H2'], head_lines: ['world'], mentions: [] },
      reason: 'duplicate_slug',
    } as any;
    const jEst = (crMod.judgmentEstimate(jInput, { model: 'openai:gpt-6.3-astra', capSource: 'user' }) as any).usd;

    const runJudg = async (err: Error) => {
      gw.__setChatTransportForTests(async () => { throw err; });
      const ledger = makeInMemDailyLedger();
      const res = await crMod.callJudgment({} as any, 'openai:gpt-6.3-astra', jInput, {
        sourceId: 's1', incarnation: 'inc1', path: 'a.md',
        memo: { heldSha256: 'h1', namedSha256: 'h2', heldPageId: 1, namedPageId: 2 },
        capSource: 'user', perPageUsd: 10, perDayUsd: 10, timeoutMs: 5000,
        ledger, store: makeInMemAttemptStore(),
      });
      gw.__setChatTransportForTests(null);
      return { res, committed: ledger.committed() };
    };

    const jFull = await runJudg(fullAstraErr());
    expect(jFull.committed).toBeCloseTo(4.86, 4);
    expect(JSON.stringify(jFull.res)).not.toContain('raw-secret-body-xyz');

    const jPartial = await runJudg(partialAstraErr());
    expect(jPartial.committed).toBeGreaterThanOrEqual(4.8);

    const j2x150 = await runJudg(distinctRetry2x150k());
    expect(j2x150.committed).toBeCloseTo(2.4, 4); // per-attempt short tier $1.20 x 2 = $2.40!

    const jDup = await runJudg(dupRetryErr());
    expect(jDup.committed).toBeCloseTo(1.2, 4); // lastError/cause aliasing -> 1x $1.20, not 2x!

    // C2: do NOT newly free on HTTP 400 / 429 alone!
    const j400 = await runJudg(unbilled400());
    expect(j400.committed).toBeCloseTo(jEst, 4);
    const j429 = await runJudg(unbilled429());
    expect(j429.committed).toBeCloseTo(jEst, 4);

    // 2. callTailClassifier (runTier3 tail branch)
    const tailReq = {
      kind: 'facts', section: 'body', pageVisibility: 'private',
      begin: '<!-- gbrain:facts:begin -->', header: '| # | Claim |',
      rows: ['| 1 | alpha |'], tail: ['trailing | prose'], lastRowLine: 3,
    } as any;
    const tailBudget = frTailMod.tailTokenBudget(tailReq, 'openai:gpt-6.3-astra');
    const tailEst = (dlMod.estimateChatCallUsd({ model: 'openai:gpt-6.3-astra', inputTokens: tailBudget.inputTokens, maxOutputTokens: tailBudget.maxOutputTokens, capSource: 'user' }) as any).quote.usd;

    const runTail = async (err: Error) => {
      gw.__setChatTransportForTests(async () => { throw err; });
      const ledger = makeInMemDailyLedger();
      const res = await frTiersMod.runTier3(
        { sourceId: 's1', slug: 'p1', path: 'p1.md', before: 'sha1', page: { compiled_truth: '', timeline: '' } } as any,
        { status: 'llm', base: { compiled_truth: '', timeline: '' }, fixes: [], residual: [], requests: [], tails: [tailReq], ctx: { pageVisibility: 'private' } } as any,
        'inc1',
        { ledger, store: makeInMemAttemptStore(), model: 'openai:gpt-6.3-astra', capSource: 'user', perPageUsd: 10, perDayUsd: 10, timeoutMs: 5000, now: () => new Date() },
      );
      gw.__setChatTransportForTests(null);
      return { res, committed: ledger.committed() };
    };

    const tFull = await runTail(fullAstraErr());
    expect(tFull.committed).toBeCloseTo(4.86, 4);
    expect(JSON.stringify(tFull.res)).not.toContain('raw-secret-body-xyz');
    const t400 = await runTail(unbilled400());
    expect(t400.committed).toBeCloseTo(tailEst, 4);

    // 3. callTier3 (runTier3 table branch)
    const tableReq = {
      kind: 'facts', section: 'body', layout: 'narrow', pageVisibility: 'private',
      header: '| # | Claim |', rows: [{ occurrence: 0, text: '| 1 | broken' }],
      issues: [{ reason: 'missing_column', rows: [1] }],
    } as any;
    const tableBudget = frLlmMod.tier3TokenBudget(tableReq, 'openai:gpt-6.3-astra');
    const tableEst = (dlMod.estimateChatCallUsd({ model: 'openai:gpt-6.3-astra', inputTokens: tableBudget.inputTokens, maxOutputTokens: tableBudget.maxOutputTokens, capSource: 'user' }) as any).quote.usd;
    gw.__setChatTransportForTests(async () => { throw fullAstraErr(); });
    const lTable = makeInMemDailyLedger();
    await frTiersMod.runTier3(
      { sourceId: 's1', slug: 'p1', path: 'p1.md', before: 'sha1', page: { compiled_truth: '', timeline: '' } } as any,
      { status: 'llm', base: { compiled_truth: '', timeline: '' }, fixes: [], residual: [], requests: [tableReq], tails: [], ctx: { pageVisibility: 'private' } } as any,
      'inc1',
      { ledger: lTable, store: makeInMemAttemptStore(), model: 'openai:gpt-6.3-astra', capSource: 'user', perPageUsd: 10, perDayUsd: 10, timeoutMs: 5000, now: () => new Date() },
    );
    expect(lTable.committed()).toBeCloseTo(4.86, 4);
    gw.__setChatTransportForTests(async () => { throw unbilled400(); });
    const lTable400 = makeInMemDailyLedger();
    await frTiersMod.runTier3(
      { sourceId: 's1', slug: 'p1', path: 'p1.md', before: 'sha1', page: { compiled_truth: '', timeline: '' } } as any,
      { status: 'llm', base: { compiled_truth: '', timeline: '' }, fixes: [], residual: [], requests: [tableReq], tails: [], ctx: { pageVisibility: 'private' } } as any,
      'inc1',
      { ledger: lTable400, store: makeInMemAttemptStore(), model: 'openai:gpt-6.3-astra', capSource: 'user', perPageUsd: 10, perDayUsd: 10, timeoutMs: 5000, now: () => new Date() },
    );
    expect(lTable400.committed()).toBeCloseTo(tableEst, 4);
    gw.__setChatTransportForTests(null);

    // 4. chat-usage.ts raw object whitelisting (no secret/extra field passthrough)
    const poisoned = Object.assign(new Error('poison'), {
      usage: { input_tokens: 500, output_tokens: 10, cache_read_tokens: 0, secretLeak: 'sk-poison-value' },
    });
    const extracted = cuMod.extractChatUsageFromError(poisoned) as any;
    expect(extracted?.input_tokens).toBe(500);
    expect(extracted?.secretLeak).toBeUndefined();
  });
});

describe('GST-6693 Surface B1 — judge & QA unknown-bill reporting + backfill/dedupe without double counting', () => {
  test('usage-less 503 and timeout-then-success expose optional nonzero unknown attempts/holds without breaking numeric known spend or clean/historical rows', async () => {
    const bigPrompt = 'x'.repeat(1_200_000);
    const Q1 = { question_id: 'q-503', question_type: 'single-session-user', question: bigPrompt, answer: 'Blue', hypothesis: 'Blue.' };
    const Q2 = { question_id: 'q-tts', question_type: 'single-session-user', question: bigPrompt, answer: 'Blue', hypothesis: 'Blue.' };
    const Q3 = { question_id: 'q-clean', question_type: 'single-session-user', question: 'Tea?', answer: 'Mint', hypothesis: 'Mint.' };

    // 1. Usage-less 503
    const l503 = new judgeRunnerMod.BudgetLedger(20, 4.8);
    const r503 = await judgeMod.judgeRow(Q1, {
      client: async () => { throw Object.assign(new Error('503 outage'), { status: 503 }); },
      model: 'openai:gpt-6.3-astra', ledger: l503, configHashFor: () => 'h1', retries: 2, backoffMs: 0, sleep: async () => {},
    });
    expect(r503.judge_cost_usd).toBe(0);
    expect((r503 as any).judge_unknown_attempts).toBe(1);
    expect((r503 as any).judge_unknown_hold_usd).toBeGreaterThan(4.8);
    expect((l503.snapshot() as any).unknown_attempts).toBe(1);
    expect((l503.snapshot() as any).unknown_hold_usd).toBeGreaterThan(4.8);

    // 2. Timeout-then-success (known $4.86 + unknown hold > $4.80)
    const lTts = new judgeRunnerMod.BudgetLedger(20, 4.8);
    let n = 0;
    const rTts = await judgeMod.judgeRow(Q2, {
      client: async () => {
        n++;
        if (n === 1) throw Object.assign(new Error('Request timed out'), { name: 'TimeoutError' });
        return { text: 'yes', model: 'openai:gpt-6.3-astra', responseModel: 'gpt-6.3-astra', stopReason: 'end', usage: { input_tokens: 300_000, output_tokens: 1_000, cache_read_tokens: 0, cache_creation_tokens: 0 } } as any;
      },
      model: 'openai:gpt-6.3-astra', ledger: lTts, configHashFor: () => 'h1', retries: 2, backoffMs: 0, sleep: async () => {},
    });
    expect(rTts.judge_correct).toBe(true);
    expect(rTts.judge_cost_usd).toBeCloseTo(4.86, 4);
    expect((rTts as any).judge_unknown_attempts).toBe(1);
    expect((rTts as any).judge_unknown_hold_usd).toBeGreaterThan(4.8);

    // 3. Clean verdict row omits optional unknown fields completely
    const lClean = new judgeRunnerMod.BudgetLedger(20, 0.01);
    const rClean = await judgeMod.judgeRow(Q3, {
      client: async () => ({ text: 'yes', model: 'openai:gpt-6.3-astra', responseModel: 'gpt-6.3-astra', stopReason: 'end', usage: { input_tokens: 100, output_tokens: 4, cache_read_tokens: 0, cache_creation_tokens: 0 } } as any),
      model: 'openai:gpt-6.3-astra', ledger: lClean, configHashFor: () => 'h1', retries: 2, backoffMs: 0, sleep: async () => {},
    });
    expect('judge_unknown_attempts' in rClean).toBe(false);
    expect('judge_unknown_hold_usd' in rClean).toBe(false);
    expect('unknown_attempts' in lClean.snapshot()).toBe(false);
    expect('unknown_hold_usd' in lClean.snapshot()).toBe(false);

    // 4. QA aggregation + backfill/dedupe without double counting
    const qaDup = qaMod.buildQaAccuracy([
      { ...Q1, ...r503 },
      { ...Q1, ...r503 }, // duplicate uncompacted row -> must NOT double count!
      { ...Q2, ...rTts },
    ], {
      judgeModel: 'openai:gpt-6.3-astra', judgePromptVersion: 'v1', judgeConfigHash: 'h1',
      estCostUsd: 9.6, runCostUsd: lTts.actualUsd,
      runUnknownAttempts: (lTts as any).unknownAttempts, runUnknownHoldUsd: (lTts as any).unknownHoldUsd,
      methodologyNote: 'test',
    } as any);
    expect(qaDup.actual_cost_usd).toBeCloseTo(4.86, 4);
    expect((qaDup as any).unknown_attempts).toBe(2); // 1 from q-503 + 1 from q-tts (not 3!)
    expect((qaDup as any).unknown_hold_usd).toBeCloseTo(((r503 as any).judge_unknown_hold_usd) + ((rTts as any).judge_unknown_hold_usd), 4);
    expect((qaDup as any).cost_incomplete).toBe(true);
    expect(emitMod.formatQaAccuracyStderr(qaDup)).toContain('unknown');
    const recInc = emitMod.buildLongMemEvalRunRecord({
      commit: 'abc1234', mode: 'balanced', runConfig: {}, summary: undefined, memscore: {} as any, qa: qaDup,
      questionsRun: 2, runStart: Date.now(), exitCode: 0, errorMessages: [],
    });
    expect((recInc.params as any).qa_accuracy.cost_incomplete).toBe(true);
    expect((recInc.params as any).qa_accuracy.unknown_attempts).toBe(2);

    // 5. Historical clean rows invent zero unknown fields
    const qaHist = qaMod.buildQaAccuracy([{ ...Q3, ...rClean }], {
      judgeModel: 'openai:gpt-6.3-astra', judgePromptVersion: 'v1', judgeConfigHash: 'h1',
      estCostUsd: 0.01, runCostUsd: lClean.actualUsd, methodologyNote: 'test',
    });
    expect('unknown_attempts' in qaHist).toBe(false);
    expect('unknown_hold_usd' in qaHist).toBe(false);
    expect('cost_incomplete' in qaHist).toBe(false);
    const recClean = emitMod.buildLongMemEvalRunRecord({
      commit: 'abc1234', mode: 'balanced', runConfig: {}, summary: undefined, memscore: {} as any, qa: qaHist,
      questionsRun: 1, runStart: Date.now(), exitCode: 0, errorMessages: [],
    });
    expect('cost_incomplete' in ((recClean.params as any).qa_accuracy ?? {})).toBe(false);
  });
});

describe('GST-6693 Surface C2 — people/synthesize, claude-cli alias, and runTier3 real-SDK HTTP 1-dispatch', () => {
  test('synthesizePeopleCyclePhase on real PGLite enforces 1 HTTP dispatch on [503,503,200], settles $4.86 and 2x150k RetryError, and keeps conservative hold on usage-free 400/429', async () => {
    const engine = new pgliteMod.PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    try {
      for (const [i, day] of [12, 12, 8, 8, 2].entries()) {
        await engine.executeRaw(
          `INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,confidence,source_markdown_slug,created_at)
           VALUES('default','alex-example',$1,'fact','cli:extract-conversation-facts','private',0.9,$2,$3::timestamptz)`,
          [`note ${i}: Alex works on synthetic benchmarks`, `conversations/day-${day}/chat-example`, new Date(Date.now() - day * 86400000).toISOString()],
        );
      }
      await engine.setConfig('cycle.synthesize_people.enabled', 'true');
      await engine.setConfig('cycle.synthesize_people.model', 'openai:gpt-6.3-astra');
      await engine.setConfig('cycle.synthesize_people.max_daily_cost_usd', '50');
      await peopleSynthMod.recordPeopleLabelConsent(engine);

      const ledger = dlMod.dailyLedger(engine, peopleSynthMod.PEOPLE_LABELS_LEDGER);
      const spent = async () => (await ledger.readDay()).committedUsd;
      const clearLedger = async () => {
        await engine.executeRaw('DELETE FROM budget_reservations');
        await engine.executeRaw('DELETE FROM budget_ledger');
      };

      // 1. Real SDK + mocked HTTP [503, 503, 200] -> 1 HTTP dispatch (not 3!), rejects after single attempt, retains hold
      setFakeFetch([httpErr(503), httpErr(503), openaiResponsesOk('{"label":"person","aliases":[]}', 200, 30)]);
      await expect(peopleSynthMod.synthesizePeopleCyclePhase(engine, false)).rejects.toThrow();
      expect(fetchLog.length).toBe(1);
      const hold503 = await spent();
      expect(hold503).toBeGreaterThan(0);

      // 2. Full 300k/1k error -> settles $4.86
      await clearLedger();
      gw.__setChatTransportForTests(async () => { throw Object.assign(new Error('503 raw-people-secret'), { status: 503, usage: { input_tokens: 300_000, output_tokens: 1_000 } }); });
      await expect(peopleSynthMod.synthesizePeopleCyclePhase(engine, false)).rejects.toThrow();
      expect(await spent()).toBeCloseTo(4.86, 4);

      // 3. Distinct 2x150k RetryError -> settles $2.40 (short tier $1.20 x 2)
      await clearLedger();
      const a = Object.assign(new Error('503 a'), { status: 503, usage: { input_tokens: 150_000, output_tokens: 0 } });
      const b = Object.assign(new Error('503 b'), { status: 503, usage: { input_tokens: 150_000, output_tokens: 0 } });
      const retryErr = Object.assign(new Error('RetryError'), { name: 'AI_RetryError', [Symbol.for('vercel.ai.error.AI_RetryError')]: true, errors: [a, b], lastError: b });
      gw.__setChatTransportForTests(async () => { throw retryErr; });
      await expect(peopleSynthMod.synthesizePeopleCyclePhase(engine, false)).rejects.toThrow();
      expect(await spent()).toBeCloseTo(2.4, 4);

      // 3b. Mixed RetryError [150k/0 ($1.20), usage-less 503] -> propagates sibling 150k floor to usage-less 503 ($1.20 + >=$1.20)
      await clearLedger();
      const known150k = Object.assign(new Error('503 known'), { status: 503, usage: { input_tokens: 150_000, output_tokens: 0 } });
      const unk503 = Object.assign(new Error('503 unknown'), { status: 503 });
      const mixedRetry = Object.assign(new Error('RetryError mixed'), { name: 'AI_RetryError', [Symbol.for('vercel.ai.error.AI_RetryError')]: true, errors: [known150k, unk503], lastError: unk503 });
      gw.__setChatTransportForTests(async () => { throw mixedRetry; });
      await expect(peopleSynthMod.synthesizePeopleCyclePhase(engine, false)).rejects.toThrow();
      const mixedSpent = await spent();
      expect(mixedSpent).toBeGreaterThan(2.4);
      expect(mixedSpent).toBeCloseTo(1.2 + dlMod.chatCallUsd('openai:gpt-6.3-astra', { inputTokens: 150_000, outputTokens: 200 }).usd, 4);

      // 4. Usage-free 400 and 429 -> C2 keeps conservative estimate hold (nonzero!)
      await clearLedger();
      gw.__setChatTransportForTests(async () => { throw Object.assign(new Error('400 bad req'), { status: 400 }); });
      await expect(peopleSynthMod.synthesizePeopleCyclePhase(engine, false)).rejects.toThrow();
      const hold400 = await spent();
      expect(hold400).toBeCloseTo(hold503, 4);

      await clearLedger();
      gw.__setChatTransportForTests(async () => { throw Object.assign(new Error('429 rate limit'), { status: 429 }); });
      await expect(peopleSynthMod.synthesizePeopleCyclePhase(engine, false)).rejects.toThrow();
      expect(await spent()).toBeCloseTo(hold503, 4);
      gw.__setChatTransportForTests(null);
    } finally {
      gw.__setChatTransportForTests(null);
      await engine.disconnect();
    }
  }, 60_000);

  test('runTier3 table & tail enforce 1 real-SDK HTTP dispatch on [503,503,200], and claude-cli:haiku alias settles thrown error usage', async () => {
    // 1. runTier3 table branch -> 1 HTTP dispatch
    const tableReq = {
      kind: 'facts', section: 'body', layout: 'narrow', pageVisibility: 'private',
      header: '| # | Claim |', rows: [{ occurrence: 0, text: '| 1 | broken' }],
      issues: [{ reason: 'missing_column', rows: [1] }],
    } as any;
    setFakeFetch([httpErr(503), httpErr(503), anthropicOk('| 1 | fixed |', 150, 30)]);
    await frTiersMod.runTier3(
      { sourceId: 's1', slug: 'p1', path: 'p1.md', before: 'sha1', page: { compiled_truth: '', timeline: '' } } as any,
      { status: 'llm', base: { compiled_truth: '', timeline: '' }, fixes: [], residual: [], requests: [tableReq], tails: [], ctx: { pageVisibility: 'private' } } as any,
      'inc1',
      { ledger: makeInMemDailyLedger(), store: makeInMemAttemptStore(), model: 'anthropic:claude-haiku-5-5', capSource: 'user', perPageUsd: 1, perDayUsd: 1, timeoutMs: 5000, now: () => new Date() },
    );
    expect(fetchLog.length).toBe(1);

    // 2. runTier3 tail branch -> 1 HTTP dispatch
    const tailReq = {
      kind: 'facts', section: 'body', pageVisibility: 'private',
      begin: '<!-- gbrain:facts:begin -->', header: '| # | Claim |',
      rows: ['| 1 | alpha |'], tail: ['trailing | prose'], lastRowLine: 3,
    } as any;
    setFakeFetch([httpErr(503), httpErr(503), anthropicOk('{"tail":"prose"}', 150, 20)]);
    await frTiersMod.runTier3(
      { sourceId: 's1', slug: 'p1', path: 'p1.md', before: 'sha1', page: { compiled_truth: '', timeline: '' } } as any,
      { status: 'llm', base: { compiled_truth: '', timeline: '' }, fixes: [], residual: [], requests: [], tails: [tailReq], ctx: { pageVisibility: 'private' } } as any,
      'inc1',
      { ledger: makeInMemDailyLedger(), store: makeInMemAttemptStore(), model: 'anthropic:claude-haiku-5-5', capSource: 'user', perPageUsd: 1, perDayUsd: 1, timeoutMs: 5000, now: () => new Date() },
    );
    expect(fetchLog.length).toBe(1);

    // 3. claude-cli:haiku alias resolves priced thrown error usage in meteredCall
    const dl = makeInMemDailyLedger();
    await expect(dlMod.meteredCall(dl, {
      estimateUsd: 0.001, capUsd: 5,
      onErrorUsd: (error: unknown, reservation: { estimateUsd: number }) => (dlMod as any).settleFailedChatCallUsd('claude-cli:haiku', error, reservation.estimateUsd),
    } as any, async () => {
      throw Object.assign(new Error('503 cli fail'), { status: 503, usage: { input_tokens: 1_000_000, output_tokens: 100_000 } });
    })).rejects.toThrow('503 cli fail');
    expect(dl.committed()).toBeGreaterThan(0.5);
  });

  test('uncapped default-preservation controls: takes-quality, cross-modal --yes, and direct askJudgment keep SDK retry-then-success', async () => {
    // 1. Uncapped takes-quality (budgetUsd: null) -> retries [503, 503, 200] and succeeds
    const fakeEngine = {
      async executeRaw() { return [{ claim: 'Claim A', kind: 'take', holder: 'alice-example', weight: 1, since_date: '2026-01-01', source: 'notes', page_slug: 'p1' }]; },
      async getConfig() { return null; },
    } as any;
    setFakeFetch([httpErr(503), httpErr(503), anthropicOk(VALID_TQ_JSON, 200, 50)]);
    const tqRes = await tqRunMod.runEval(fakeEngine, { models: ['anthropic:claude-haiku-5-5'], cycles: 1, budgetUsd: null, limit: 1 });
    expect(fetchLog.length).toBe(3);
    expect(tqRes.receipt.successes_per_cycle[0]).toBe(1);

    // 2. Uncapped cross-modal (--yes, no --max-usd) -> retries [503, 503, 200] and succeeds
    const dir = mkdtempSync(join(tmpdir(), 'gst6693-uncapped-cm-'));
    try {
      const batchPath = join(dir, 'batch.jsonl');
      writeFileSync(batchPath, JSON.stringify({ question_id: 'q1', question: 'What tea?', hypothesis: 'Mint tea.', answer: 'Mint' }) + '\n');
      setFakeFetch([
        httpErr(503), httpErr(503), anthropicOk(VALID_CM_JSON, 100, 50),
        anthropicOk(VALID_CM_JSON, 100, 50), anthropicOk(VALID_CM_JSON, 100, 50),
      ]);
      const cmRes = await cmCmdMod.runEvalCrossModal([
        '--batch', batchPath, '--output', join(dir, 'sum.json'),
        '--limit', '1', '--cycles', '1', '--max-tokens', '1000', '--yes',
        '--dimensions', 'CORRECTNESS,DIRECTNESS',
        '--slot-a-model', 'anthropic:claude-haiku-5-5', '--slot-b-model', 'anthropic:claude-haiku-5-5', '--slot-c-model', 'anthropic:claude-haiku-5-5',
      ], { useConfiguredGateway: true });
      expect(cmRes).toBe(0);
      expect(fetchLog.length).toBe(5);
    } finally { rmSync(dir, { recursive: true, force: true }); }

    // 3. Direct askJudgment without maxRetries -> preserves SDK retry-then-success
    const jInput = {
      held: { slug: 'a', path: 'a.md', type: 'note', frontmatter: {}, headings: ['H1'], head_lines: ['hello'], mentions: [] },
      named: { slug: 'b', path: 'b.md', type: 'note', frontmatter: {}, headings: ['H2'], head_lines: ['world'], mentions: [] },
      reason: 'duplicate_slug',
    } as any;
    setFakeFetch([httpErr(503), httpErr(503), anthropicOk(JSON.stringify({ action: 'needs_human', reason: 'unclear' }), 200, 30)]);
    const directRes = await crMod.askJudgment(jInput, { model: 'anthropic:claude-haiku-5-5', timeoutMs: 5000 });
    expect(fetchLog.length).toBe(3);
    expect(directRes.ok).toBe(true);
  });
});

describe('GST-6693 Surface A1 — cross-modal pricing.overrides absence vs unreadable/corrupt source', () => {
  test('refuses before dispatch when configured pricing source cannot be read/parsed (preventing higher-override fallthrough to canonical or local $0), while preserving absent-config, valid overrides, local $0, and --yes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gst6693-a1-ov-'));
    try {
      const batchPath = join(dir, 'batch.jsonl');
      writeFileSync(batchPath, JSON.stringify({ question_id: 'q1', question: 'What tea?', hypothesis: 'Mint tea.', answer: 'Mint' }) + '\n');
      const missingCfgPath = join(dir, 'nonexistent-config.json');
      const corruptCfgPath = join(dir, 'corrupt-config.json');
      writeFileSync(corruptCfgPath, '{not-valid-json');
      const validNonBrainCfgPath = join(dir, 'skills-only-config.json');
      writeFileSync(validNonBrainCfgPath, JSON.stringify({ skills: { enabled: true } }));

      const runWithLoader = async (
        name: string,
        slots: [string, string, string],
        maxUsd: string,
        loader: () => Promise<any>,
        extraFlags: string[] = [],
        cfgPath: string = missingCfgPath,
      ) => {
        setFakeFetch([
          openaiCompatOk(VALID_CM_JSON, 100, 50, 'llama3'),
          openaiCompatOk(VALID_CM_JSON, 100, 50, 'llama3'),
          openaiCompatOk(VALID_CM_JSON, 100, 50, 'llama3'),
        ], (url) => url.includes('/anthropic/')
          ? anthropicOk(VALID_CM_JSON, 100, 50)
          : openaiCompatOk(VALID_CM_JSON, 100, 50, 'llama3'));
        const origErr = process.stderr.write.bind(process.stderr);
        let stderr = '';
        (process.stderr as any).write = (chunk: any) => { stderr += String(chunk); return true; };
        try {
          const exit = await cmCmdMod.runEvalCrossModal([
            '--batch', batchPath, '--output', join(dir, name + '.json'),
            '--limit', '1', '--cycles', '1', '--max-tokens', '1000', '--max-usd', maxUsd,
            '--dimensions', 'CORRECTNESS,DIRECTNESS',
            '--slot-a-model', slots[0], '--slot-b-model', slots[1], '--slot-c-model', slots[2],
            ...extraFlags,
          ], { useConfiguredGateway: true, pricingOverridesLoader: loader, configPath: cfgPath });
          return { exit, dispatches: fetchLog.length, stderr };
        } finally {
          (process.stderr as any).write = origErr;
        }
      };

      const localSlots: [string, string, string] = ['ollama:llama3', 'llama-server:local-7b', 'ollama:llama3'];
      const haikuSlots: [string, string, string] = ['anthropic:claude-haiku-5-5', 'anthropic:claude-haiku-5-5', 'anthropic:claude-haiku-5-5'];

      // 1. RED CASE: Higher override on local ollama ($2/$6) falls through to $0 when brain DB is locked/unreadable
      const lockedLocal = await runWithLoader('locked-local', localSlots, '0', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => {
          throw new Error('PGLite database locked by live serve');
        }),
      );
      expect(lockedLocal.exit).toBe(1);
      expect(lockedLocal.dispatches).toBe(0);
      expect(lockedLocal.stderr).toContain('pricing.overrides');

      // 2. RED CASE: Higher override on canonical Haiku ($500/$500) falls through to cheap canonical rate on DB query throw, corrupt JSON, or malformed entry
      const dbReadFail = await runWithLoader('db-read-fail', haikuSlots, '0.01', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => ({
          async getConfig() { throw new Error('connection terminated unexpectedly'); },
          async disconnect() {},
        })),
      );
      expect(dbReadFail.exit).toBe(1);
      expect(dbReadFail.dispatches).toBe(0);
      expect(dbReadFail.stderr).toContain('pricing.overrides');

      const corruptJson = await runWithLoader('corrupt-json', haikuSlots, '0.01', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => ({
          async getConfig() { return '{corrupt-json'; },
          async disconnect() {},
        })),
      );
      expect(corruptJson.exit).toBe(1);
      expect(corruptJson.dispatches).toBe(0);

      const badEntry = await runWithLoader('bad-entry', haikuSlots, '0.01', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => ({
          async getConfig() { return JSON.stringify({ 'anthropic:claude-haiku-5-5': { input: '500', output: 500 } }); },
          async disconnect() {},
        })),
      );
      expect(badEntry.exit).toBe(1);
      expect(badEntry.dispatches).toBe(0);

      // 3. RED CASE: Corrupt brain config.json masked as no_brain must refuse under active cap
      const corruptCfg = await runWithLoader('corrupt-cfg', localSlots, '0', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => {
          throw Object.assign(new Error('No brain configured'), { name: 'OperationError', code: 'no_brain' });
        }),
        [],
        corruptCfgPath,
      );
      expect(corruptCfg.exit).toBe(1);
      expect(corruptCfg.dispatches).toBe(0);

      // 4. CONTROLS: confirmed absence (no_brain with missing or skills-only config, requires_local_engine thin client, null/empty/{} DB key) preserves local $0 & canonical pricing
      for (const [label, loader, cfg] of [
        ['no-brain-missing', () => (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => {
          throw Object.assign(new Error('No brain configured'), { name: 'OperationError', code: 'no_brain' });
        }), missingCfgPath],
        ['no-brain-skills-only', () => (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => {
          throw Object.assign(new Error('No brain configured'), { name: 'OperationError', code: 'no_brain' });
        }), validNonBrainCfgPath],
        ['thin-client', () => (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => {
          throw Object.assign(new Error('thin client'), { name: 'OperationError', code: 'requires_local_engine' });
        }), missingCfgPath],
        ['db-null', () => (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => ({
          async getConfig() { return null; }, async disconnect() {},
        })), missingCfgPath],
        ['db-empty-obj', () => (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => ({
          async getConfig() { return '{}'; }, async disconnect() {},
        })), missingCfgPath],
      ] as const) {
        const res = await runWithLoader(label, localSlots, '0', loader, [], cfg);
        expect(res.exit, label).toBe(0);
        expect(res.dispatches, label).toBe(3);
      }

      // 5. Valid higher override ($2/$6 on ollama:llama3, $500/$500 on Haiku) blocks before dispatch under cap
      const highLocal = await runWithLoader('high-local', localSlots, '0', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => ({
          async getConfig() { return JSON.stringify({ 'ollama:llama3': { input: 2, output: 6, source: 'https://example.invalid' } }); },
          async disconnect() {},
        })),
      );
      expect(highLocal.exit).toBe(1);
      expect(highLocal.dispatches).toBe(0);
      expect(highLocal.stderr).toContain('exceeds --max-usd');

      const highHaiku = await runWithLoader('high-haiku', haikuSlots, '0.01', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => ({
          async getConfig() { return JSON.stringify({ 'anthropic:claude-haiku-5-5': { input: 500, output: 500 } }); },
          async disconnect() {},
        })),
      );
      expect(highHaiku.exit).toBe(1);
      expect(highHaiku.dispatches).toBe(0);
      expect(highHaiku.stderr).toContain('exceeds --max-usd');

      // 6. Explicit --yes consent with unreadable DB still proceeds with a warning (preserves documented --yes semantics)
      const yesUnreadable = await runWithLoader('yes-unreadable', localSlots, '0', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => {
          throw new Error('PGLite database locked by live serve');
        }),
        ['--yes'],
      );
      expect(yesUnreadable.exit).toBe(0);
      expect(yesUnreadable.dispatches).toBe(3);
      expect(yesUnreadable.stderr).toContain('pricing.overrides');

      // 7. Keyless no-brain + unpriced paid model STILL refuses no_pricing (unknown stays unknown)
      const noBrainUnpriced = await runWithLoader('no-brain-unpriced', ['openai:gpt-unpriced-2099', 'ollama:llama3', 'ollama:llama3'], '10', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => {
          throw Object.assign(new Error('No brain configured'), { name: 'OperationError', code: 'no_brain' });
        }),
      );
      expect(noBrainUnpriced.exit).toBe(1);
      expect(noBrainUnpriced.dispatches).toBe(0);
      expect(noBrainUnpriced.stderr).toContain('no pricing');

      // 8. Uncapped single-task mode with unreadable DB warns and proceeds (preserves uncapped semantics)
      const draftFile = join(dir, 'draft.md');
      writeFileSync(draftFile, '# Synthetic draft\nConcise answer about mint tea.\n');
      setFakeFetch([
        openaiCompatOk(VALID_CM_JSON, 100, 50, 'llama3'),
        openaiCompatOk(VALID_CM_JSON, 100, 50, 'llama3'),
        openaiCompatOk(VALID_CM_JSON, 100, 50, 'llama3'),
      ]);
      const origErr2 = process.stderr.write.bind(process.stderr);
      let singleStderr = '';
      (process.stderr as any).write = (chunk: any) => { singleStderr += String(chunk); return true; };
      let singleExit: number;
      try {
        singleExit = await cmCmdMod.runEvalCrossModal([
          '--task', 'Evaluate tea draft', '--output', draftFile,
          '--cycles', '1', '--max-tokens', '1000', '--receipt-dir', dir,
          '--dimensions', 'CORRECTNESS,DIRECTNESS',
          '--slot-a-model', 'ollama:llama3', '--slot-b-model', 'ollama:llama3', '--slot-c-model', 'ollama:llama3',
        ], {
          useConfiguredGateway: true,
          configPath: missingCfgPath,
          pricingOverridesLoader: () => (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => {
            throw new Error('PGLite database locked by live serve');
          }),
        });
      } finally {
        (process.stderr as any).write = origErr2;
      }
      expect(singleExit).toBe(0);
      expect(fetchLog.length).toBe(3);
      expect(singleStderr).toContain('pricing.overrides');

      // 9. Non-ENOENT filesystem errors (ENOTDIR via file-as-directory path) must fail closed as unreadable, never absent
      const notDirFile = join(dir, 'not-a-dir');
      writeFileSync(notDirFile, 'file');
      const enotdirCfg = await runWithLoader('enotdir-cfg', localSlots, '0', () =>
        (probeRoutesMod as any).readCrossModalPricingOverridesFrom(async () => {
          throw Object.assign(new Error('No brain configured'), { name: 'OperationError', code: 'no_brain' });
        }),
        [],
        join(notDirFile, 'config.json'),
      );
      expect(enotdirCfg.exit).toBe(1);
      expect(enotdirCfg.dispatches).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('GST-6693 Pass 1 review fixes — retry graph cycles, mixed judge cost parity, sibling long-tier floor, and getter safety', () => {
  test('collectErrorAttempts preserves repeated shared error refs, guards cyclic RetryError against $0 hold, and survives throwing getters', async () => {
    const sharedTimeout = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const repeatedRetry = Object.assign(new Error('retry x3'), {
      name: 'AI_RetryError',
      errors: [sharedTimeout, sharedTimeout, sharedTimeout],
      lastError: sharedTimeout,
    });
    const repSummary = cuMod.summarizeFailedCall(repeatedRetry, 'openai:gpt-6.3-astra', 100_000, 1000);
    expect(repSummary.unknownAttemptCount).toBe(3);
    expect(repSummary.hasUnknownAttempt).toBe(true);
    const singleHold = cuMod.conservativeCapHoldUsd('openai:gpt-6.3-astra', null, 100_000, 1000)!;
    expect(repSummary.unknownHoldUsd).toBeCloseTo(3 * singleHold, 8);

    const cyclicRetry: any = Object.assign(new Error('cyclic retry'), { name: 'AI_RetryError', errors: [] });
    cyclicRetry.errors.push(cyclicRetry);
    cyclicRetry.lastError = cyclicRetry;
    const cycSummary = cuMod.summarizeFailedCall(cyclicRetry, 'openai:gpt-6.3-astra', 100_000, 1000);
    expect(cycSummary.unknownAttemptCount).toBe(1);
    expect(cycSummary.hasUnknownAttempt).toBe(true);
    expect(cycSummary.unknownHoldUsd).toBeCloseTo(singleHold, 8);

    const hostileErr: any = new Error('hostile getter error');
    Object.defineProperty(hostileErr, 'usage', { get() { throw new Error('getter exploded'); } });
    Object.defineProperty(hostileErr, 'errors', { get() { throw new Error('errors getter exploded'); } });
    Object.defineProperty(hostileErr, 'status', { get() { throw new Error('status getter exploded'); } });
    const hostileSummary = cuMod.summarizeFailedCall(hostileErr, 'openai:gpt-6.3-astra', 100_000, 1000);
    expect(hostileSummary.unknownAttemptCount).toBe(1);
    expect(hostileSummary.unknownHoldUsd).toBeCloseTo(singleHold, 8);

    // meteredCall clamps throwing and NaN onErrorUsd back to reservation.estimateUsd without stranding reservation
    const mem = makeInMemDailyLedger();
    await expect(dlMod.meteredCall(mem as any, {
      estimateUsd: 0.25, capUsd: 5,
      onErrorUsd: () => { throw new Error('callback blew up'); },
    }, async () => { throw hostileErr; })).rejects.toBe(hostileErr);
    expect(mem.committed()).toBeCloseTo(0.25, 8);
    expect((await mem.readDay()).reservedUsd).toBe(0);

    const memNaN = makeInMemDailyLedger();
    await expect(dlMod.meteredCall(memNaN as any, {
      estimateUsd: 0.30, capUsd: 5,
      onErrorUsd: () => Number.NaN,
    }, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(memNaN.committed()).toBeCloseTo(0.30, 8);
    expect((await memNaN.readDay()).reservedUsd).toBe(0);
  });

  test('judgeRow preserves known cost parity with BudgetLedger across mixed known+unknown retries in both orders', async () => {
    const model = 'openai:gpt-6.3-astra';
    const knownTokens = { input_tokens: 300_000, output_tokens: 1_000 }; // $4.86
    const partialTokens = { input_tokens: 20_000, output_tokens: 0, unknown_usage: true };

    // Order A: attempt 0 fails with known $4.86 (503/rate_limit), attempt 1 fails with partial/unknown usage
    const ledgerA = new judgeRunnerMod.BudgetLedger(100, 10);
    let idxA = 0;
    const rowA = await judgeMod.judgeRow(
      { question_id: 'q-mix-a', question_type: 'single-session-user', question: 'Q?', answer: 'A', hypothesis: 'A' },
      {
        model, ledger: ledgerA, configHashFor: () => 'test-hash', retries: 1, backoffMs: 0, sleep: async () => {},
        client: async () => {
          idxA++;
          if (idxA === 1) throw Object.assign(new Error('429 rate limit'), { status: 429, usage: knownTokens });
          throw Object.assign(new Error('503 timeout'), { status: 503, usage: partialTokens });
        },
      },
    );
    expect(rowA.judge_cost_usd).toBeCloseTo(4.86, 6);
    expect(rowA.judge_cost_usd).toBeCloseTo(ledgerA.actualUsd, 8);
    expect(rowA.judge_unknown_attempts).toBe(1);
    expect(rowA.judge_unknown_hold_usd).toBeGreaterThan(0);
    expect(ledgerA.unpricedCalls).toBe(0);

    // Order B: attempt 0 fails with partial usage (429), attempt 1 succeeds with known $4.86
    const ledgerB = new judgeRunnerMod.BudgetLedger(100, 10);
    let idxB = 0;
    const rowB = await judgeMod.judgeRow(
      { question_id: 'q-mix-b', question_type: 'single-session-user', question: 'Q?', answer: 'A', hypothesis: 'A' },
      {
        model, ledger: ledgerB, configHashFor: () => 'test-hash', retries: 1, backoffMs: 0, sleep: async () => {},
        client: async () => {
          idxB++;
          if (idxB === 1) throw Object.assign(new Error('429 rate limit'), { status: 429, usage: partialTokens });
          return { text: 'yes', provider: 'openai', model, usage: knownTokens } as any;
        },
      },
    );
    expect(rowB.judge_cost_usd).toBeCloseTo(4.86, 6);
    expect(rowB.judge_cost_usd).toBeCloseTo(ledgerB.actualUsd, 8);
    expect(rowB.judge_unknown_attempts).toBe(1);
    expect(rowB.judge_unknown_hold_usd).toBeGreaterThan(0);
    expect(ledgerB.unpricedCalls).toBe(0);
  });

  test('settleChatAnswerUsd propagates sibling long-tier measuredInputTokens floor to null-usage sibling attempts', () => {
    const model = 'openai:gpt-6.3-astra';
    const shortReserved = { inputTokens: 1_000, maxOutputTokens: 2_000 };
    const shortFallback = dlMod.chatCallUsd(model, { inputTokens: 1_000, outputTokens: 2_000 }).usd;
    const longFloor = dlMod.chatCallUsd(model, { inputTokens: 300_000, outputTokens: 2_000 }).usd;
    const settled = dlMod.settleChatAnswerUsd(
      model,
      { failedAttempts: [{ input_tokens: 300_000, output_tokens: 0, unknown_usage: true }, null] },
      shortFallback,
      undefined,
      shortReserved,
    );
    expect(settled).toBeCloseTo(2 * longFloor, 8);
    expect(settled).toBeGreaterThan(longFloor + shortFallback + 1);
  });
});
