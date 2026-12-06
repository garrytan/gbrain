/**
 * takes-quality-eval — boundary cases that don't need an LLM stub:
 *   - empty corpus → actionable error
 *   - --slug-prefix that matches no rows → actionable error
 *   - --source fs (reserved for v0.33+) → clear refusal
 *   - --budget-usd with model not in pricing.ts → fail-closed BEFORE any call
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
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

  test('default panel with only 1 usable provider (OpenAI + Anthropic, no Google/DeepSeek) refuses BEFORE any paid call', async () => {
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    let errMsg = '';
    try {
      await runEval(engine, { limit: 1, cycles: 1 });
    } catch (e) {
      errMsg = (e as Error).message;
    }
    expect(errMsg).toContain('requires at least 2 usable judge models for quorum');
    expect(errMsg).toContain('1/3');
    expect(errMsg).toContain('GOOGLE_GENERATIVE_AI_API_KEY');
    expect(errMsg).toContain('DEEPSEEK_API_KEY');
    expect(errMsg).toContain('--models');
  });

  test('checkJudgePanelQuorum passes when at least 2 of 3 default panel providers are configured', () => {
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { GOOGLE_GENERATIVE_AI_API_KEY: 'sk-google-test', ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    expect(() => checkJudgePanelQuorum(DEFAULT_MODEL_PANEL)).not.toThrow();
  });
});
