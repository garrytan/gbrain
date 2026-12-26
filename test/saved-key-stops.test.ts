/**
 * A saved provider key stops everywhere when its owner stops it, goes only to an address its owner set, and stays out of
 * error text: the paths outside the plain gateway call. Made-up keys and a stand-in provider on localhost only.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { substituteUnavailableDefaultSlots } from '../src/commands/eval-cross-modal.ts';
import { BatchLane } from '../src/core/ai/batch/lane.ts';
import { buildGatewayConfig } from '../src/core/ai/build-gateway-config.ts';
import { normalizeAIError } from '../src/core/ai/errors.ts';
import { chat, configureGateway, embed, getChatModel, reconfigureGatewayWithEngine, refreshGatewayEnvFromFilePlane, resetGateway, settleSavedKeyModels } from '../src/core/ai/gateway.ts';
import { savedKeyStatuses, stoppedKeysNote } from '../src/core/ai/saved-provider-keys.ts';
import { __resetMountedBrainForTests, BrainRegistry } from '../src/core/brain-registry.ts';
import { loadConfig, type GBrainConfig } from '../src/core/config.ts';
import { resolveContentRepairModel } from '../src/core/content-repair/llm.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { resolveFenceRepairModel } from '../src/core/fence-repair/model.ts';
import { legacyMessagesClient } from '../src/core/minions/handlers/subagent.ts';
import { transcribe } from '../src/core/transcription.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY_A = 'fake-stop-key-A-0000000000000000';
const KEY_B = 'fake-stop-key-B-1111111111111111';
const OTHER = 'fake-stop-key-other-999999999999';

let home: string;
let server: ReturnType<typeof Bun.serve>;
let hits: string[];
let beforeAnswer: () => Promise<void>;
let failWith: number | null;

beforeEach(() => {
  __resetMountedBrainForTests();
  home = mkdtempSync(join(tmpdir(), 'saved-key-stops-'));
  hits = [];
  beforeAnswer = async () => {};
  failWith = null;
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const key = req.headers.get('x-api-key') ?? req.headers.get('x-goog-api-key') ?? req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      hits.push(key);
      await beforeAnswer();
      if (failWith) return Response.json({ error: { type: 'authentication_error', message: `Incorrect API key provided: ${key}` }, type: 'error' }, { status: failWith });
      if (path.endsWith('/embeddings')) return Response.json({ object: 'list', model: 'm', data: [{ object: 'embedding', index: 0, embedding: Array(1024).fill(0.01) }], usage: { prompt_tokens: 1, total_tokens: 1 } });
      return Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    },
  });
});
afterEach(() => {
  server.stop(true);
  resetGateway();
  __resetMountedBrainForTests();
  rmSync(home, { recursive: true, force: true });
});

const url = () => `http://127.0.0.1:${server.port}`;
const env = (extra: Record<string, string | undefined> = {}) => ({
  GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, GBRAIN_MODEL: undefined, GBRAIN_MODEL_DISCOVERY: '0', GBRAIN_AI_RESPONSE_CACHE: undefined,
  OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, GOOGLE_GENERATIVE_AI_API_KEY: undefined, GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, VOYAGE_API_KEY: undefined, GROQ_API_KEY: undefined,
  OPENAI_BASE_URL: url(), ANTHROPIC_BASE_URL: url(), GOOGLE_GENERATIVE_AI_BASE_URL: url(), ...extra,
});
const vault = () => new FileVaultBackend();
const save = (provider: string, token: string, expiry?: string) => vault().upsertGrant({ entry: {
  id: `${provider}:default`, provider, kind: 'api_key', client_ref: 'byo', secret: { token, ...(expiry ? { expiry } : {}) },
  meta: { account: 'default', connected_at: '2026-12-22T00:00:00.000Z', use_allowed_at: '2026-12-22T00:00:00.000Z' },
} });
const off = (provider: string) => vault().setProviderKeyUse(`${provider}:default`, false);
const writeConfig = (extra: Partial<GBrainConfig>) => {
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'db'), ...extra }));
};
const engineWith = (config: Record<string, string> = {}) => ({ kind: 'pglite', getConfig: async (key: string) => config[key] ?? null }) as unknown as BrainEngine;
const hello = () => chat({ messages: [{ role: 'user', content: 'hi' }] });
const sent = () => hits.splice(0);
const VOYAGE = { embedding_model: 'voyage:voyage-4', embedding_dimensions: 1024 } as const;

describe('a client made earlier follows the vault', () => {
  test('the helper-agent worker uses a replaced key and stops with a switched-off one', async () => {
    await withEnv(env(), async () => {
      await save('anthropic', KEY_A);
      const client = legacyMessagesClient(engineWith());
      const ask = () => client.create({ model: 'claude-sonnet-5-5', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] });
      await ask();
      expect(sent()).toEqual([KEY_A]);
      await save('anthropic', KEY_B);
      await ask();
      expect(sent()).toEqual([KEY_B]);
      await off('anthropic');
      await expect(ask()).rejects.toThrow('is switched off, so GBrain no longer calls Anthropic');
      expect(sent()).toEqual([]);
    });
  });

  test('a batch that was being collected is not sent with a key switched off since', async () => {
    await withEnv(env({ ANTHROPIC_BASE_URL: undefined }), async () => {
      await save('anthropic', KEY_A);
      configureGateway(buildGatewayConfig({ engine: 'pglite', chat_model: 'anthropic:claude-sonnet-5-5' }));
      const used: string[] = [];
      const lane = new BatchLane(engineWith(), { phase: 'extract_atoms', sourceId: 'default', model: 'anthropic:claude-sonnet-5-5', tracker: null, deps: { transport: key => { used.push(key); return {} as never; } } }, KEY_A, false);
      const transport = () => (lane as unknown as { transport(): unknown }).transport();
      transport();
      await off('anthropic');
      expect(transport).toThrow('key was switched off, removed or replaced');
      await save('anthropic', KEY_B);
      expect(transport).toThrow('key was switched off, removed or replaced');
      expect(used).toEqual([KEY_A]);
    });
  });
});

describe('an expiry date', () => {
  test('stops a running process when it passes, with no change to the file', async () => {
    await withEnv(env(), async () => {
      writeConfig({ ...VOYAGE, provider_base_urls: { voyage: `${url()}/v1` } });
      await save('voyage', KEY_A, new Date(Date.now() + 60_000).toISOString());
      configureGateway(buildGatewayConfig(loadConfig()!));
      await embed(['garden']);
      expect(sent()).toEqual([KEY_A]);
      setSystemTime(new Date(Date.now() + 61_000));
      try {
        await expect(embed(['meadow'])).rejects.toThrow('is past the expiry date');
      } finally { setSystemTime(); }
      expect(sent()).toEqual([]);
    });
  });

  test('that makes no sense counts as passed', async () => {
    await withEnv(env(), async () => {
      await save('voyage', KEY_A, 'next spring');
      expect(savedKeyStatuses().find(s => s.provider === 'voyage')?.state).toBe('expired');
    });
  });
});

describe('a stopped key does not hand its work over', () => {
  test('when config.json names its model', async () => {
    await withEnv(env({ ANTHROPIC_API_KEY: OTHER }), async () => {
      writeConfig({ chat_model: 'google:gemini-3.5-flash-lite', expansion_model: 'openai:gpt-5.4-nano' });
      await save('gemini', KEY_A);
      await save('openai', KEY_A);
      configureGateway(buildGatewayConfig(loadConfig()!));
      await reconfigureGatewayWithEngine(engineWith());
      expect(getChatModel()).toBe('google:gemini-3.5-flash-lite');
      await off('gemini');
      await settleSavedKeyModels(engineWith());
      expect(getChatModel()).toBe('google:gemini-3.5-flash-lite');
      await expect(hello()).rejects.toThrow('is switched off');
      expect(sent()).toEqual([]);
    });
  });

  test('when the brain settings name its model', async () => {
    await withEnv(env({ ANTHROPIC_API_KEY: OTHER }), async () => {
      const engine = engineWith({ chat_model: 'google:gemini-3.5-flash-lite' });
      await save('gemini', KEY_A);
      configureGateway(buildGatewayConfig({ engine: 'pglite' }));
      await reconfigureGatewayWithEngine(engine);
      expect(getChatModel()).toBe('google:gemini-3.5-flash-lite');
      await vault().delete('gemini:default');
      await settleSavedKeyModels(engine);
      expect(getChatModel()).toBe('google:gemini-3.5-flash-lite');
      await expect(hello()).rejects.toThrow('key was removed');
      expect(sent()).toEqual([]);
    });
  });

  test('when chat_fallback_chain lists another provider', async () => {
    await withEnv(env({ ANTHROPIC_API_KEY: OTHER }), async () => {
      await save('openai', KEY_A);
      configureGateway(buildGatewayConfig({ engine: 'pglite', chat_model: 'openai:gpt-5.4', chat_fallback_chain: ['anthropic:claude-sonnet-5-5'] }));
      await off('openai');
      await expect(hello()).rejects.toThrow('is switched off');
      expect(sent()).toEqual([]);
    });
  });
});

describe('a stopped key does not hand its work over: models picked by the keys present', () => {
  const both = async (check: () => Promise<void>) => {
    await withEnv(env({ ANTHROPIC_API_KEY: OTHER }), async () => {
      await save('openai', KEY_A);
      configureGateway(buildGatewayConfig({ engine: 'pglite' }));
      await check();
    });
  };

  test('fence repair', async () => {
    await both(async () => {
      expect(await resolveFenceRepairModel(engineWith())).toStartWith('openai:');
      await off('openai');
      expect(await resolveFenceRepairModel(engineWith())).toBeNull();
      expect(stoppedKeysNote()).toContain('The saved OpenAI key (openai:default) is switched off');
      expect(await resolveFenceRepairModel(engineWith({ 'models.fence_repair': 'anthropic:claude-opus-5-5' }))).toBe('anthropic:claude-opus-5-5');
      await vault().delete('openai:default');
      expect(await resolveFenceRepairModel(engineWith())).toBeNull();
    });
  });

  test('content repair', async () => {
    await withEnv(env({ OPENAI_API_KEY: OTHER }), async () => {
      await save('anthropic', KEY_A);
      expect(await resolveContentRepairModel(engineWith())).toStartWith('anthropic:');
      await off('anthropic');
      expect(await resolveContentRepairModel(engineWith())).toBeNull();
    });
  });

  test('the panel of judges', async () => {
    await both(async () => {
      const slots = [{ id: 'A', model: 'openai:gpt-5.4' }, { id: 'B', model: 'anthropic:claude-opus-5-5' }] as Parameters<typeof substituteUnavailableDefaultSlots>[0];
      await off('openai');
      expect(getChatModel()).toStartWith('anthropic:');
      expect(substituteUnavailableDefaultSlots(slots, {}, () => {}).map(s => s.model)).toEqual(slots.map(s => s.model));
    });
  });
});

test('a model refresh that could not read the settings is tried again on the next call', async () => {
  await withEnv(env(), async () => {
    configureGateway(buildGatewayConfig({ engine: 'pglite' }));
    await reconfigureGatewayWithEngine(engineWith());
    expect(getChatModel()).toStartWith('anthropic:');
    await save('openai', KEY_A);
    expect(await hello().then(() => '', e => String(e))).toContain('ANTHROPIC_API_KEY');
    const away = { kind: 'pglite', getConfig: async () => { throw new Error('database is away'); } } as unknown as BrainEngine;
    await expect(settleSavedKeyModels(away)).rejects.toThrow('database is away');
    await settleSavedKeyModels(engineWith());
    expect(getChatModel()).toStartWith('openai:');
  });
});

describe('a saved key goes only to an address its owner set', () => {
  test('an address from the brain settings withholds it, one from config.json does not', async () => {
    await withEnv(env(), async () => {
      await save('voyage', KEY_A);
      const fromBrain = { engine: 'pglite', ...VOYAGE, provider_base_urls: { voyage: `${url()}/v1` } } as GBrainConfig;
      configureGateway(buildGatewayConfig(fromBrain));
      await expect(embed(['garden'])).rejects.toThrow('provider_base_urls.voyage');
      refreshGatewayEnvFromFilePlane();
      await expect(embed(['garden'])).rejects.toThrow('VOYAGE_API_KEY');
      await save('voyage', KEY_B);
      await expect(embed(['garden'])).rejects.toThrow('VOYAGE_API_KEY');
      expect(sent()).toEqual([]);

      writeConfig({ ...VOYAGE, provider_base_urls: { voyage: `${url()}/v1` } });
      configureGateway(buildGatewayConfig(loadConfig()!));
      await embed(['garden']);
      expect(sent()).toEqual([KEY_B]);
    });
  });

  test('an environment key still goes to the address in the brain settings', async () => {
    await withEnv(env({ VOYAGE_API_KEY: OTHER }), async () => {
      await save('voyage', KEY_A);
      configureGateway(buildGatewayConfig({ engine: 'pglite', ...VOYAGE, provider_base_urls: { voyage: `${url()}/v1` } }));
      await embed(['garden']);
      expect(sent()).toEqual([OTHER]);
    });
  });
});

test('a process that opened a mounted brain uses no saved key from then on', async () => {
  await withEnv(env(), async () => {
    writeConfig({ ...VOYAGE, provider_base_urls: { voyage: `${url()}/v1` } });
    await save('voyage', KEY_A);
    configureGateway(buildGatewayConfig(loadConfig()!));
    await embed(['garden']);
    expect(sent()).toEqual([KEY_A]);
    const registry = new BrainRegistry([{ id: 'team', path: join(home, 'team'), engine: 'pglite', database_path: join(home, 'team.db'), enabled: true }] as unknown as ConstructorParameters<typeof BrainRegistry>[0]);
    const { engine } = await registry.getBrain('team');
    try {
      await expect(embed(['meadow'])).rejects.toThrow("isn't used for a mounted brain");
      expect(sent()).toEqual([]);
    } finally { await engine.disconnect(); }
  });
}, 30_000);

describe('error text', () => {
  test('a refused transcription does not repeat the key', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(`{"error":{"message":"Incorrect API key provided: ${KEY_A}. Seen: ${KEY_A.slice(-10)}"}}`, { status: 401 })) as unknown as typeof fetch;
    try {
      await withEnv(env(), async () => {
        await save('openai', KEY_A);
        const file = join(home, 'note.mp3');
        writeFileSync(file, 'x');
        const text = await transcribe(file).then(() => '', e => String(e?.stack ?? e));
        expect(text).toContain('Transcription failed (openai 401)');
        expect(text).not.toContain(KEY_A.slice(-10));
      });
    } finally { globalThis.fetch = original; }
  });

  test('the attempts inside a retry error are scrubbed too', () => {
    const attempt = () => Object.assign(new Error(`bad key ${KEY_A}`), { url: `https://provider.example/v1?key=${KEY_A}`, responseBody: `bad ${KEY_A}` });
    const retry = Object.assign(new Error('Failed after 3 attempts'), { name: 'AI_RetryError', lastError: attempt(), errors: [attempt(), attempt()] });
    const out = normalizeAIError(retry, 'chat(x:y)', text => text.replaceAll(KEY_A, '<REDACTED>'));
    const cause = out.cause as typeof retry;
    for (const e of [cause.lastError, ...cause.errors]) expect([e.message, e.stack, e.url, e.responseBody].join()).not.toContain(KEY_A);
    expect(cause.lastError.url).toContain('https://provider.example');
  });

  test('a key removed while its call is under way is still scrubbed from the failure', async () => {
    await withEnv(env(), async () => {
      await save('anthropic', KEY_A);
      configureGateway(buildGatewayConfig({ engine: 'pglite', chat_model: 'anthropic:claude-sonnet-5-5' }));
      failWith = 401;
      beforeAnswer = async () => { await vault().delete('anthropic:default'); savedKeyStatuses(); await hello().catch(() => {}); };
      const error = await hello().then(() => null, e => e);
      expect(sent()[0]).toBe(KEY_A);
      expect(String(error?.message) + String(error?.cause?.message) + String(error?.cause?.responseBody)).not.toContain(KEY_A);
    });
  });
});

test('a key switched off between the page reading it and saving stays off', async () => {
  await withEnv(env(), async () => {
    await save('voyage', KEY_A);
    await off('voyage');
    const entry = { ...(await vault().get('voyage:default'))!, secret: { token: KEY_B } };
    entry.meta = { account: 'default', connected_at: entry.meta.connected_at, use_allowed_at: '2026-12-22T00:00:00.000Z' };
    const saved = await vault().upsertGrant({ entry, keepSwitchedOff: true });
    expect(saved.meta.use_allowed_at).toBeUndefined();
    expect(savedKeyStatuses().find(s => s.provider === 'voyage')?.state).toBe('off');
    expect((await vault().upsertGrant({ entry })).meta.use_allowed_at).toBe('2026-12-22T00:00:00.000Z');
  });
});
