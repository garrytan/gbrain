/**
 * `models.chronicle` per-task config key: resolution, `gbrain models` reporting,
 * `KNOWN_CONFIG_KEYS` registration, and actual model sent by `defaultJudge()`.
 */
import { afterEach, beforeEach, describe, test, expect } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runModels } from '../src/commands/models.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import { configureGateway, resetGateway, __setGenerateTextTransportForTests } from '../src/core/ai/gateway.ts';
import { defaultJudge } from '../src/core/chronicle/extract-events.ts';
import { CHRONICLE_MODEL_KEY, resolveChronicleModel, resolveChronicleModelWithSource } from '../src/core/chronicle/model.ts';
import { resolveTierDefault } from '../src/core/model-config.ts';

const PINNED = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GBRAIN_HOME', 'GBRAIN_MODEL'] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = {};
  for (const k of PINNED) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.GBRAIN_HOME = join(tmpdir(), `gbrain-chronicle-model-missing-${process.pid}`);
});

afterEach(() => {
  resetGateway();
  __setGenerateTextTransportForTests(null);
  for (const k of PINNED) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

class StubConfigEngine {
  private readonly config = new Map<string, string>();
  set(key: string, value: string): void { this.config.set(key, value); }
  async getConfig(key: string): Promise<string | null> { return this.config.get(key) ?? null; }
  async getPage(): Promise<{ source_id: string }> { return { source_id: 'default' }; }
}

async function captureModelsJson(engine: StubConfigEngine): Promise<{
  per_task: Array<{ key: string; tier: string; resolved: string; source: string; description: string; newer_available?: { command: string } }>;
}> {
  let stdout = '';
  const originalWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stdout.write;
  try {
    await runModels(engine as never, ['--json']);
  } finally {
    process.stdout.write = originalWrite;
  }
  return JSON.parse(stdout);
}

describe('models.chronicle config key', () => {
  test('is registered in KNOWN_CONFIG_KEYS', () => {
    expect(KNOWN_CONFIG_KEYS).toContain(CHRONICLE_MODEL_KEY);
  });

  test('resolveChronicleModel prefers models.chronicle (with alias resolution) and falls back to getChatModel()', async () => {
    configureGateway({ chat_model: 'anthropic:claude-sonnet-5-5', env: { ANTHROPIC_API_KEY: 'fake' } });
    const engine = new StubConfigEngine();

    expect(await resolveChronicleModel(engine as never)).toBe('anthropic:claude-sonnet-5-5');

    engine.set('models.chronicle', 'anthropic:claude-haiku-5-5');
    expect(await resolveChronicleModel(engine as never)).toBe('anthropic:claude-haiku-5-5');

    engine.set('models.aliases.fast', 'anthropic:claude-haiku-5-5');
    engine.set('models.chronicle', 'fast');
    expect(await resolveChronicleModel(engine as never)).toBe('anthropic:claude-haiku-5-5');
  });

  test('gbrain models reports models.chronicle, models.chat, tier.reasoning, and default in precedence order', async () => {
    const base = new StubConfigEngine();
    const defEntry = (await captureModelsJson(base)).per_task.find(r => r.key === CHRONICLE_MODEL_KEY);
    expect(defEntry).toBeDefined();
    expect(defEntry!.resolved).toBe(resolveTierDefault('reasoning'));
    expect(defEntry!.source).toBe('tier.reasoning');

    const withTier = new StubConfigEngine();
    withTier.set('models.tier.reasoning', 'anthropic:claude-sonnet-5-5');
    const tierEntry = (await captureModelsJson(withTier)).per_task.find(r => r.key === CHRONICLE_MODEL_KEY)!;
    expect(tierEntry).toMatchObject({ resolved: 'anthropic:claude-sonnet-5-5', source: 'config: models.tier.reasoning' });

    const withChat = new StubConfigEngine();
    withChat.set('models.tier.reasoning', 'anthropic:claude-sonnet-5-5');
    withChat.set('models.chat', 'openai:gpt-5.6');
    const chatEntry = (await captureModelsJson(withChat)).per_task.find(r => r.key === CHRONICLE_MODEL_KEY)!;
    expect(chatEntry).toMatchObject({ resolved: 'openai:gpt-5.6', source: 'config: models.chat' });

    const withOwn = new StubConfigEngine();
    withOwn.set('models.tier.reasoning', 'anthropic:claude-sonnet-5-5');
    withOwn.set('models.chat', 'openai:gpt-5.6');
    withOwn.set('models.chronicle', 'anthropic:claude-haiku-5-5');
    const ownEntry = (await captureModelsJson(withOwn)).per_task.find(r => r.key === CHRONICLE_MODEL_KEY)!;
    expect(ownEntry).toMatchObject({
      key: 'models.chronicle',
      tier: 'reasoning',
      resolved: 'anthropic:claude-haiku-5-5',
      source: 'config: models.chronicle',
    });
    expect(await resolveChronicleModelWithSource(withOwn as never)).toEqual({
      model: 'anthropic:claude-haiku-5-5',
      source: 'config_key',
    });
  });

  test('defaultJudge sends models.chronicle to the chat transport instead of models.chat', async () => {
    let seenModelId: string | undefined;
    __setGenerateTextTransportForTests(async (args: any) => {
      seenModelId = args?.model?.modelId;
      return { content: [{ type: 'text', text: '[]' }], finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 2 } } as any;
    });
    configureGateway({ chat_model: 'anthropic:claude-sonnet-5-5', env: { ANTHROPIC_API_KEY: 'fake' } });

    const engine = new StubConfigEngine();
    engine.set('models.chronicle', 'anthropic:claude-haiku-5-5');

    const judge = defaultJudge(engine as never);
    const out = await judge({
      slug: 'meetings/2026-12-11-sync',
      type: 'meeting',
      title: 'Weekly sync',
      body: 'Met with Ada to review launch.',
      effectiveDate: '2026-12-11',
      attendees: ['people/ada'],
    });
    expect(out).toEqual({ events: [] });
    expect(seenModelId).toBe('claude-haiku-5-5');
  });

  test('defaultJudge falls back to configured chat_model when models.chronicle is unset', async () => {
    let seenModelId: string | undefined;
    __setGenerateTextTransportForTests(async (args: any) => {
      seenModelId = args?.model?.modelId;
      return { content: [{ type: 'text', text: '[]' }], finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 2 } } as any;
    });
    configureGateway({ chat_model: 'anthropic:claude-sonnet-5-5', env: { ANTHROPIC_API_KEY: 'fake' } });

    const judge = defaultJudge(new StubConfigEngine() as never);
    const out = await judge({
      slug: 'meetings/2026-12-11-sync',
      type: 'meeting',
      title: 'Weekly sync',
      body: 'Met with Ada to review launch.',
      effectiveDate: '2026-12-11',
      attendees: ['people/ada'],
    });
    expect(out).toEqual({ events: [] });
    expect(seenModelId).toBe('claude-sonnet-5-5');
  });
});
