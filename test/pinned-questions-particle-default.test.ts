/**
 * GST-5627 (LHF-D): Default particle:particle-1 on mode:'full' standing-question
 * refreshes when unpinned and PARTICLE_API_KEY is configured, with seamless
 * fallback when Particle credentials are absent, explicit override precedence,
 * non-'full' ('incremental') mode untouched, and retrieval defaults preserved.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openEngine, withEngineScope, type EngineSettings } from '../src/core/engine-open.ts';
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

  test('configured local file-plane chat_model pin (Ollama) is not overridden by PARTICLE_API_KEY on full refresh', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-ollama-pin-'));
    try {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', chat_model: 'ollama:llama3' }));
      await withEnv({
        ...CLEAN_ENV,
        GBRAIN_HOME: home,
        PARTICLE_API_KEY: TEST_KEY,
      }, async () => {
        const res = await resolveQuestionModelWithSource(stubEngine(), { model: null }, { mode: 'full' });
        expect(res.model).toBe('ollama:llama3');
        expect(res.source).toBe('tier_default');
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('BudgetMeter reserves once for the final model on both full->incremental and incremental->full flips', async () => {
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

      // 1) Full -> incremental flip under a $0.20 cap (Opus estimate ~$0.19584, Particle ~$0.010192):
      // double-charging both ($0.206032) would wrongly fail; reserving once for Opus succeeds.
      await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'notes/widget-plan'", [s.sourceId]);
      const fullToIncMeter = new BudgetMeter({ budgetUsd: 0.20, phase: 'standing_questions', auditPath: join(testHome, 'full-to-inc.jsonl') });
      const chat1 = recordingChat();
      const out1 = await refreshPin(engine, s.sourceId, slug, {
        trigger: 'manual',
        chat: chat1.fn,
        meter: fullToIncMeter,
        leaseOwner: 'test',
        hooks: {
          afterRetrieve: async () => {
            await engine.executeRaw("UPDATE pages SET deleted_at = NULL WHERE source_id = $1 AND slug = 'notes/widget-plan'", [s.sourceId]);
          },
        },
      });
      expect(out1.status).toBe('published');
      expect(chat1.requests).toHaveLength(1);
      expect(chat1.requests[0]!.model).toBe('anthropic:claude-opus-5-5');
      expect(fullToIncMeter.totalSpent).toBeLessThanOrEqual(0.20);

      // 2) Incremental ($0 override) -> full (paid particle-1) under a $0.00 cap:
      // fresh pin citing notes/widget-plan, then delete it during retrieve so mode flips to full
      // and the post-retrieve budget check denies before submitting the paid Particle call.
      const s2 = await seedBrain(engine);
      const pinned2 = await pinQuestion(
        localCtx(engine, s2.sourceId),
        { question: QUESTION, scope: { entity: ENTITY } },
        { chat: recordingChat().fn },
      );
      const { slug: slug2 } = parseQuestionId(pinned2.receipt.id, s2.sourceId)!;
      const incToFullMeter = new BudgetMeter({
        budgetUsd: 0,
        phase: 'standing_questions',
        pricingOverrides: { 'anthropic:claude-opus-5-5': { input: 0, output: 0 } },
        auditPath: join(testHome, 'inc-to-full.jsonl'),
      });
      const chat2 = recordingChat();
      let retrieveRan = false;
      const out2 = await refreshPin(engine, s2.sourceId, slug2, {
        trigger: 'manual',
        chat: chat2.fn,
        meter: incToFullMeter,
        leaseOwner: 'test',
        hooks: {
          afterRetrieve: async () => {
            retrieveRan = true;
            await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'notes/widget-plan'", [s2.sourceId]);
          },
        },
      });
      expect(retrieveRan).toBe(true);
      expect(out2).toMatchObject({ status: 'blocked', blocked_reason: 'budget_exhausted' });
      expect(chat2.requests).toHaveLength(0);
    });
  });

  test('standing_questions cycle continues past incremental no_model_key / budget_exhausted to refresh due full-mode pins', async () => {
    const s = await seedBrain(engine);
    // Seed an already-answered monotonic pin (next refresh is incremental) plus a second never-answered pin (full)
    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      const incPin = await pinQuestion(
        localCtx(engine, s.sourceId),
        { question: QUESTION, scope: { entity: ENTITY } },
        { chat: recordingChat().fn },
      );
      const fullPin = await pinQuestion(
        localCtx(engine, s.sourceId),
        { question: 'Who currently manages widget inventory at acme-example?', scope: { entity: ENTITY } },
        { chat: recordingChat().fn },
      );
      expect(incPin.receipt.freshness).toBe('fresh');
      expect(fullPin.receipt.freshness).toBe('fresh');
    });

    // Tight $0.05 budget with both keys: incremental Opus (~$0.20) is budget_exhausted, full Particle (~$0.01) still runs!
    await engine.setConfig('cycle.standing_questions.budget_usd', '0.05');
    const pins = await engine.executeRaw<{ id: number; slug: string; question: string }>(
      'SELECT id, slug, question FROM pinned_questions WHERE source_id = $1 ORDER BY id',
      [s.sourceId],
    );
    const fullPinRow = pins.find(p => p.question.includes('inventory'))!;
    const incPinRow = pins.find(p => !p.question.includes('inventory'))!;
    await engine.executeRaw(
      "UPDATE pinned_questions SET last_attempt_at = now() - interval '2 days', watermark_generation = 0 WHERE id = $1",
      [fullPinRow.id],
    );
    await engine.executeRaw(
      "UPDATE pinned_questions SET last_attempt_at = now() - interval '5 days', watermark_generation = 0 WHERE id = $1",
      [incPinRow.id],
    );

    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      const chat = recordingChat();
      const phase = await runPhaseStandingQuestions(engine, { dryRun: false, chat: chat.fn });
      const details = phase.details as { outcomes: Array<{ id: string; status: string }>; refreshed: number; blocked: number };
      expect(details.outcomes[0]?.status).toBe('blocked:budget_exhausted');
      expect(details.refreshed).toBe(1);
      expect(chat.requests).toHaveLength(1);
      expect(chat.requests[0]!.model).toBe('particle:particle-1');
    });

    // Particle-only install (no Anthropic key) with generous budget: incremental pin gets no_model_key, full pin still publishes!
    await engine.setConfig('cycle.standing_questions.budget_usd', '1.00');
    await engine.executeRaw(
      "UPDATE pinned_questions SET last_attempt_at = now() - interval '5 days', watermark_generation = 0 WHERE id = $1",
      [incPinRow.id],
    );
    await engine.executeRaw(
      "UPDATE pinned_questions SET last_attempt_at = now() - interval '2 days', watermark_generation = 0 WHERE id = $1",
      [fullPinRow.id],
    );
    await withEnv(integrationEnv({
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      // Do not pass chat override? Wait: pass chat only to verify model OR test real no_model_key by calling refreshPin?
      // Without chat override, no_model_key triggers on incremental; we intercept gateway chat via __setChatTransportForTests for full!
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
          usage: { input_tokens: 100, output_tokens: 40, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
      try {
        const phase = await runPhaseStandingQuestions(engine, { dryRun: false });
        const details = phase.details as { outcomes: Array<{ id: string; status: string }>; refreshed: number; blocked: number };
        expect(details.outcomes[0]?.status).toBe('blocked:no_model_key');
        expect(details.refreshed).toBe(1);
        expect(seenModels).toEqual(['particle:particle-1']);
      } finally {
        __setChatTransportForTests(null);
      }
    });
  });

  test('receipt preserves answer_too_long from explicit full refresh on a Particle-only install', async () => {
    const s = await seedBrain(engine);
    await withEnv(integrationEnv({
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      const pinned = await pinQuestion(
        localCtx(engine, s.sourceId),
        { question: QUESTION, scope: { entity: ENTITY } },
        { chat: recordingChat().fn },
      );
      expect(pinned.receipt.freshness).toBe('fresh');

      // Explicit full refresh hits output cap while the previous answer stays fresh
      const truncatedChat: QuestionChatFn = async (req) => ({
        text: '{"sentences":[]}',
        usage: { input_tokens: 200, output_tokens: req.maxTokens },
        model: req.model,
        truncated: true,
      });
      const failed = await refreshQuestion(
        localCtx(engine, s.sourceId),
        { id: pinned.receipt.id, full: true },
        { chat: truncatedChat },
      );
      expect(failed.refresh).toMatchObject({ status: 'failed' });

      // Receipt predicts incremental next attempt (no Anthropic key), yet must still report answer_too_long
      const status = await questionStatus(localCtx(engine, s.sourceId), { id: pinned.receipt.id });
      expect(status.blocked_reason).toBe('answer_too_long');
      expect(status.fix?.argv).toContain('cycle.standing_questions.max_output_tokens');
    });
  });

  test('embedded engine uses its own scoped AI providers rather than host PARTICLE_API_KEY', async () => {
    const anthropicSettings: EngineSettings = {
      embedded_core: true,
      engine: 'pglite',
      database: {},
      host: { id: randomUUID() },
      ai: { providers: { anthropic: { apiKey: TEST_KEY } } },
    };
    const particleSettings: EngineSettings = {
      embedded_core: true,
      engine: 'pglite',
      database: {},
      host: { id: randomUUID() },
      ai: { providers: { particle: { apiKey: TEST_KEY } } },
    };
    const anthropicEngine = await openEngine(anthropicSettings);
    const particleEngine = await openEngine(particleSettings);
    try {
      await anthropicEngine.initSchema();
      await particleEngine.initSchema();

      // Host has PARTICLE_API_KEY, but anthropicEngine is scoped to anthropic only -> must NOT pick Particle
      await withEnv({ ...CLEAN_ENV, PARTICLE_API_KEY: TEST_KEY }, async () => {
        const res = await withEngineScope(anthropicEngine, () =>
          resolveQuestionModelWithSource(anthropicEngine, { model: null }, { mode: 'full' }),
        );
        expect(res.model).toBe('anthropic:claude-opus-5-5');
        expect(res.source).toBe('tier_default');
      });

      // Host has NO PARTICLE_API_KEY, but particleEngine is scoped with particle -> MUST pick Particle
      await withEnv({ ...CLEAN_ENV }, async () => {
        const res = await withEngineScope(particleEngine, () =>
          resolveQuestionModelWithSource(particleEngine, { model: null }, { mode: 'full' }),
        );
        expect(res.model).toBe('particle:particle-1');
        expect(res.source).toBe('measured_default');
      });
    } finally {
      await anthropicEngine.disconnect();
      await particleEngine.disconnect();
    }
  });

  test('embedded engine with explicit settings.ai.models.chat returns that pinned model instead of host tier default', async () => {
    const particlePinned = await openEngine({
      embedded_core: true,
      engine: 'pglite',
      database: {},
      host: { id: randomUUID() },
      ai: {
        providers: { particle: { apiKey: TEST_KEY } },
        models: { chat: 'particle:particle-1' },
      },
    });
    const ollamaPinned = await openEngine({
      embedded_core: true,
      engine: 'pglite',
      database: {},
      host: { id: randomUUID() },
      ai: {
        providers: { ollama: {}, particle: { apiKey: TEST_KEY } },
        models: { chat: 'ollama:llama3' },
      },
    });
    try {
      await particlePinned.initSchema();
      await ollamaPinned.initSchema();
      await withEnv({ ...CLEAN_ENV }, async () => {
        const pFull = await withEngineScope(particlePinned, () =>
          resolveQuestionModelWithSource(particlePinned, { model: null }, { mode: 'full' }),
        );
        expect(pFull.model).toBe('particle:particle-1');

        const oFull = await withEngineScope(ollamaPinned, () =>
          resolveQuestionModelWithSource(ollamaPinned, { model: null }, { mode: 'full' }),
        );
        expect(oFull.model).toBe('ollama:llama3');
      });
    } finally {
      await particlePinned.disconnect();
      await ollamaPinned.disconnect();
    }
  });

  test('standing_questions cycle skips subsequent unaffordable pins without stamping cooldown while still running affordable full pins', async () => {
    const s = await seedBrain(engine);
    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      await pinQuestion(localCtx(engine, s.sourceId), { question: QUESTION, scope: { entity: ENTITY } }, { chat: recordingChat().fn });
      await pinQuestion(localCtx(engine, s.sourceId), { question: 'Where does acme-example store spare parts?', scope: { entity: ENTITY } }, { chat: recordingChat().fn });
      await pinQuestion(localCtx(engine, s.sourceId), { question: 'Who currently oversees acme-example quality?', scope: { entity: ENTITY } }, { chat: recordingChat().fn });
    });

    const pins = await engine.executeRaw<{ id: number; question: string }>(
      'SELECT id, question FROM pinned_questions WHERE source_id = $1 ORDER BY id',
      [s.sourceId],
    );
    const inc1 = pins.find(p => p.question === QUESTION)!;
    const inc2 = pins.find(p => p.question.includes('spare parts'))!;
    const full3 = pins.find(p => p.question.includes('currently oversees'))!;

    const oldDate2 = new Date(Date.now() - 4 * 86_400_000);
    await engine.executeRaw("UPDATE pinned_questions SET last_attempt_at = now() - interval '5 days', watermark_generation = 0 WHERE id = $1", [inc1.id]);
    await engine.executeRaw('UPDATE pinned_questions SET last_attempt_at = $1, watermark_generation = 0 WHERE id = $2', [oldDate2, inc2.id]);
    await engine.executeRaw("UPDATE pinned_questions SET last_attempt_at = now() - interval '2 days', watermark_generation = 0 WHERE id = $1", [full3.id]);

    // $0.05 cap: inc1 hits budget_exhausted, inc2 is unaffordable and must NOT have last_attempt_at stamped, full3 (Particle ~$0.01) still publishes
    await engine.setConfig('cycle.standing_questions.budget_usd', '0.05');
    await withEnv(integrationEnv({
      ANTHROPIC_API_KEY: TEST_KEY,
      PARTICLE_API_KEY: TEST_KEY,
    }), async () => {
      const chat = recordingChat();
      const phase = await runPhaseStandingQuestions(engine, { dryRun: false, chat: chat.fn });
      const details = phase.details as { refreshed: number; blocked: number; outcomes: Array<{ id: string; status: string }> };
      const ownOutcomes = details.outcomes.filter(o => o.id.startsWith(`${s.sourceId}:`));
      expect(details.refreshed).toBe(1);
      expect(ownOutcomes.filter(o => o.status === 'blocked:budget_exhausted')).toHaveLength(1);
      expect(ownOutcomes.filter(o => o.status === 'published')).toHaveLength(1);
      expect(chat.requests).toHaveLength(1);
      expect(chat.requests[0]!.model).toBe('particle:particle-1');

      const [inc2After] = await engine.executeRaw<{ last_attempt_at: Date; last_error: string | null }>(
        'SELECT last_attempt_at, last_error FROM pinned_questions WHERE id = $1',
        [inc2.id],
      );
      expect(inc2After!.last_attempt_at.getTime()).toBe(oldDate2.getTime());
      expect(inc2After!.last_error).toBeNull();
    });
  });
});
