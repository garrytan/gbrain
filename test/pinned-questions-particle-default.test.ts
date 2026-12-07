/**
 * GST-5627 (LHF-D): Default particle:particle-1 on mode:'full' standing-question
 * refreshes when unpinned and PARTICLE_API_KEY is configured, with seamless
 * fallback when Particle credentials are absent, explicit override precedence,
 * non-'full' ('incremental') mode untouched, and retrieval defaults preserved.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setChatTransportForTests, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { DEFAULT_RERANKER_MODEL } from '../src/core/ai/defaults.ts';
import { MODE_BUNDLES } from '../src/core/search/mode.ts';
import { DEFAULT_SUBQUERY_FUSION } from '../src/core/search/subquery-rrf.ts';
import { canonicalLookup } from '../src/core/model-pricing.ts';
import { resolveTierDefault } from '../src/core/model-config.ts';
import { BudgetMeter } from '../src/core/cycle/budget-meter.ts';
import { pinQuestion, questionStatus, refreshQuestion } from '../src/core/questions/service.ts';
import {
  EST_INPUT_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  STANDING_QUESTIONS_FULL_MEASURED_DEFAULT,
  chatKeyAvailable,
  refreshPin,
  resolveQuestionModel,
  resolveQuestionModelWithSource,
  type QuestionChatFn,
  type QuestionChatRequest,
} from '../src/core/questions/refresh.ts';
import { runPhaseStandingQuestions } from '../src/core/questions/phase.ts';
import { getPin } from '../src/core/questions/store.ts';
import { parseQuestionId } from '../src/core/questions/identity.ts';
import { buildModelsReport } from '../src/commands/models.ts';
import { withEnv } from './helpers/with-env.ts';
import { ENTITY, QUESTION, localCtx, seedBrain, stubAnswer } from './helpers/pinned-questions-fixture.ts';

const stubEngine = (cfg: Record<string, string> = {}) => ({
  getConfig: async (k: string) => cfg[k] ?? null,
}) as never;

const TEST_KEY = 'test-key';

const CLEAN_ENV = {
  GBRAIN_HOME: '/nonexistent-gbrain-home-for-standing-questions-particle-tests',
  GBRAIN_MODEL: undefined,
  ANTHROPIC_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  GEMINI_API_KEY: undefined,
  GOOGLE_GENERATIVE_AI_API_KEY: undefined,
  PARTICLE_API_KEY: undefined,
};

function recordingChat() {
  const requests: QuestionChatRequest[] = [];
  const fn: QuestionChatFn = async (req) => {
    requests.push(req);
    return {
      text: stubAnswer(req.user),
      usage: { input_tokens: 1000, output_tokens: 200 },
      model: req.model,
    };
  };
  return { requests, fn };
}

describe('standing-questions mode:full particle-1 default (unit)', () => {
  test('mode:full selects particle:particle-1 when PARTICLE_API_KEY is set and unpinned (even alongside Anthropic/OpenAI keys)', async () => {
    await withEnv({
      ...CLEAN_ENV,
      ANTHROPIC_API_KEY: TEST_KEY,
      OPENAI_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }, async () => {
      const r = await resolveQuestionModelWithSource(stubEngine(), { model: null }, { mode: 'full' });
      expect(r).toEqual({ model: 'particle:particle-1', source: 'measured_default' });
      expect(await resolveQuestionModel(stubEngine(), { model: null }, { mode: 'full' })).toBe('particle:particle-1');
    });
  });

  test('Particle-only install selects particle:particle-1 on mode:full and passes chatKeyAvailable', async () => {
    await withEnv({
      ...CLEAN_ENV,
      PARTICLE_API_KEY: TEST_KEY,
    }, async () => {
      const r = await resolveQuestionModelWithSource(stubEngine(), { model: null }, { mode: 'full' });
      expect(r).toEqual({ model: 'particle:particle-1', source: 'measured_default' });
      expect(chatKeyAvailable(r.model)).toBe(true);
    });
  });

  test('explicit overrides always win over particle:particle-1 on mode:full', async () => {
    await withEnv({
      ...CLEAN_ENV,
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }, async () => {
      // Per-pin model (cliFlag precedence)
      expect(await resolveQuestionModelWithSource(stubEngine(), { model: 'anthropic:claude-opus-5-5' }, { mode: 'full' }))
        .toEqual({ model: 'anthropic:claude-opus-5-5', source: 'cli_flag' });
      expect(await resolveQuestionModelWithSource(
        stubEngine({ 'models.standing_questions': 'anthropic:claude-sonnet-5-5' }),
        { model: 'opus' },
        { mode: 'full' },
      )).toEqual({ model: 'anthropic:claude-opus-5-5', source: 'cli_flag' });

      // Explicit models.standing_questions config
      expect(await resolveQuestionModelWithSource(
        stubEngine({ 'models.standing_questions': 'anthropic:claude-sonnet-5-5' }),
        { model: null },
        { mode: 'full' },
      )).toEqual({ model: 'anthropic:claude-sonnet-5-5', source: 'config_key' });

      // Deprecated models.auto_think config
      expect(await resolveQuestionModelWithSource(
        stubEngine({ 'models.auto_think': 'anthropic:claude-sonnet-4-6' }),
        { model: null },
        { mode: 'full' },
      )).toEqual({ model: 'anthropic:claude-sonnet-4-6', source: 'deprecated_key' });

      // Tier and global defaults
      expect(await resolveQuestionModelWithSource(
        stubEngine({ 'models.tier.deep': 'anthropic:claude-opus-5-5' }),
        { model: null },
        { mode: 'full' },
      )).toEqual({ model: 'anthropic:claude-opus-5-5', source: 'tier_config' });
      expect(await resolveQuestionModelWithSource(
        stubEngine({ 'models.default': 'openai:gpt-6.2-sol' }),
        { model: null },
        { mode: 'full' },
      )).toEqual({ model: 'openai:gpt-6.2-sol', source: 'models_default' });
    });

    // GBRAIN_MODEL env override
    await withEnv({
      ...CLEAN_ENV,
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
      GBRAIN_MODEL: 'anthropic:claude-opus-5-5',
    }, async () => {
      expect(await resolveQuestionModelWithSource(stubEngine(), { model: null }, { mode: 'full' }))
        .toEqual({ model: 'anthropic:claude-opus-5-5', source: 'env' });
    });
  });

  test('missing, empty, or whitespace PARTICLE_API_KEY falls back seamlessly to the existing deep tier default', async () => {
    // Anthropic-only
    for (const particleVal of [undefined, '', '   ']) {
      await withEnv({
        ...CLEAN_ENV,
        ANTHROPIC_API_KEY: TEST_KEY,
        PARTICLE_API_KEY: particleVal,
      }, async () => {
        const r = await resolveQuestionModelWithSource(stubEngine(), { model: null }, { mode: 'full' });
        expect(r).toEqual({ model: 'anthropic:claude-opus-5-5', source: 'tier_default' });
      });
    }

    // OpenAI-only
    await withEnv({
      ...CLEAN_ENV,
      OPENAI_API_KEY: TEST_KEY,
    }, async () => {
      const r = await resolveQuestionModelWithSource(stubEngine(), { model: null }, { mode: 'full' });
      expect(r.source).toBe('tier_default');
      expect(r.model).toBe(resolveTierDefault('deep'));
      expect(r.model.startsWith('openai:')).toBe(true);
    });

    // Google-only with servable chat_model pin in ~/.gbrain/config.json
    const googleHome = mkdtempSync(join(tmpdir(), 'pq-google-only-'));
    try {
      mkdirSync(join(googleHome, '.gbrain'), { recursive: true });
      writeFileSync(join(googleHome, '.gbrain', 'config.json'), JSON.stringify({
        engine: 'pglite',
        chat_model: 'google:gemini-4-neon',
      }));
      await withEnv({
        ...CLEAN_ENV,
        GBRAIN_HOME: googleHome,
        GEMINI_API_KEY: TEST_KEY,
      }, async () => {
        const r = await resolveQuestionModelWithSource(stubEngine(), { model: null }, { mode: 'full' });
        expect(r).toEqual({ model: 'google:gemini-4-neon', source: 'tier_default' });
      });
    } finally {
      rmSync(googleHome, { recursive: true, force: true });
    }

    // Keyless
    await withEnv({ ...CLEAN_ENV }, async () => {
      const r = await resolveQuestionModelWithSource(stubEngine(), { model: null }, { mode: 'full' });
      expect(r).toEqual({ model: 'anthropic:claude-opus-5-5', source: 'tier_default' });
      expect(chatKeyAvailable(r.model)).toBe(false);
    });
  });

  test('non-full (incremental or omitted) mode is unaffected even when PARTICLE_API_KEY is configured', async () => {
    await withEnv({
      ...CLEAN_ENV,
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }, async () => {
      expect(await resolveQuestionModelWithSource(stubEngine(), { model: null }, { mode: 'incremental' }))
        .toEqual({ model: 'anthropic:claude-opus-5-5', source: 'tier_default' });
      expect(await resolveQuestionModelWithSource(stubEngine(), { model: null }))
        .toEqual({ model: 'anthropic:claude-opus-5-5', source: 'tier_default' });
      expect(await resolveQuestionModel(stubEngine(), { model: null }))
        .toBe('anthropic:claude-opus-5-5');
    });
  });

  test('particle:particle-1 is canonically priced and fits tight standing-question budgets', () => {
    expect(STANDING_QUESTIONS_FULL_MEASURED_DEFAULT).toBe('particle:particle-1');
    expect(canonicalLookup(STANDING_QUESTIONS_FULL_MEASURED_DEFAULT)).toEqual({ input: 0.25, output: 1.00 });
    const dir = mkdtempSync(join(tmpdir(), 'pq-budget-'));
    try {
      const meter = new BudgetMeter({ budgetUsd: 0.05, phase: 'standing_questions', auditPath: join(dir, 'meter.jsonl') });
      const check = meter.check({
        modelId: STANDING_QUESTIONS_FULL_MEASURED_DEFAULT,
        estimatedInputTokens: EST_INPUT_TOKENS,
        maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
        label: 'standing_questions:test',
      });
      expect(check.allowed).toBe(true);
      expect(check.unpriced).toBeUndefined();
      expect(check.estimatedCostUsd).toBeLessThan(0.02);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('gbrain-evals#768 retrieval defaults stay intact: rerank-3-lite ON, subquery_fusion and expansion opt-in OFF', () => {
    expect(DEFAULT_RERANKER_MODEL).toBe('voyage:rerank-3-lite');
    expect(DEFAULT_SUBQUERY_FUSION).toBe('legacy_sum');
    expect(MODE_BUNDLES.balanced.reranker_enabled).toBe(true);
    expect(MODE_BUNDLES.balanced.reranker_model).toBe('voyage:rerank-3-lite');
    expect(MODE_BUNDLES.balanced.expansion).toBe(false);
    expect(MODE_BUNDLES.balanced.subquery_fusion).toBe('legacy_sum');
    expect(MODE_BUNDLES.tokenmax.reranker_enabled).toBe(true);
    expect(MODE_BUNDLES.tokenmax.expansion).toBe(false);
    expect(MODE_BUNDLES.tokenmax.subquery_fusion).toBe('legacy_sum');
    expect(MODE_BUNDLES.conservative.expansion).toBe(false);
    expect(MODE_BUNDLES.conservative.subquery_fusion).toBe('legacy_sum');
  });
});

describe('standing-questions mode:full particle-1 default (integration)', () => {
  let engine: PGLiteEngine;
  let testHome: string;

  beforeAll(async () => {
    testHome = mkdtempSync(join(tmpdir(), 'pq-particle-home-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterEach(async () => {
    __setChatTransportForTests(null);
    await engine.executeRaw(
      "DELETE FROM config WHERE key IN ('models.standing_questions', 'models.auto_think', 'models.tier.deep', 'models.default', 'cycle.standing_questions.budget_usd', 'cycle.standing_questions.cooldown_days')",
    );
  });

  afterAll(async () => {
    __setChatTransportForTests(null);
    await engine?.disconnect();
    if (testHome) rmSync(testHome, { recursive: true, force: true });
  }, 60_000);

  const integrationEnv = (extra: Record<string, string | undefined> = {}) => ({
    ...CLEAN_ENV,
    GBRAIN_HOME: testHome,
    ...extra,
  });

  test('refreshQuestion --full / full:true selects particle:particle-1 when PARTICLE_API_KEY is set, while incremental keeps deep tier', async () => {
    const s = await seedBrain(engine);
    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      // Initial pin answer is always full mode -> particle:particle-1
      const firstChat = recordingChat();
      const pinned = await pinQuestion(
        localCtx(engine, s.sourceId),
        { question: QUESTION, scope: { entity: ENTITY } },
        { chat: firstChat.fn },
      );
      expect(pinned.receipt.freshness).toBe('fresh');
      expect(firstChat.requests).toHaveLength(1);
      expect(firstChat.requests[0]!.model).toBe('particle:particle-1');
      expect(pinned.receipt.refresh).toMatchObject({ status: 'published', mode: 'full' });

      // Monotonic question with an existing answer + non-full refresh -> incremental keeps deep tier default
      const incChat = recordingChat();
      const incReceipt = await refreshQuestion(
        localCtx(engine, s.sourceId),
        { id: pinned.receipt.id, full: false },
        { chat: incChat.fn },
      );
      expect(incReceipt.refresh).toMatchObject({ status: 'published', mode: 'incremental' });
      expect(incChat.requests).toHaveLength(1);
      expect(incChat.requests[0]!.model).toBe('anthropic:claude-opus-5-5');

      // Explicit full:true refresh -> particle:particle-1
      const fullChat = recordingChat();
      const fullReceipt = await refreshQuestion(
        localCtx(engine, s.sourceId),
        { id: pinned.receipt.id, full: true },
        { chat: fullChat.fn },
      );
      expect(fullReceipt.refresh).toMatchObject({ status: 'published', mode: 'full' });
      expect(fullChat.requests).toHaveLength(1);
      expect(fullChat.requests[0]!.model).toBe('particle:particle-1');

      // Explicit models.standing_questions override wins on full:true
      await engine.setConfig('models.standing_questions', 'anthropic:claude-sonnet-5-5');
      const pinnedModelChat = recordingChat();
      const overrideReceipt = await refreshQuestion(
        localCtx(engine, s.sourceId),
        { id: pinned.receipt.id, full: true },
        { chat: pinnedModelChat.fn },
      );
      expect(overrideReceipt.refresh).toMatchObject({ status: 'published', mode: 'full' });
      expect(pinnedModelChat.requests[0]!.model).toBe('anthropic:claude-sonnet-5-5');

      // Per-pin model override wins over both particle-1 and models.standing_questions
      const { slug } = parseQuestionId(pinned.receipt.id, s.sourceId)!;
      await engine.executeRaw('UPDATE pinned_questions SET model = $1 WHERE source_id = $2 AND slug = $3', ['anthropic:claude-opus-5-5', s.sourceId, slug]);
      const pinOverrideChat = recordingChat();
      const pinOverrideOutcome = await refreshPin(engine, s.sourceId, slug, {
        trigger: 'manual',
        full: true,
        chat: pinOverrideChat.fn,
        leaseOwner: 'test',
      });
      expect(pinOverrideOutcome).toMatchObject({ status: 'published', mode: 'full' });
      expect(pinOverrideChat.requests[0]!.model).toBe('anthropic:claude-opus-5-5');
    });
  });

  test('cycle standing_questions phase uses particle:particle-1 for full refresh when PARTICLE_API_KEY is set and falls back cleanly when absent', async () => {
    const s1 = await seedBrain(engine);
    const s2 = await seedBrain(engine);
    // Defer pinning so the cycle phase runs the initial (mode:full) refresh
    const p1 = await pinQuestion(localCtx(engine, s1.sourceId), { question: 'Who leads acme-example now?', scope: { entity: ENTITY }, defer: true });
    await engine.executeRaw("UPDATE pinned_questions SET state = 'archived' WHERE source_id <> $1", [s1.sourceId]);

    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      const chat = recordingChat();
      const phase = await runPhaseStandingQuestions(engine, { dryRun: false, chat: chat.fn });
      expect(phase.details).toMatchObject({ refreshed: 1 });
      expect(chat.requests).toHaveLength(1);
      expect(chat.requests[0]!.model).toBe('particle:particle-1');
      const { slug } = parseQuestionId(p1.receipt.id, s1.sourceId)!;
      expect((await getPin(engine, s1.sourceId, slug))?.answer_model).toBe('particle:particle-1');
    });

    // Without PARTICLE_API_KEY, cycle phase falls back cleanly to deep tier (Opus 5.5)
    const p2 = await pinQuestion(localCtx(engine, s2.sourceId), { question: 'Who leads acme-example now?', scope: { entity: ENTITY }, defer: true });
    await engine.executeRaw("UPDATE pinned_questions SET state = 'archived' WHERE source_id <> $1", [s2.sourceId]);

    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
    }), async () => {
      const chat = recordingChat();
      const phase = await runPhaseStandingQuestions(engine, { dryRun: false, chat: chat.fn });
      expect(phase.details).toMatchObject({ refreshed: 1 });
      expect(chat.requests).toHaveLength(1);
      expect(chat.requests[0]!.model).toBe('anthropic:claude-opus-5-5');
      const { slug } = parseQuestionId(p2.receipt.id, s2.sourceId)!;
      expect((await getPin(engine, s2.sourceId, slug))?.answer_model).toBe('anthropic:claude-opus-5-5');
    });
  });

  test('Particle-only install (no Anthropic/OpenAI key) passes pre-checks, tight budget, receipt, and gateway call on mode:full', async () => {
    const s = await seedBrain(engine);
    await engine.setConfig('cycle.standing_questions.budget_usd', '0.05');
    const seenModels: string[] = [];
    __setChatTransportForTests(async (opts: ChatOpts): Promise<ChatResult> => {
      seenModels.push(opts.model ?? '');
      const user = String(opts.messages[opts.messages.length - 1]?.content ?? '');
      const text = stubAnswer(user);
      return {
        text,
        blocks: [{ type: 'text', text }],
        stopReason: 'end',
        model: opts.model ?? 'particle:particle-1',
        providerId: 'particle',
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0, cache_creation_tokens: 0 },
      };
    });

    await withEnv(integrationEnv({
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      const deferred = await pinQuestion(localCtx(engine, s.sourceId), { question: QUESTION, scope: { entity: ENTITY }, defer: true });
      const statusBefore = await questionStatus(localCtx(engine, s.sourceId), { id: deferred.receipt.id });
      expect(statusBefore.blocked_reason).not.toBe('no_model_key');

      const refreshed = await refreshQuestion(localCtx(engine, s.sourceId), { id: deferred.receipt.id, full: true });
      expect(refreshed.freshness).toBe('fresh');
      expect(refreshed.blocked_reason).toBeNull();
      expect(refreshed.refresh).toMatchObject({ status: 'published', mode: 'full' });
      expect(seenModels).toEqual(['particle:particle-1']);
    });
  });

  test('auto-full refresh triggered by deleted evidence selects particle:particle-1 without explicit --full', async () => {
    const s = await seedBrain(engine);
    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      const pinned = await pinQuestion(
        localCtx(engine, s.sourceId),
        { question: QUESTION, scope: { entity: ENTITY } },
        { chat: recordingChat().fn },
      );
      // Soft-delete a cited page so evaluation.needsFull becomes true
      await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'notes/widget-plan'", [s.sourceId]);
      const chat = recordingChat();
      const refreshed = await refreshQuestion(
        localCtx(engine, s.sourceId),
        { id: pinned.receipt.id },
        { chat: chat.fn },
      );
      expect(refreshed.refresh).toMatchObject({ status: 'published', mode: 'full' });
      expect(chat.requests).toHaveLength(1);
      expect(chat.requests[0]!.model).toBe('particle:particle-1');
    });
  });

  test('concurrent evidence deletion during retrieve flips incremental to full and switches to particle:particle-1', async () => {
    const s = await seedBrain(engine);
    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      const pinned = await pinQuestion(
        localCtx(engine, s.sourceId),
        { question: QUESTION, scope: { entity: ENTITY } },
        { chat: recordingChat().fn },
      );
      const { slug } = parseQuestionId(pinned.receipt.id, s.sourceId)!;
      const chat = recordingChat();
      const outcome = await refreshPin(engine, s.sourceId, slug, {
        trigger: 'manual',
        chat: chat.fn,
        leaseOwner: 'test',
        hooks: {
          afterRetrieve: async () => {
            await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'notes/widget-plan'", [s.sourceId]);
          },
        },
      });
      // Either published in full mode with particle-1 or conflict (if widget-plan was cited), but model call MUST have used particle:particle-1
      expect(['published', 'conflict']).toContain(outcome.status);
      expect(chat.requests).toHaveLength(1);
      expect(chat.requests[0]!.model).toBe('particle:particle-1');
    });
  });

  test('gbrain models reports particle:particle-1 measured default when PARTICLE_API_KEY is set and deep tier when absent', async () => {
    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      const report = await buildModelsReport(engine);
      const row = report.per_task.find(r => r.key === 'models.standing_questions')!;
      expect(row).toMatchObject({ resolved: 'particle:particle-1', source: 'measured default (full)' });

      await engine.setConfig('models.standing_questions', 'anthropic:claude-sonnet-5-5');
      const pinnedReport = await buildModelsReport(engine);
      expect(pinnedReport.per_task.find(r => r.key === 'models.standing_questions'))
        .toMatchObject({ resolved: 'anthropic:claude-sonnet-5-5', source: 'config: models.standing_questions' });
    });

    await engine.executeRaw("DELETE FROM config WHERE key = 'models.standing_questions'");
    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
    }), async () => {
      const report = await buildModelsReport(engine);
      const row = report.per_task.find(r => r.key === 'models.standing_questions')!;
      expect(row).toMatchObject({ resolved: 'anthropic:claude-opus-5-5', source: 'tier.deep' });
    });
  });
});
