/**
 * takes-quality-eval — boundary cases that don't need an LLM stub:
 *   - empty corpus → actionable error
 *   - --slug-prefix that matches no rows → actionable error
 *   - --source fs (reserved for v0.33+) → clear refusal
 *   - --budget-usd with model not in pricing.ts → fail-closed BEFORE any call
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { frontierModel } from '../src/core/eval/frontier-models.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { checkJudgePanelQuorum, DEFAULT_MODEL_PANEL, runEval } from '../src/core/takes-quality-eval/runner.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterEach(() => {
  resetGateway();
});

afterAll(async () => {
  resetGateway();
  await engine.disconnect();
});

describe('runner boundaries — pre-LLM (no API calls fire)', () => {
  test('empty takes table → throws "no takes to evaluate"', async () => {
    await expect(runEval(engine, { limit: 10 })).rejects.toThrow(/no takes to evaluate/);
  });

  test('source=fs is refused in v0.32 (reserved for v0.33+)', async () => {
    await expect(runEval(engine, { source: 'fs', limit: 10 })).rejects.toThrow(/fs source not yet wired/);
  });

  test('--budget-usd with unknown model → no_pricing refusal BEFORE any HTTP call (codex review #4)', async () => {
    // Seed 1 take so the corpus isn't empty (otherwise we'd fail on that check first).
    await engine.putPage('test/budget-bound', {
      type: 'note', title: 't', compiled_truth: 'b', frontmatter: {},
    });
    const pageRows = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = 'test/budget-bound' LIMIT 1`,
    );
    await engine.addTakesBatch([
      { page_id: pageRows[0].id, row_num: 1, claim: 'a', kind: 'take', holder: 'world', weight: 0.5 },
    ]);

    // Unknown model + budget cap set → must abort fail-closed before any
    // network call. The refusal names the offending model; its fix registers
    // the rate (gbrain pricing set).
    await expect(
      runEval(engine, {
        models: ['unknown:gpt-99'],
        budgetUsd: 1.0,
        limit: 1,
      }),
    ).rejects.toMatchObject({ code: 'no_pricing', message: expect.stringContaining('no pricing for chat model "unknown:gpt-99"') });
  });

  test('--budget-usd null with unknown model → does NOT pre-flight pricing (allowed; cost may be unknown)', async () => {
    // Without --budget-usd, the runner doesn't need exact pricing — it
    // estimates best-effort and prints what it knows. Unknown model just
    // contributes 0 to cost_usd. The runner shouldn't pre-flight error.
    //
    // We can't actually call the unknown model (provider lookup would fail)
    // so we test the negative: pre-flight does NOT fire when budgetUsd is null.
    // The actual call would error at gateway level, separate from pricing.
    //
    // Verify by checking that the error (if any) is NOT the no_pricing
    // refusal — it should be a provider-resolve error.
    try {
      await runEval(engine, {
        models: ['unknown:gpt-99'],
        budgetUsd: null,
        limit: 1,
      });
    } catch (e) {
      // If the call reached the gateway, the error message should be
      // about provider/recipe, NOT pricing.
      const msg = (e as Error).message;
      expect(msg).not.toContain('no pricing for chat model');
    }
  });

  test('default panel with only 1 usable provider (OpenAI + Anthropic, no Google/DeepSeek) returns zero-call inconclusive receipt BEFORE any paid call', async () => {
    // Self-contained seed so this test passes when run in isolation (-t).
    await engine.putPage('test/quorum-seed', {
      type: 'note', title: 't', compiled_truth: 'b', frontmatter: {},
    });
    const pageRows = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = 'test/quorum-seed' LIMIT 1`,
    );
    await engine.addTakesBatch([
      { page_id: pageRows[0].id, row_num: 1, claim: 'quorum seed claim', kind: 'take', holder: 'world', weight: 0.5 },
    ]);

    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('must not make network calls when panel lacks quorum');
    }) as unknown as typeof fetch;
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'sk-ant-test' },
    });

    let res;
    try {
      res = await runEval(engine, { limit: 1, cycles: 1 });
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(fetchCalls).toBe(0);
    expect(res.budgetAborted).toBe(false);
    expect(res.receipt.verdict).toBe('inconclusive');
    expect(res.receipt.cycles_run).toBe(0);
    expect(res.receipt.cost_usd).toBe(0);
    expect(res.receipt.verdictMessage).toContain('requires at least 2 usable judge models for quorum');
    expect(res.receipt.verdictMessage).toContain('1/3');
    expect(res.receipt.verdictMessage).toContain('GOOGLE_GENERATIVE_AI_API_KEY');
    expect(res.receipt.verdictMessage).toContain('DEEPSEEK_API_KEY');
    expect(res.receipt.verdictMessage).toContain('--models');
    expect(res.receipt.errors?.map(e => e.modelId)).toEqual([
      'google:gemini-4-neon',
      'deepseek:deepseek-v4-pro',
    ]);
  });

  test('2/3 usable default panel (Anthropic + DeepSeek, Google absent) prices and calls only runnable judges under tight --budget-usd', async () => {
    await engine.putPage('test/quorum-2of3-seed', {
      type: 'note', title: 't', compiled_truth: 'b', frontmatter: {},
    });
    const pageRows = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = 'test/quorum-2of3-seed' LIMIT 1`,
    );
    await engine.addTakesBatch([
      { page_id: pageRows[0].id, row_num: 1, claim: 'two-of-three seed claim', kind: 'take', holder: 'world', weight: 0.5 },
    ]);

    const calledHosts: string[] = [];
    const validJudgeJson = JSON.stringify({
      scores: {
        accuracy: { score: 8, feedback: 'good' },
        attribution: { score: 8, feedback: 'good' },
        weight_calibration: { score: 8, feedback: 'good' },
        kind_classification: { score: 8, feedback: 'good' },
        signal_density: { score: 8, feedback: 'good' },
      },
      overall: 8,
      improvements: [],
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calledHosts.push(new URL(url).host);
      if (url.includes('anthropic.com')) {
        return new Response(JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: validJudgeJson }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 200, output_tokens: 100 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl_test',
        object: 'chat.completion',
        model: 'deepseek-v4-pro',
        choices: [{ index: 0, message: { role: 'assistant', content: validJudgeJson }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test', DEEPSEEK_API_KEY: 'sk-ds-test' },
    });

    // Anthropic (~$0.10) + DeepSeek (~$0.02) fit under $0.25; unavailable Neon
    // (~$0.50) must NOT be counted in the cycle budget projection.
    let res;
    try {
      res = await runEval(engine, { limit: 1, cycles: 1, budgetUsd: 0.25 });
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(res.budgetAborted).toBe(false);
    expect(res.receipt.verdict).toBe('pass');
    expect(calledHosts.some(h => h.includes('anthropic'))).toBe(true);
    expect(calledHosts.some(h => h.includes('deepseek'))).toBe(true);
    expect(calledHosts.some(h => h.includes('google'))).toBe(false);
    expect(res.receipt.errors?.some(e => e.modelId === 'google:gemini-4-neon' && e.error.includes('provider_unavailable'))).toBe(true);
  });

  test('2/3 usable panel with an unkeyed unpriced 3rd model skips pricing for the unavailable slot under --budget-usd', async () => {
    await engine.putPage('test/quorum-unpriced-seed', {
      type: 'note', title: 't', compiled_truth: 'b', frontmatter: {},
    });
    const pageRows = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = 'test/quorum-unpriced-seed' LIMIT 1`,
    );
    await engine.addTakesBatch([
      { page_id: pageRows[0].id, row_num: 1, claim: 'unpriced third slot seed', kind: 'take', holder: 'world', weight: 0.5 },
    ]);

    const validJudgeJson = JSON.stringify({
      scores: {
        accuracy: { score: 8, feedback: 'good' },
        attribution: { score: 8, feedback: 'good' },
        weight_calibration: { score: 8, feedback: 'good' },
        kind_classification: { score: 8, feedback: 'good' },
        signal_density: { score: 8, feedback: 'good' },
      },
      overall: 8,
      improvements: [],
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('anthropic.com')) {
        return new Response(JSON.stringify({
          id: 'msg_test2', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
          content: [{ type: 'text', text: validJudgeJson }], stop_reason: 'end_turn',
          usage: { input_tokens: 200, output_tokens: 100 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl_test2', object: 'chat.completion', model: 'deepseek-v4-pro',
        choices: [{ index: 0, message: { role: 'assistant', content: validJudgeJson }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test', DEEPSEEK_API_KEY: 'sk-ds-test' },
    });

    let res;
    try {
      res = await runEval(engine, {
        models: ['anthropic:claude-opus-5-5', 'deepseek:deepseek-v4-pro', 'groq:llama-3.3-70b-versatile'],
        limit: 1,
        cycles: 1,
        budgetUsd: 1.0,
      });
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(res.receipt.verdict).toBe('pass');
    expect(res.receipt.errors?.some(e => e.modelId === 'groq:llama-3.3-70b-versatile')).toBe(true);
  });

  test('single unkeyed priced judge returns zero-cycle inconclusive receipt (cycles_run: 0) with no paid calls', async () => {
    await engine.putPage('test/single-unkeyed-seed', {
      type: 'note', title: 't', compiled_truth: 'b', frontmatter: {},
    });
    const pageRows = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = 'test/single-unkeyed-seed' LIMIT 1`,
    );
    await engine.addTakesBatch([
      { page_id: pageRows[0].id, row_num: 1, claim: 'single unkeyed seed', kind: 'take', holder: 'world', weight: 0.5 },
    ]);

    configureGateway({
      chat_model: 'openai:gpt-5.2',
      env: {},
    });
    const res = await runEval(engine, {
      models: ['anthropic:claude-opus-5-5'],
      limit: 1,
      cycles: 1,
    });
    expect(res.receipt.verdict).toBe('inconclusive');
    expect(res.receipt.cycles_run).toBe(0);
    expect(res.receipt.cost_usd).toBe(0);
    expect(res.receipt.errors?.map(e => e.modelId)).toEqual(['anthropic:claude-opus-5-5']);
  });

  test('checkJudgePanelQuorum passes when at least 2 of 3 default panel providers are configured', () => {
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { GOOGLE_GENERATIVE_AI_API_KEY: 'sk-google-test', ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    const res = checkJudgePanelQuorum(DEFAULT_MODEL_PANEL);
    expect(res.ok).toBe(true);
    expect(res.usable).toEqual([frontierModel('google/frontier'), frontierModel('anthropic/opus')]);
    expect(res.unavailable).toEqual(['deepseek:deepseek-v4-pro']);
  });
});
