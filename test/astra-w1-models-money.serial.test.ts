/**
 * GST-6560 (Astra W1: J1, J2, J3, J4) — Red-first reproduction and verification suite.
 *
 * Covers:
 * - J1: Same model setting = same provider across boot, consent, and execution;
 *       slash-delimited local models (ollama/llama3, ollama/qwen3-embedding:8b) never
 *       silently fall back to Anthropic/OpenAI.
 * - J2: Mode-aware image/OCR consent, preflight cap enforcement, --no-images opt-out,
 *       and --background --images metering parity.
 * - J3: Prompt-cache pricing parity (5m/1h writes, cache reads, inputTokenDetails-only,
 *       long-prompt threshold, pricing.overrides, unknown usage, concurrent reservations)
 *       verified against BOTH BudgetTracker AND real PGLite chat_usage_log readback.
 * - J4: pricing.overrides honored across reindex, reindex-code (--max-usd alias),
 *       embed-consent, and BudgetTracker; positive micro-caps never rounded to $0.00.
 *
 * Serial because configureGateway / resetGateway / __setGenerateTextTransportForTests
 * mutate module-level gateway state.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  chat,
  configureGateway,
  getChatModel,
  getExpansionModel,
  reconfigureGatewayWithEngine,
  resetGateway,
  withBudgetTracker,
  __setGenerateTextTransportForTests,
} from '../src/core/ai/gateway.ts';
import { parseModelId, resolveRecipe, embeddingDimsForModel } from '../src/core/ai/model-resolver.ts';
import { splitProviderModelId } from '../src/core/model-id.ts';
import { AIConfigError, modelNotFoundFix } from '../src/core/ai/errors.ts';
import { mergeDbPlaneConfig } from '../src/cli/db-plane-config.ts';
import { normalizeChatSdkUsage } from '../src/core/budget/chat-pricing.ts';
import { sdkInvocationUsage } from '../src/core/ai/invocation-guard.ts';
import { keptEmbeddingNotice } from '../src/commands/init-embedding-plane.ts';
import {
  embeddingProviderIsFree,
  estimateEmbedBackfillUsd,
  planEmbedBackfill,
  requireEmbedBackfillConsent,
} from '../src/core/embed-consent.ts';
import { run as runEmbedCli } from '../src/cli/commands/embed.ts';
import { heldApprovalUsd } from '../src/core/held-embedding.ts';
import { parseReindexCodeDelegateArgs } from '../src/commands/reindex-code-delegate.ts';
import { runSources } from '../src/commands/sources.ts';
import { importImageFile } from '../src/core/import-file.ts';
import {
  makeEngineChatUsageSink,
  registerChatUsageSink,
  estimateChatCostUsd,
} from '../src/core/ai/chat-usage.ts';
import { BudgetTracker, loadPricingOverrides } from '../src/core/budget/budget-tracker.ts';
import { estimateReindexSpend, requireReindexConsent } from '../src/core/reindex-consent.ts';
import { runReindexCode, runReindexCodeCli } from '../src/commands/reindex-code.ts';
import { createBudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { currentExitCode, setCliExitVerdict } from '../src/core/cli-force-exit.ts';
import { BUDGET_STOP_EXIT_CODE } from '../src/core/exit-codes.ts';
import { resolveEffectiveChatModel } from '../src/core/model-config.ts';
import { withEnv } from './helpers/with-env.ts';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const origFetch = globalThis.fetch;

describe('Astra W1 — J1: local/slash model identity parity', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
    resetGateway();
  });

  beforeEach(async () => {
    resetGateway();
    await engine.executeRaw(
      "DELETE FROM config WHERE key IN ('models.chat', 'models.expansion', 'chat_model', 'expansion_model', 'models.embedding')",
    );
  });

  test('parseModelId and splitProviderModelId split on earliest delimiter for ollama/model:tag and openrouter:org/model', () => {
    expect(splitProviderModelId('ollama/llama3')).toEqual({ provider: 'ollama', model: 'llama3' });
    expect(splitProviderModelId('ollama/llama3:8b')).toEqual({ provider: 'ollama', model: 'llama3:8b' });
    expect(splitProviderModelId('ollama/qwen3-embedding:8b')).toEqual({
      provider: 'ollama',
      model: 'qwen3-embedding:8b',
    });
    expect(splitProviderModelId('openrouter:anthropic/claude-sonnet-4-6')).toEqual({
      provider: 'openrouter',
      model: 'anthropic/claude-sonnet-4-6',
    });

    expect(parseModelId('ollama/llama3:8b')).toEqual({ providerId: 'ollama', modelId: 'llama3:8b' });
    expect(parseModelId('ollama/qwen3-embedding:8b')).toEqual({
      providerId: 'ollama',
      modelId: 'qwen3-embedding:8b',
    });
    expect(parseModelId('openrouter:anthropic/claude-sonnet-4-6')).toEqual({
      providerId: 'openrouter',
      modelId: 'anthropic/claude-sonnet-4-6',
    });
    const nomic = resolveRecipe('ollama/nomic-embed-text');
    expect(embeddingDimsForModel(nomic.recipe, 'ollama/nomic-embed-text')).toBe(768);
    const qwen = resolveRecipe('ollama/qwen3-embedding:8b');
    expect(embeddingDimsForModel(qwen.recipe, 'ollama/qwen3-embedding:8b')).toBe(4096);
  });

  test('reconfigureGatewayWithEngine keeps ollama/llama3 and ollama/llama3:8b on ollama even when ANTHROPIC_API_KEY is set', async () => {
    await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test-unused', OPENAI_API_KEY: undefined }, async () => {
      configureGateway({
        chat_model: 'anthropic:claude-sonnet-4-6',
        expansion_model: 'anthropic:claude-haiku-4-5',
        env: { ANTHROPIC_API_KEY: 'sk-ant-test-unused' },
      });
      await engine.setConfig('models.chat', 'ollama/llama3');
      await engine.setConfig('models.expansion', 'ollama/llama3:8b');

      await reconfigureGatewayWithEngine(engine);

      expect(getChatModel()).toBe('ollama:llama3');
      expect(getExpansionModel()).toBe('ollama:llama3:8b');
    });
  });

  test('GBRAIN_MODEL pins chat and expansion to Ollama even on OpenRouter bases', async () => {
    await withEnv({ GBRAIN_MODEL: 'ollama/llama3:8b' }, async () => {
      configureGateway({
        chat_model: 'openrouter:anthropic/claude-sonnet-5-5',
        expansion_model: 'openrouter:anthropic/claude-haiku-5-5',
        env: { OPENROUTER_API_KEY: 'unused' },
      });
      await reconfigureGatewayWithEngine(engine);
      expect([getChatModel(), getExpansionModel()]).toEqual(['ollama:llama3:8b', 'ollama:llama3:8b']);
    });
  });

  test('reconfigureGatewayWithEngine throws AIConfigError on unknown slash provider typo instead of prefixing anthropic:', async () => {
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test-unused' },
    });
    await engine.setConfig('models.chat', 'ollmaa/llama3');

    await expect(reconfigureGatewayWithEngine(engine)).rejects.toThrow();
  });

  test('consent, init notice, and error recovery treat slash-delimited ollama models as local/ollama', async () => {
    expect(await embeddingProviderIsFree('ollama/nomic-embed-text')).toBe(true);
    expect(await embeddingProviderIsFree('ollama/qwen3-embedding:8b')).toBe(true);

    const notice = keptEmbeddingNotice({ model: 'ollama/nomic-embed-text', dimensions: 768 });
    expect(notice).not.toContain('openai:');

    const fix = modelNotFoundFix('chat(ollama/llama3)');
    expect(fix).toContain('ollama');
  });
});

describe('Astra W1 — J2: mode-aware image/OCR consent, --no-images, and preflight caps', () => {
  let engine: PGLiteEngine;
  let dir: string;
  let voyageCalls = 0;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    dir = mkdtempSync(join(tmpdir(), 'w1-j2-img-'));
    mkdirSync(join(dir, 'photos'));
    await runSources(engine, ['add', 'img-w1', '--path', dir, '--no-federated', '--force']);
    writeFileSync(join(dir, 'photos/board.png'), PNG_1X1);
    await importImageFile(engine, join(dir, 'photos/board.png'), 'photos/board.png', {
      noEmbed: true,
      sourceId: 'img-w1',
    });
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = origFetch;
    resetGateway();
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    voyageCalls = 0;
    await engine.executeRaw('UPDATE content_chunks SET embedding_image = NULL');
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('voyage')) {
        voyageCalls++;
        return new Response(
          JSON.stringify({
            data: [{ embedding: Array.from({ length: 1024 }, () => 0.1), index: 0 }],
            model: 'voyage-multimodal-3',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ embedding: Array.from({ length: 1536 }, () => 0.1), index: 0 }],
          embeddings: [Array.from({ length: 1536 }, () => 0.1)],
          model: 'nomic-embed-text',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    configureGateway({
      embedding_model: 'ollama:nomic-embed-text',
      embedding_multimodal_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1536,
      env: { VOYAGE_API_KEY: 'test-voyage-key' },
    });
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    resetGateway();
  });

  const makeCliCtx = () => ({ SELECTED_CONFIG_BY_ENGINE: new WeakMap() } as any);

  async function runEmbedCaptured(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const prevVerdict = currentExitCode();
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origOutWrite = process.stdout.write.bind(process.stdout);
    const origErrWrite = process.stderr.write.bind(process.stderr);
    console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
    console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
    process.stdout.write = ((chunk: unknown) => { out.push(String(chunk)); return true; }) as any;
    process.stderr.write = ((chunk: unknown) => { err.push(String(chunk)); return true; }) as any;
    try {
      setCliExitVerdict(0);
      await runEmbedCli(engine, args, makeCliCtx());
      return { exitCode: currentExitCode() ?? 0, stdout: out.join('\n'), stderr: err.join('\n') };
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.stdout.write = origOutWrite;
      process.stderr.write = origErrWrite;
      setCliExitVerdict(prevVerdict ?? 0);
    }
  }

  test('free local text + paid Voyage multimodal + 1 stale image: plain embed --stale requires consent (exit 3) with 0 provider calls', async () => {
    await engine.setConfig('sync.cost_gate_min_usd', '0'); // one image costs less than the amount above which GBrain asks
    await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: undefined, GBRAIN_NON_INTERACTIVE: '1' }, async () => {
      const { exitCode, stdout, stderr } = await runEmbedCaptured(['--stale', '--source', 'img-w1', '--json']);
      expect(exitCode).toBe(3);
      expect(voyageCalls).toBe(0);
      const raw = (stdout.trim() || stderr.trim());
      const payload = JSON.parse(raw);
      expect(payload.code).toBe('confirmation_required');
      expect(String(payload.user_message ?? '')).toMatch(/image|voyage/i);
      expect(payload.fix?.preview_argv).toContain('--dry-run');
    });
  });

  test('free local text + paid Voyage multimodal + 1 stale image: --max-usd 1e-6 refuses preflight (exit 1) with 0 calls and exact micro-cap formatting', async () => {
    await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: undefined }, async () => {
      const { exitCode, stdout, stderr } = await runEmbedCaptured(['--stale', '--source', 'img-w1', '--max-usd', '0.000001', '--json']);
      expect(exitCode).toBe(1);
      expect(voyageCalls).toBe(0);
      const text = stdout + '\n' + stderr;
      expect(text).toContain('cost_cap_exceeded');
      expect(text).toContain('$0.000001');
      expect(text).not.toMatch(/\$0\.00 cap|cap \$0\.00(?![0-9])/);
      expect(text).toContain('spent: $0.00');
    });
  });

  test('--no-images skips implicit image sweep and stays free on local text provider (exit 0, 0 Voyage calls)', async () => {
    await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: undefined }, async () => {
      const { exitCode } = await runEmbedCaptured(['--stale', '--no-images', '--source', 'img-w1', '--json']);
      expect(exitCode).toBe(0);
      expect(voyageCalls).toBe(0);
    });
  });

  test('--background --images does not drop costCap to null and refuses preflight under tight --max-usd', async () => {
    await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: undefined }, async () => {
      const { exitCode, stdout, stderr } = await runEmbedCaptured([
        '--stale',
        '--images',
        '--background',
        '--source',
        'img-w1',
        '--max-usd',
        '0.000001',
        '--json',
      ]);
      expect(exitCode).toBe(1);
      expect(voyageCalls).toBe(0);
      const text = stdout + '\n' + stderr;
      expect(text).toContain('cost_cap_exceeded');
      expect(text).toContain('$0.000001');
    });
  });

  test('embed --help documents --no-images and avoids blanket local-provider exception', async () => {
    const { exitCode, stdout } = await runEmbedCaptured(['--help']);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('--no-images');
    expect(stdout).toMatch(/local text providers need no approval when no paid image or OCR/i);
  });

  test('estimateEmbedBackfillUsd includes stale image cost when multimodal is enabled', async () => {
    await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: undefined }, async () => {
      const est = await estimateEmbedBackfillUsd(engine, { sourceId: 'img-w1' });
      expect(est).not.toBeNull();
      expect(est!).toBeGreaterThan(0);
    });
  });

  test('0 stale images on free local text does NOT trigger implicit image consent ask', async () => {
    await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: undefined }, async () => {
      const cleanEngine = new PGLiteEngine();
      await cleanEngine.connect({});
      await cleanEngine.initSchema();
      try {
        const res = await requireEmbedBackfillConsent(cleanEngine, {
          command: 'embed',
          argv: ['gbrain', 'embed', '--stale'],
          args: ['--stale', '--json'],
          scope: { all: false },
        });
        expect(res).toBeNull();
      } finally {
        await cleanEngine.disconnect();
      }
    });
  });
});

describe('Astra W1 — J3: prompt-cache pricing parity (BudgetTracker === real PGLite chat_usage_log === hand math)', () => {
  let engine: PGLiteEngine;
  let sink: ReturnType<typeof makeEngineChatUsageSink>;
  let unregister: () => void;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    sink = makeEngineChatUsageSink(engine);
    unregister = registerChatUsageSink(sink);
  }, 60_000);

  afterAll(async () => {
    unregister();
    __setGenerateTextTransportForTests(null);
    resetGateway();
    await engine.disconnect();
  });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM chat_usage_log');
    await engine.executeRaw("DELETE FROM config WHERE key = 'pricing.overrides'");
    __setGenerateTextTransportForTests(null);
    resetGateway();
  });

  async function readLedgerSum(): Promise<{ sum: number; rows: Array<{ cost_usd: number | null; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }> }> {
    await sink.drain(2000);
    const rows = await engine.executeRaw<{
      cost_usd: string | number | null;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
    }>(
      'SELECT cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM chat_usage_log ORDER BY id',
    );
    const parsed = rows.map(r => ({
      cost_usd: r.cost_usd === null ? null : Number(r.cost_usd),
      input_tokens: Number(r.input_tokens),
      output_tokens: Number(r.output_tokens),
      cache_read_tokens: Number(r.cache_read_tokens),
      cache_write_tokens: Number(r.cache_write_tokens),
    }));
    const sum = parsed.reduce((acc, r) => acc + (r.cost_usd ?? 0), 0);
    return { sum, rows: parsed };
  }

  test('5m cache writes: reservation accounts for 1.25x write rate and tracker === PGLite ledger === hand math', async () => {
    // claude-opus-5-5: input=$4.00/M, output=$20.00/M, cache_write(5m)=$5.00/M (1.25x), cache_read=$0.20/M
    configureGateway({
      chat_model: 'anthropic:claude-opus-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    __setGenerateTextTransportForTests(async () => ({
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: {
        inputTokens: 10_000,
        outputTokens: 50,
        inputTokenDetails: {
          noCacheTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 9_900,
        },
      },
    }) as any);

    // 40_000 chars (~10,000 prompt tokens): at 5m write ($5/M) reservation is ~$0.05032 (> $0.04032 uncached).
    // Hand math per call: (100 * 4 + 9_900 * 5 + 50 * 20) / 1e6 = $0.0509.
    // Call 1 settles $0.0509 + Call 2 reserves ~$0.05032 = $0.10122 > $0.085 cap -> blocked BEFORE call 2!
    const tracker = new BudgetTracker({ maxCostUsd: 0.085, label: 'w1-j3-5m' });
    await withBudgetTracker(tracker, async () => {
      await chat({
        system: 'S'.repeat(40_000),
        messages: [{ role: 'user', content: 'hello' }],
        maxTokens: 16,
        cacheSystem: true,
      });
      await expect(
        chat({
          system: 'S'.repeat(40_000),
          messages: [{ role: 'user', content: 'second call should be refused' }],
          maxTokens: 16,
          cacheSystem: true,
        }),
      ).rejects.toThrow(/exceeds --max-cost|budget|cap/i);
    });

    const expectedOne = (100 * 4 + 9_900 * 5 + 50 * 20) / 1_000_000;
    expect(tracker.totalSpent).toBeCloseTo(expectedOne, 10);
    const ledger = await readLedgerSum();
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.sum).toBeCloseTo(expectedOne, 10);
    expect(Math.abs(tracker.totalSpent - ledger.sum)).toBeLessThan(1e-10);
  });

  test('1h cache writes: reservation accounts for 2x write rate and tracker === PGLite ledger === hand math', async () => {
    // claude-opus-5-5: input=$4.00/M -> 1h write = $8.00/M (2x), output=$20.00/M
    configureGateway({
      chat_model: 'anthropic:claude-opus-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    let transportCalls = 0;
    __setGenerateTextTransportForTests(async () => {
      transportCalls++;
      return {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: 'stop',
        usage: {
          inputTokens: 10_000,
          outputTokens: 50,
          inputTokenDetails: {
            noCacheTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 9_900,
          },
        },
      } as any;
    });

    // ~4000 tokens of prompt at 2x ($8/M) = ~$0.032 reservation (> $0.025 cap, whereas uncached 1x = ~$0.016 < $0.025!)
    const tightTracker = new BudgetTracker({ maxCostUsd: 0.025, label: 'w1-j3-1h-reserve' });
    await withBudgetTracker(tightTracker, async () => {
      await expect(
        chat({
          system: 'A'.repeat(16_000),
          messages: [{ role: 'user', content: 'test' }],
          maxTokens: 16,
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
        }),
      ).rejects.toThrow(/exceeds --max-cost|budget|cap/i);
    });
    expect(transportCalls).toBe(0);

    // With generous cap, verify settled tracker === PGLite ledger === 2x hand math!
    const tracker = new BudgetTracker({ maxCostUsd: 1.0, label: 'w1-j3-1h-settle' });
    await withBudgetTracker(tracker, async () => {
      await chat({
        system: 'A'.repeat(16_000),
        messages: [{ role: 'user', content: 'test' }],
        maxTokens: 16,
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
      });
    });
    const expected = (100 * 4 + 9_900 * 8 + 50 * 20) / 1_000_000; // $0.0806
    expect(tracker.totalSpent).toBeCloseTo(expected, 10);
    const ledger = await readLedgerSum();
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.sum).toBeCloseTo(expected, 10);
  });

  test('cache reads + inputTokenDetails-only usage (no top-level inputTokens): zero double-subtraction, tracker === PGLite ledger', async () => {
    // claude-opus-5-5: input=$4.00/M, cache_read=$0.20/M, output=$20.00/M
    configureGateway({
      chat_model: 'anthropic:claude-opus-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    __setGenerateTextTransportForTests(async () => ({
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: {
        // Deliberately omit top-level inputTokens to test inputTokenDetails-only SDK shape
        outputTokens: 50,
        inputTokenDetails: {
          noCacheTokens: 100,
          cacheReadTokens: 9_900,
          cacheWriteTokens: 0,
        },
      },
    }) as any);

    const tracker = new BudgetTracker({ maxCostUsd: 1.0, label: 'w1-j3-read' });
    await withBudgetTracker(tracker, async () => {
      await chat({
        system: 'cached',
        messages: [{ role: 'user', content: 'hello' }],
        maxTokens: 16,
        cacheSystem: true,
      });
    });

    const expected = (100 * 4 + 9_900 * 0.2 + 50 * 20) / 1_000_000; // $0.00338
    expect(tracker.totalSpent).toBeCloseTo(expected, 10);
    const ledger = await readLedgerSum();
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.sum).toBeCloseTo(expected, 10);
  });

  test('long-prompt tier boundary (100,000 vs 100,001 total prompt incl. cached tokens): tracker === PGLite ledger', async () => {
    // claude-haiku-5-5: base input=$0.10, cache_read=$0.01, output=$0.50; >100k tier: input=$0.50, cache_read=$0.05, output=$2.50
    configureGateway({
      chat_model: 'anthropic:claude-haiku-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });

    // 100,001 total prompt tokens (1 uncached + 100,000 cache_read) crosses 100k threshold!
    __setGenerateTextTransportForTests(async () => ({
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: {
        inputTokens: 100_001,
        outputTokens: 100,
        inputTokenDetails: {
          noCacheTokens: 1,
          cacheReadTokens: 100_000,
          cacheWriteTokens: 0,
        },
      },
    }) as any);

    const tracker = new BudgetTracker({ maxCostUsd: 5.0, label: 'w1-j3-long' });
    await withBudgetTracker(tracker, async () => {
      await chat({
        system: 'long',
        messages: [{ role: 'user', content: 'hello' }],
        maxTokens: 16,
      });
    });

    const expected = (1 * 0.50 + 100_000 * 0.05 + 100 * 2.50) / 1_000_000; // $0.0052505
    expect(tracker.totalSpent).toBeCloseTo(expected, 10);
    const ledger = await readLedgerSum();
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.sum).toBeCloseTo(expected, 10);
  });

  test('unknown usage settles held reservation ceiling on BudgetTracker while keeping cost_usd NULL in PGLite chat_usage_log', async () => {
    configureGateway({
      chat_model: 'anthropic:claude-opus-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    __setGenerateTextTransportForTests(async () => ({
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: {}, // Missing token telemetry!
    }) as any);

    const tracker = new BudgetTracker({ maxCostUsd: 1.0, label: 'w1-j3-unknown' });
    await withBudgetTracker(tracker, async () => {
      await chat({
        system: 'S'.repeat(8_000),
        messages: [{ role: 'user', content: 'hello' }],
        maxTokens: 100,
        cacheSystem: true,
      });
    });

    // BudgetTracker MUST NOT settle unknown usage as $0!
    expect(tracker.totalSpent).toBeGreaterThan(0);
    // PGLite chat_usage_log MUST keep cost_usd NULL (distinct unknown, not fake $0)!
    const ledger = await readLedgerSum();
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0].cost_usd).toBeNull();
  });

  for (const { side, usage, expected } of [
    { side: 'input', usage: { inputTokens: 8_000 }, expected: (8_000 * 4 + 16 * 20) / 1e6 },
    { side: 'output', usage: { outputTokens: 500 }, expected: (2_000 * 4 + 500 * 20) / 1e6 },
    {
      side: 'cached input',
      usage: { inputTokenDetails: { noCacheTokens: 1_000, cacheReadTokens: 1_000, cacheWriteTokens: 6_000 },
        cache_creation: { ephemeral_1h_input_tokens: 6_000 } },
      expected: (1_000 * 4 + 1_000 * 0.2 + 6_000 * 8 + 16 * 20) / 1e6,
    },
  ]) {
    test(`partial telemetry: keep measured ${side} plus missing-side reservation, not a settled ledger price`, async () => {
      configureGateway({ chat_model: 'anthropic:claude-opus-5-5', env: { ANTHROPIC_API_KEY: 'unused' } });
      __setGenerateTextTransportForTests(async () => ({
        content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage,
      }) as any);
      const tracker = new BudgetTracker({ maxCostUsd: 1, label: 'partial-usage' });
      await withBudgetTracker(tracker, () => chat({
        messages: [{ role: 'user', content: 'x'.repeat(8_000) }], maxTokens: 16,
      }));
      expect((await readLedgerSum()).rows.map(r => r.cost_usd)).toEqual([null]);
      expect(tracker.totalSpent).toBeCloseTo(expected, 10);
    });
  }

  test('pricing.overrides apply identically across BudgetTracker and PGLite chat_usage_log', async () => {
    await engine.setConfig(
      'pricing.overrides',
      JSON.stringify({
        'anthropic:claude-opus-5-5': { input: 10, output: 40, cache_read: 1, cache_write: 12.5 },
      }),
    );
    const overrides = await loadPricingOverrides(engine);
    // Use a fresh sink so cached overrides read picks up the new config immediately
    unregister();
    sink = makeEngineChatUsageSink(engine);
    unregister = registerChatUsageSink(sink);

    configureGateway({
      chat_model: 'anthropic:claude-opus-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    __setGenerateTextTransportForTests(async () => ({
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: {
        inputTokens: 10_000,
        outputTokens: 100,
        inputTokenDetails: {
          noCacheTokens: 1_000,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 5_000,
        },
      },
    }) as any);

    const tracker = new BudgetTracker({
      maxCostUsd: 5.0,
      label: 'w1-j3-override',
      pricingOverrides: overrides,
    });
    await withBudgetTracker(tracker, async () => {
      await chat({
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        maxTokens: 16,
        cacheSystem: true,
      });
    });

    const expected = (1_000 * 10 + 4_000 * 1 + 5_000 * 12.5 + 100 * 40) / 1_000_000; // $0.0805
    expect(tracker.totalSpent).toBeCloseTo(expected, 10);
    const ledger = await readLedgerSum();
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.sum).toBeCloseTo(expected, 10);
  });

  test('concurrent cached reservations block the second call before provider dispatch when cap fits only one', async () => {
    configureGateway({
      chat_model: 'anthropic:claude-opus-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(r => { releaseFirst = r; });

    __setGenerateTextTransportForTests(async () => {
      const myCall = ++calls;
      if (myCall === 1) await firstGate;
      return {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: 'stop',
        usage: {
          inputTokens: 4_000,
          outputTokens: 16,
          inputTokenDetails: { noCacheTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 4_000 },
        },
      } as any;
    });

    // ~4000 prompt tokens @ 1x uncached ($4/M) = ~$0.01632 each -> 2 calls = $0.03264 (< $0.035 on broken master!)
    // @ 5m cache write ($5/M) = ~$0.02032 each -> 2 concurrent calls = $0.04064 (> $0.035 -> MUST block 2nd call!)
    const tracker = new BudgetTracker({ maxCostUsd: 0.035, label: 'w1-j3-concurrent' });
    const [r1, r2] = await withBudgetTracker(tracker, async () => {
      const p1 = chat({
        system: 'X'.repeat(16_000),
        messages: [{ role: 'user', content: '1' }],
        maxTokens: 16,
        cacheSystem: true,
      });
      // Give p1 a tick to reserve and enter transport
      await new Promise(r => setTimeout(r, 10));
      const p2 = chat({
        system: 'X'.repeat(16_000),
        messages: [{ role: 'user', content: '2' }],
        maxTokens: 16,
        cacheSystem: true,
      });
      const res2 = await p2.then(() => 'ok').catch(e => String(e));
      releaseFirst();
      const res1 = await p1.then(() => 'ok').catch(e => String(e));
      return [res1, res2];
    });

    expect(calls).toBe(1);
    expect(r1).toBe('ok');
    expect(r2).toMatch(/exceeds --max-cost|budget|cap/i);
  });
});

describe('Astra W1 — J4: pricing.overrides + --max-usd + micro-cap formatting conformance', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    // Seed a markdown page (marked needing re-chunking) + a code page (~4,750 chars = ~1,188 tokens)
    const bigText = 'architecture notes '.repeat(250);
    await engine.putPage('notes/alpha', { type: 'note', title: 'Alpha', compiled_truth: bigText });
    await engine.executeRaw("UPDATE pages SET chunker_version = 0 WHERE slug = 'notes/alpha'");
    await engine.putPage('code/app-ts', { type: 'code', title: 'app.ts', compiled_truth: bigText });
    await engine.executeRaw("UPDATE pages SET page_kind = 'code' WHERE slug = 'code/app-ts'");
  }, 60_000);

  afterAll(async () => {
    resetGateway();
    await engine.disconnect();
  });

  beforeEach(async () => {
    resetGateway();
    await engine.executeRaw("DELETE FROM config WHERE key = 'pricing.overrides'");
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_dimensions: 1536,
      env: { OPENAI_API_KEY: 'sk-test-key' },
    });
  });

  test('zero-rate override permits held and slug approval only with available embeddings', async () => {
    const model = 'openai:text-embedding-3-small';
    await engine.setConfig('pricing.overrides', JSON.stringify({ [model]: { input: 0 } }));
    const args = ['--held', '--max-usd', '2'];
    expect(await heldApprovalUsd(engine, args)).toBe(2);
    expect(await heldApprovalUsd(engine, ['--slugs', 'notes/alpha', '--max-usd', '2'])).toBe(2);
    await engine.setConfig('embedding_disabled', 'true');
    try {
      await expect(heldApprovalUsd(engine, args)).rejects.toMatchObject({ code: 'embedding_unavailable' });
    } finally {
      await engine.executeRaw("DELETE FROM config WHERE key = 'embedding_disabled'");
    }
    configureGateway({ embedding_model: model, embedding_dimensions: 1536, env: {} });
    await expect(heldApprovalUsd(engine, args)).rejects.toMatchObject({ code: 'embedding_unavailable' });
  });

  test('reindex consent honors pricing.overrides ($4.00/MTok vs $0.02/MTok) and never rounds $0.001 cap to $0.00', async () => {
    // At built-in $0.02/MTok, ~1.2k tokens costs ~$0.000024 (< $0.001 cap) -> admitted!
    const baselineEst = await estimateReindexSpend(engine, { type: null, target: 1 });
    expect(baselineEst.est_usd).not.toBeNull();
    expect(baselineEst.est_usd!).toBeLessThan(0.001);

    // Raise override 200x to $4.00/MTok -> ~1.2k tokens costs ~$0.00475 (> $0.001 cap) -> refused!
    await engine.setConfig(
      'pricing.overrides',
      JSON.stringify({ 'openai:text-embedding-3-small': { input: 4.0 } }),
    );
    const overriddenEst = await estimateReindexSpend(engine, { type: null, target: 1 });
    expect(overriddenEst.est_usd).not.toBeNull();
    expect(overriddenEst.est_usd!).toBeGreaterThan(0.001);

    let thrown: any;
    try {
      await requireReindexConsent(engine, {
        args: ['--markdown', '--max-usd', '0.001', '--yes', '--json'],
        type: null,
        target: 1,
        interactive: false,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(thrown.code).toBe('cost_cap_exceeded');
    const msg = String(thrown.message ?? '');
    expect(msg).toContain('$0.001');
    expect(msg).not.toContain('$0.00 cap');
  });

  test('reindex consent prices an unpriced custom model when pricing.overrides sets its input rate', async () => {
    configureGateway({
      embedding_model: 'litellm:custom-embed-v1',
      embedding_dimensions: 1536,
      env: { LITELLM_API_KEY: 'sk-litellm-test' },
    });
    await engine.setConfig(
      'pricing.overrides',
      JSON.stringify({ 'litellm:custom-embed-v1': { input: 5.0 } }),
    );

    const est = await estimateReindexSpend(engine, { type: null, target: 1 });
    expect(est.est_usd).not.toBeNull();
    expect(est.est_usd!).toBeGreaterThan(0);
  });

  test('reindex-code honors pricing.overrides, --max-usd alias (and delegate parser), and refuses preflight with 0 embed calls', async () => {
    await engine.setConfig(
      'pricing.overrides',
      JSON.stringify({ 'openai:text-embedding-3-small': { input: 4.0 } }),
    );
    const dry = await runReindexCode(engine, { dryRun: true });
    expect(dry.costUsd).not.toBeNull();
    expect(dry.costUsd!).toBeGreaterThan(0.001);

    // Delegate parser accepts canonical --max-usd (both space and = forms)
    expect(parseReindexCodeDelegateArgs(['--max-usd', '0.001']).maxCostUsd).toBe(0.001);
    expect(parseReindexCodeDelegateArgs(['--max-usd=0.001']).maxCostUsd).toBe(0.001);

    // Preflight refusal via runReindexCodeCli before calling provider
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('should not call provider');
    }) as unknown as typeof fetch;
    const prevVerdict = currentExitCode();
    const out: string[] = [];
    const origOutWrite = process.stdout.write.bind(process.stdout);
    const origErrWrite = process.stderr.write.bind(process.stderr);
    const origLog = console.log;
    console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
    process.stdout.write = ((chunk: unknown) => { out.push(String(chunk)); return true; }) as any;
    process.stderr.write = ((chunk: unknown) => { out.push(String(chunk)); return true; }) as any;
    try {
      setCliExitVerdict(0);
      await runReindexCodeCli(engine, ['--yes', '--max-usd', '0.001', '--json']);
      expect(currentExitCode()).toBe(1);
      expect(fetchCalls).toBe(0);
      const joined = out.join('\n');
      expect(joined).toContain('cost_cap_exceeded');
      expect(joined).toContain('$0.001');
      expect(joined).not.toMatch(/\$0\.00 cap|cap \$0\.00(?![0-9])/);
      expect(joined).toContain('spent: $0.00');
    } finally {
      console.log = origLog;
      process.stdout.write = origOutWrite;
      process.stderr.write = origErrWrite;
      setCliExitVerdict(prevVerdict ?? 0);
      globalThis.fetch = origFetch;
    }
  });

  test('conformance: createBudgetTracker, estimateChatCostUsd, and pricing.overrides match identically', async () => {
    await engine.setConfig(
      'pricing.overrides',
      JSON.stringify({ 'anthropic:claude-opus-5-5': { input: 10, output: 40, cache_read: 1, cache_write: 12.5 } }),
    );
    const overrides = await loadPricingOverrides(engine);
    const est = estimateChatCostUsd('anthropic:claude-opus-5-5', {
      input_tokens: 10_000,
      uncached_input_tokens: 1000,
      output_tokens: 100,
      cache_read_tokens: 4000,
      cache_write_tokens: 5000,
      cache_write_ttl: '5m',
      overrides,
    });
    const tracker = await createBudgetTracker(engine, { maxCostUsd: 10, label: 'conformance' });
    tracker.record({
      modelId: 'anthropic:claude-opus-5-5',
      kind: 'chat',
      inputTokens: 10_000,
      uncachedInputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 4000,
      cacheWriteTokens: 5000,
      cacheWriteTtl: '5m',
    });
    const expected = (1000 * 10 + 4000 * 1 + 5000 * 12.5 + 100 * 40) / 1_000_000;
    expect(est).toBeCloseTo(expected, 10);
    expect(tracker.totalSpent).toBeCloseTo(expected, 10);
  });

  test('Pass 1 regressions: mergeDbPlaneConfig fails closed on slash typo, DB-plane multimodal/OCR hydrates pre-consent, nested @ai-sdk/anthropic cache_creation split, delegate cap conflict refusal', async () => {
    // 1. mergeDbPlaneConfig propagates AIConfigError and stamps the bad provider so even recovery commands fail closed if calling AI
    await engine.setConfig('models.default', 'ollmaa/llama3');
    try {
      await expect(
        mergeDbPlaneConfig(engine, { engine: 'pglite' } as never, new WeakMap()),
      ).rejects.toThrow(AIConfigError);
      expect(getChatModel()).toBe('ollmaa:llama3');
      expect(() => resolveRecipe(getChatModel())).toThrow(AIConfigError);

      // allowInvalidModels lets config/models/doctor recovery commands start without reverting chat_model to hosted default
      await expect(
        mergeDbPlaneConfig(engine, { engine: 'pglite' } as never, new WeakMap(), { allowInvalidModels: true }),
      ).resolves.toBeUndefined();
      expect(getChatModel()).toBe('ollmaa:llama3');
      expect(() => resolveRecipe(getChatModel())).toThrow(AIConfigError);
    } finally {
      await engine.unsetConfig('models.default');
    }

    // 2. DB-plane embedding_multimodal + embedding_image_ocr hydrate BEFORE authorizeEmbed in runEmbedCli,
    //    and paid OCR is quoted when GBRAIN_EMBEDDING_IMAGE_OCR=true.
    const tmpImgDir = mkdtempSync(join(tmpdir(), 'gbrain-w1-dbplane-mm-'));
    try {
      const imgPath = join(tmpImgDir, 'diagram.png');
      writeFileSync(imgPath, PNG_1X1);
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ('mm-ocr-src', 'mm-ocr-src', $1::jsonb) ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config`,
        [JSON.stringify({ repo_path: tmpImgDir })],
      );
      await importImageFile(engine, imgPath, 'diagram.png', {
        sourceId: 'mm-ocr-src',
        noEmbed: true,
      });
      await engine.setConfig('embedding_multimodal', 'true');
      await engine.setConfig('embedding_image_ocr', 'true');
      await engine.setConfig('sync.cost_gate_min_usd', '0'); // one image costs less than the amount above which GBrain asks
      await engine.setConfig('embedding_image_ocr_model', 'anthropic:claude-haiku-5-5');
      await withEnv(
        {
          GBRAIN_EMBEDDING_MULTIMODAL: undefined,
          GBRAIN_EMBEDDING_IMAGE_OCR: undefined,
          GBRAIN_EMBEDDING_IMAGE_OCR_MODEL: undefined,
          GBRAIN_NON_INTERACTIVE: '1',
          OPENAI_API_KEY: undefined,
          VOYAGE_API_KEY: 'test-voyage-key',
          ANTHROPIC_API_KEY: 'sk-ant-test',
        },
        async () => {
          configureGateway({
            embedding_model: 'ollama:nomic-embed-text',
            embedding_dimensions: 768,
            embedding_multimodal_model: 'voyage:voyage-multimodal-3.5',
            env: { VOYAGE_API_KEY: 'test-voyage-key', ANTHROPIC_API_KEY: 'sk-ant-test' },
          });
          const selectedMap = new WeakMap<any, any>();
          selectedMap.set(engine, {
            engine: 'pglite',
            embedding_model: 'ollama:nomic-embed-text',
            embedding_dimensions: 768,
            embedding_multimodal_model: 'voyage:voyage-multimodal-3.5',
          });
          let startupCalled = false;
          const prevVerdict = currentExitCode();
          const stderrLines: string[] = [];
          const origErr = process.stderr.write.bind(process.stderr);
          process.stderr.write = ((chunk: unknown) => { stderrLines.push(String(chunk)); return true; }) as any;
          try {
            setCliExitVerdict(0);
            await runEmbedCli(engine, ['--stale', '--source', 'mm-ocr-src'], {
              SELECTED_CONFIG_BY_ENGINE: selectedMap,
              hydrateDbPlaneConfig: async (e: any) => { await mergeDbPlaneConfig(e, selectedMap.get(e), new WeakMap()); },
              completeStartup: async () => { startupCalled = true; },
            } as any);
            expect(currentExitCode()).toBe(3);
            expect(startupCalled).toBe(false);
            const plan = await planEmbedBackfill(engine, { sourceId: 'mm-ocr-src' });
            expect(plan.paid).toBe(true);
            expect(plan.work).toContain('OCR images');
            expect(plan.est_usd).not.toBeNull();
            expect(plan.est_usd!).toBeGreaterThan(0);

            // Mounted brain: when hydrateDbPlaneConfig skips mounts, a connection-only mount entry in SELECTED_CONFIG_BY_ENGINE never clobbers the host gateway
            const mountMap = new WeakMap<any, any>([[engine, { engine: 'pglite' }]]);
            let mountCompleteCalled = false;
            setCliExitVerdict(0);
            await runEmbedCli(engine, ['--stale', '--source', 'mm-ocr-src', '--no-images', '--dry-run', '--json'], {
              SELECTED_CONFIG_BY_ENGINE: mountMap,
              hydrateDbPlaneConfig: async () => {},
              completeStartup: async () => { mountCompleteCalled = true; },
            } as any);
            expect(currentExitCode()).toBe(0);
            expect(mountCompleteCalled).toBe(true);

            // Queued text-only --background on Postgres sets noImages: true so consent quotes text-only (no image/OCR refusal) and paid preview_argv carries --no-images
            const pgCaps = new Set([...engine.capabilities].filter(c => c !== 'single_owner'));
            const pgLike = Object.create(engine, { kind: { value: 'postgres' }, capabilities: { value: pgCaps } });
            const pgSelected = new WeakMap<any, any>([[pgLike, selectedMap.get(engine)]]);
            setCliExitVerdict(0);
            await runEmbedCli(pgLike, ['--stale', '--source', 'mm-ocr-src', '--background', '--json'], {
              SELECTED_CONFIG_BY_ENGINE: pgSelected,
              completeStartup: async () => {},
            } as any);
            expect(currentExitCode()).toBe(0);

            // Paid text + --background on Postgres quotes text-only without image/OCR and advertises --no-images on preview_argv
            configureGateway({
              embedding_model: 'openai:text-embedding-3-small',
              embedding_dimensions: 1536,
              embedding_multimodal_model: 'voyage:voyage-multimodal-3.5',
              env: { OPENAI_API_KEY: 'sk-openai-test', VOYAGE_API_KEY: 'test-voyage-key', ANTHROPIC_API_KEY: 'sk-ant-test' },
            });
            const paidOut: string[] = [];
            const origOut = process.stdout.write.bind(process.stdout);
            process.stdout.write = ((chunk: unknown) => { paidOut.push(String(chunk)); return true; }) as any;
            try {
              setCliExitVerdict(0);
              await runEmbedCli(pgLike, ['--stale', '--source', 'mm-ocr-src', '--background', '--json'], {
                SELECTED_CONFIG_BY_ENGINE: pgSelected,
                completeStartup: async () => {},
              } as any);
              expect(currentExitCode()).toBe(3);
              const payload = JSON.parse(paidOut.join(''));
              expect(String(payload.user_message ?? '')).not.toContain('OCR images');
              expect(String(payload.user_message ?? '')).not.toContain('stale images');
              expect(payload.preview?.argv).toContain('--no-images');
              expect(payload.preview?.argv).toContain('--dry-run');
            } finally {
              process.stdout.write = origOut;
            }
          } finally {
            await engine.executeRaw("DELETE FROM minion_jobs WHERE name = 'embed'").catch(() => undefined);
            process.stderr.write = origErr;
            setCliExitVerdict(prevVerdict ?? 0);
          }
        },
      );
    } finally {
      await engine.unsetConfig('embedding_multimodal');
      await engine.unsetConfig('embedding_image_ocr');
      await engine.unsetConfig('embedding_image_ocr_model');
      rmSync(tmpImgDir, { recursive: true, force: true });
    }

    // 3. Real @ai-sdk/anthropic nested providerMetadata.anthropic.usage.cache_creation AND usage.raw.cache_creation
    const sdkNested = sdkInvocationUsage({
      usage: { inputTokens: 15_000, outputTokens: 200 },
      providerMetadata: {
        anthropic: {
          usage: {
            input_tokens: 5_000,
            output_tokens: 200,
            cache_read_input_tokens: 2_000,
            cache_creation_input_tokens: 8_000,
            cache_creation: { ephemeral_5m_input_tokens: 3_000, ephemeral_1h_input_tokens: 5_000 },
          },
        },
      },
    });
    expect(sdkNested).toEqual({
      inputTokens: 5_000,
      outputTokens: 200,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 8_000,
      cacheWrite5mTokens: 3_000,
      cacheWrite1hTokens: 5_000,
    });
    const rawNested = normalizeChatSdkUsage({
      inputTokens: 12_000,
      outputTokens: 100,
      raw: {
        cache_read_input_tokens: 1_000,
        cache_creation_input_tokens: 6_000,
        cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 4_000 },
      },
    });
    expect(rawNested.hasExplicitCacheWriteSplit).toBe(true);
    expect(rawNested.uncachedInputTokens).toBe(5_000);
    expect(rawNested.cacheWrite5mTokens).toBe(2_000);
    expect(rawNested.cacheWrite1hTokens).toBe(4_000);

    // 4. Delegate cap parser rejects conflicting caps and 'off', accepts matching duplicates
    expect(() => parseReindexCodeDelegateArgs(['--max-usd', '1', '--max-cost', '5'])).toThrow(/conflicts/);
    expect(() => parseReindexCodeDelegateArgs(['--max-usd', 'off'])).toThrow(/positive numeric cost cap/);
    expect(parseReindexCodeDelegateArgs(['--max-usd', '2', '--max-cost-usd', '2']).maxCostUsd).toBe(2);
    expect(parseReindexCodeDelegateArgs(['--max-cost-usd=0.005']).maxCostUsd).toBe(0.005);
  });

  test('R51 Blocker 1: router and local bases preserve bare vendor/model IDs without rerouting or throwing', async () => {
    const cases: Array<{ base: string; override: string; expected: string; env?: Record<string, string> }> = [
      {
        base: 'openrouter:anthropic/claude-sonnet-4-6',
        override: 'anthropic/claude-opus-4-7',
        expected: 'openrouter:anthropic/claude-opus-4-7',
        env: { OPENROUTER_API_KEY: 'sk-or-test', ANTHROPIC_API_KEY: 'sk-ant-test' },
      },
      {
        base: 'groq:llama-3.3-70b-versatile',
        override: 'openai/gpt-oss-120b',
        expected: 'groq:openai/gpt-oss-120b',
        env: { GROQ_API_KEY: 'gsk-test', OPENAI_API_KEY: 'sk-oai-test' },
      },
      {
        base: 'lmstudio:local-model',
        override: 'qwen/qwen3-8b',
        expected: 'lmstudio:qwen/qwen3-8b',
      },
      {
        base: 'lmstudio:local-model',
        override: 'openai/gpt-oss-20b',
        expected: 'lmstudio:openai/gpt-oss-20b',
        env: { OPENAI_API_KEY: 'sk-oai-test' },
      },
      {
        base: 'litellm:openai/gpt-4o',
        override: 'openai/gpt-4o-mini',
        expected: 'litellm:openai/gpt-4o-mini',
        env: { OPENAI_API_KEY: 'sk-oai-test' },
      },
    ];
    for (const c of cases) {
      resetGateway();
      configureGateway({ chat_model: c.base, env: c.env ?? {} });
      await engine.setConfig('models.chat', c.override);
      try {
        await reconfigureGatewayWithEngine(engine);
        expect(getChatModel()).toBe(c.expected);
      } finally {
        await engine.unsetConfig('models.chat');
      }
    }
  });

  test('R51 Blocker 2: unknown standalone slash pin in file config or legacy DB chat_model fails closed before hosted fallback', async () => {
    // File config pin must NOT fall back to Anthropic even when ANTHROPIC_API_KEY is present
    const eff = resolveEffectiveChatModel(
      { engine: 'pglite', chat_model: 'ollmaa/llama3' } as never,
      { ANTHROPIC_API_KEY: 'sk-ant-test' },
    );
    expect(eff.model).toBe('ollmaa/llama3');
    expect(eff.source).toBe('file_pin');

    // Legacy DB chat_model pin must reject with AIConfigError and never retain hosted Anthropic default
    resetGateway();
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    await engine.setConfig('chat_model', 'ollmaa/llama3');
    try {
      await expect(reconfigureGatewayWithEngine(engine)).rejects.toThrow(AIConfigError);
      expect(getChatModel()).toBe('ollmaa:llama3');
      expect(() => resolveRecipe(getChatModel())).toThrow(AIConfigError);
    } finally {
      await engine.unsetConfig('chat_model');
    }
  });

  test('R51 Blocker 5: failed cached chat preserves conservative cache-write accounting without writing settled rows to PGLite chat_usage_log', async () => {
    resetGateway();
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    await engine.executeRaw('DELETE FROM chat_usage_log');
    const dispose = registerChatUsageSink(makeEngineChatUsageSink(engine));
    try {
      // Subcase A: failed error reports explicit 1h cache-creation tokens — must bill 1h write rate (2x), not plain input
      const trackerExplicit = new BudgetTracker({ maxCostUsd: 1.0, label: 'w1-r51-fail-explicit' });
      __setGenerateTextTransportForTests(async () => {
        const err: any = new Error('stream aborted after usage');
        err.usage = { inputTokens: 10_100, outputTokens: 20 };
        err.providerMetadata = {
          anthropic: {
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              cache_creation_input_tokens: 10_000,
              cache_creation: { ephemeral_1h_input_tokens: 10_000 },
            },
          },
        };
        throw err;
      });
      await expect(
        withBudgetTracker(trackerExplicit, () =>
          chat({
            messages: [{ role: 'user', content: 'x'.repeat(200) }],
            system: 's'.repeat(4000),
            cacheSystem: true,
            providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
            maxTokens: 100,
          }),
        ),
      ).rejects.toThrow(/stream aborted/);
      const expected1h = (100 * 2 + 10_000 * 4 + 20 * 10) / 1_000_000;
      expect(trackerExplicit.totalSpent).toBeCloseTo(expected1h, 6);

      // Subcase B: failed error reports bare input/output tokens WITHOUT cache breakdown on a 1h cached call — must retain conservative reservation ceiling (>= 1h write cost), NOT release at plain input price
      const trackerBare = new BudgetTracker({ maxCostUsd: 1.0, label: 'w1-r51-fail-bare' });
      __setGenerateTextTransportForTests(async () => {
        const err: any = new Error('post-response error with bare totals');
        err.usage = { inputTokens: 10_100, outputTokens: 20 };
        throw err;
      });
      await expect(
        withBudgetTracker(trackerBare, () =>
          chat({
            messages: [{ role: 'user', content: 'x'.repeat(200) }],
            system: 's'.repeat(4000),
            cacheSystem: true,
            providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
            maxTokens: 100,
          }),
        ),
      ).rejects.toThrow(/post-response error/);
      // Plain input price for 10,100 input + 20 output on sonnet-5-5 ($2/$10) would be $0.0204; 1h write reservation ceiling is >= $0.0414
      expect(trackerBare.totalSpent).toBeGreaterThan(0.038);

      // Real PGLite ledger readback: failed calls must NOT invent settled rows in chat_usage_log
      const rows = await engine.executeRaw<{ n: number | string }>('SELECT COUNT(*) AS n FROM chat_usage_log');
      expect(Number(rows[0].n)).toBe(0);
    } finally {
      __setGenerateTextTransportForTests(null);
      dispose();
    }
  });

  test('R51 Blocker 6: runReindexCode enforces preflight cap (delegated path) and reports non-ok budget_exhausted terminal status', async () => {
    resetGateway();
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      env: { OPENAI_API_KEY: 'sk-oai-test' },
    });
    await engine.setConfig(
      'pricing.overrides',
      JSON.stringify({ 'openai:text-embedding-3-small': { input: 4.0 } }),
    );
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('provider must not be called on preflight refusal');
    }) as unknown as typeof fetch;
    try {
      // Shared execution path (called by runAuthenticatedCodeReindex on delegated owner!) MUST refuse preflight with cost_cap_exceeded and 0 provider calls
      await expect(
        runReindexCode(engine, { yes: true, maxCostUsd: 0.001, force: true }),
      ).rejects.toMatchObject({ code: 'cost_cap_exceeded' });
      expect(fetchCalls).toBe(0);

      // Mid-run budget stop (estimate fits, actual embed hits cap) MUST return status: 'budget_exhausted' (NOT 'ok') and set BUDGET_STOP_EXIT_CODE on CLI
      await engine.setConfig(
        'pricing.overrides',
        JSON.stringify({ 'openai:text-embedding-3-small': { input: 20.0 } }),
      );
      await engine.putPage('code/sample-one', {
        type: 'code',
        title: 'sample-one.ts',
        compiled_truth: 'export function alpha() { return "first code file for budget stop"; }\n'.repeat(20),
        frontmatter: { file: 'src/sample-one.ts', language: 'typescript' },
      });
      await engine.putPage('code/sample-two', {
        type: 'code',
        title: 'sample-two.ts',
        compiled_truth: 'export function beta() { return "second code file for budget stop"; }\n'.repeat(20),
        frontmatter: { file: 'src/sample-two.ts', language: 'typescript' },
      });
      await engine.executeRaw("UPDATE pages SET page_kind = 'code' WHERE slug IN ('code/sample-one', 'code/sample-two')");
      globalThis.fetch = (async () => {
        fetchCalls++;
        return new Response(
          JSON.stringify({
            data: [{ embedding: Array.from({ length: 1536 }, () => 0.1), index: 0 }],
            usage: { prompt_tokens: 1_000_000, total_tokens: 1_000_000 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch;
      // Preflight for 3 pages (~1700 tokens at $20/MTok) is ~$0.034; use maxCostUsd=0.10 so preflight passes, page 1 bills 1M tokens ($20), page 2 throws BudgetExhausted
      const midResult = await runReindexCode(engine, { yes: true, maxCostUsd: 0.10, force: true, workers: 1 });
      expect(fetchCalls).toBe(1);
      expect(midResult.status).toBe('budget_exhausted');
      expect(midResult.costUsd).toBeGreaterThan(0);

      // CLI wrapper maps budget_exhausted to BUDGET_STOP_EXIT_CODE (11), not 0
      const prevVerdict = currentExitCode();
      const origLog = console.log;
      console.log = () => {};
      try {
        setCliExitVerdict(0);
        await runReindexCodeCli(engine, ['--yes', '--max-usd', '0.10', '--force', '--workers', '1', '--json']);
        expect(currentExitCode()).toBe(BUDGET_STOP_EXIT_CODE);
      } finally {
        console.log = origLog;
        setCliExitVerdict(prevVerdict ?? 0);
      }
    } finally {
      globalThis.fetch = origFetch;
      await engine.executeRaw("DELETE FROM pages WHERE slug IN ('code/sample-one', 'code/sample-two')").catch(() => undefined);
    }
  });
});
