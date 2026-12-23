/**
 * What must not turn a stopped saved key back on, or let its work move elsewhere: a replacement, an older gbrain that
 * rewrites the vault, a file that can't be read, a yes given for another key, a brain chosen later. Made-up keys and a
 * stand-in provider on localhost only.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeCreds } from '../src/commands/creds.ts';
import { resolveAnthropicKey } from '../src/core/ai/anthropic-key.ts';
import { buildGatewayConfig } from '../src/core/ai/build-gateway-config.ts';
import { chat, configureGateway, embed, getChatModel, reconfigureGatewayWithEngine, refreshGatewayEnvFromFilePlane, rerank, resetGateway } from '../src/core/ai/gateway.ts';
import { savedKeyStatuses } from '../src/core/ai/saved-provider-keys.ts';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { getCliOptions, setCliOptions } from '../src/core/cli-options.ts';
import { loadConfig, type GBrainConfig } from '../src/core/config.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { transcribe } from '../src/core/transcription.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY_A = 'fake-refusal-key-A-aaaaaaaaaaaaaa';
const KEY_B = 'fake-refusal-key-B-bbbbbbbbbbbbbb';
const OTHER = 'fake-refusal-key-other-cccccccccc';
const VOYAGE = { embedding_model: 'voyage:voyage-4', embedding_dimensions: 1024 } as const;

let home: string;
let server: ReturnType<typeof Bun.serve>;
let hits: string[];
let failWith: number | null;

beforeEach(() => {
  __resetMountedBrainForTests();
  home = mkdtempSync(join(tmpdir(), 'saved-key-refusals-'));
  mkdirSync(join(home, '.gbrain'));
  hits = [];
  failWith = null;
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const key = req.headers.get('x-api-key') ?? req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      hits.push(key);
      if (failWith) return Response.json({ error: `Incorrect API key provided: ${key}` }, { status: failWith });
      if (req.url.endsWith('/embeddings')) return Response.json({ object: 'list', model: 'm', data: [{ object: 'embedding', index: 0, embedding: Array(1024).fill(0.01) }], usage: { prompt_tokens: 1, total_tokens: 1 } });
      return Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    },
  });
});
afterEach(() => {
  setSystemTime();
  server.stop(true);
  resetGateway();
  rmSync(home, { recursive: true, force: true });
});

const url = () => `http://127.0.0.1:${server.port}`;
const file = (name: string) => join(home, '.gbrain', name);
const env = (extra: Record<string, string | undefined> = {}) => ({
  GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, GBRAIN_MODEL: undefined, GBRAIN_MODEL_DISCOVERY: '0', GBRAIN_AI_RESPONSE_CACHE: undefined,
  OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, GOOGLE_GENERATIVE_AI_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined, GROQ_API_KEY: undefined,
  OPENAI_BASE_URL: url(), ANTHROPIC_BASE_URL: url(), ...extra,
});
const vault = () => new FileVaultBackend();
const creds = async (args: string[], stdin = '') => {
  let out = '';
  const code = await executeCreds(args, { vault: vault(), stdinIsTTY: false, readStdin: async () => ({ ok: true, raw: Buffer.from(stdin) }) as never, stdout: chunk => { out += chunk; }, stderr: chunk => { out += chunk; } });
  expect(out).not.toContain(KEY_A);
  expect(out).not.toContain(KEY_B);
  return { code, out };
};
const save = async (provider: string, key = KEY_A) => expect((await creds(['set', provider, '--stdin'], key)).code).toBe(0);
const state = (provider: string) => savedKeyStatuses().find(s => s.provider === provider)!.state;
const writeConfig = (extra: Partial<GBrainConfig> = {}) => writeFileSync(file('config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'db'), ...extra }));
const start = (extra: Partial<GBrainConfig>) => { writeConfig(extra); configureGateway(buildGatewayConfig(loadConfig()!)); };
const engine = { kind: 'pglite', getConfig: async () => null } as unknown as BrainEngine;
const hello = () => chat({ messages: [{ role: 'user', content: 'hi' }] });
const sent = () => hits.splice(0);
/** The vault as a release without saved-key use rewrites it: known fields only, the rest of the folder untouched. */
const rewrittenByOlderRelease = (change: (credentials: Record<string, unknown>) => void = () => {}) => {
  const { version, clients, credentials, grant_generations } = JSON.parse(readFileSync(file('credentials.json'), 'utf8'));
  change(credentials);
  writeFileSync(file('credentials.json'), JSON.stringify({ version, clients, credentials, grant_generations }));
};

test('replacing a switched-off key on the command line leaves it off until its owner says yes', async () => {
  await withEnv(env(), async () => {
    start({ ...VOYAGE, provider_base_urls: { voyage: `${url()}/v1` } });
    await save('voyage');
    await creds(['use', 'voyage', 'off']);
    const replaced = await creds(['set', 'voyage', '--replace', '--stdin'], KEY_B);
    expect(replaced.code).toBe(0);
    expect(replaced.out).toContain('is switched off');
    expect(replaced.out).toContain('gbrain creds use voyage on');
    await expect(embed(['garden'])).rejects.toThrow('is switched off');
    expect(sent()).toEqual([]);
    await creds(['use', 'voyage', 'on', '--yes']);
    await embed(['garden']);
    expect(sent()).toEqual([KEY_B]);
    await creds(['set', 'voyage', '--replace', '--stdin'], KEY_A);
    await embed(['meadow']);
    expect(sent()).toEqual([KEY_A]);
  });
});

describe('an older gbrain that rewrites the vault', () => {
  for (const how of ['off', 'removed'] as const) {
    test(`does not release the work of a key that is ${how}`, async () => {
      await withEnv(env({ OPENAI_API_KEY: OTHER }), async () => {
        await save('anthropic');
        await creds(how === 'off' ? ['use', 'anthropic', 'off'] : ['use', 'anthropic', 'on']);
        if (how === 'removed') await vault().delete('anthropic:default');
        rewrittenByOlderRelease();
        start({ chat_fallback_chain: ['openai:gpt-5.4'] });
        await reconfigureGatewayWithEngine(engine);
        expect(getChatModel()).toStartWith('anthropic:');
        await expect(hello()).rejects.toThrow(how === 'off' ? 'is switched off' : 'key was removed');
        expect(sent()).toEqual([]);
      });
    });
  }

  test('can also be the one that removes the key', async () => {
    await withEnv(env({ OPENAI_API_KEY: OTHER }), async () => {
      await save('anthropic');
      rewrittenByOlderRelease(credentials => { delete credentials['anthropic:default']; });
      start({});
      await reconfigureGatewayWithEngine(engine);
      await expect(hello()).rejects.toThrow('key was removed');
      expect(sent()).toEqual([]);
    });
  });
});

describe('a file that cannot be read', () => {
  test('config.json withholds the saved key, because a key or an address in it would come first', async () => {
    await withEnv(env(), async () => {
      await save('anthropic');
      await save('openai');
      start({ anthropic_api_key: OTHER, chat_model: 'anthropic:claude-sonnet-5-5' });
      await hello();
      expect([sent(), resolveAnthropicKey()]).toEqual([[OTHER], OTHER]);

      writeFileSync(file('config.json'), '{ "anthropic_api_key": ');
      refreshGatewayEnvFromFilePlane();
      expect(state('anthropic')).toBe('config_unreadable');
      await expect(hello()).rejects.toThrow("config.json can't be read");
      resetGateway();
      expect(resolveAnthropicKey()).toBeUndefined();
      const audio = join(home, 'note.mp3');
      writeFileSync(audio, 'x');
      const original = globalThis.fetch;
      let called = false;
      globalThis.fetch = (async () => { called = true; return new Response('{}'); }) as unknown as typeof fetch;
      try { await transcribe(audio).catch(() => {}); } finally { globalThis.fetch = original; }
      expect([called, sent()]).toEqual([false, []]);
    });
  });

  test('config.json that is repaired gives the saved key back to a running process', async () => {
    await withEnv(env(), async () => {
      const config = { ...VOYAGE, provider_base_urls: { voyage: `${url()}/v1` } };
      await save('voyage');
      start(config);
      writeFileSync(file('config.json'), 'not json');
      await expect(embed(['garden'])).rejects.toThrow('VOYAGE_API_KEY');
      writeConfig(config);
      await embed(['garden']);
      expect(sent()).toEqual([KEY_A]);
    });
  });

  for (const name of ['credentials.json', 'used-provider-keys.json']) {
    test(`${name} does not release the work of a stopped key`, async () => {
      await withEnv(env({ OPENAI_API_KEY: OTHER }), async () => {
        await save('anthropic');
        await creds(['use', 'anthropic', 'off']);
        writeFileSync(file(name), 'damaged');
        start({ chat_fallback_chain: ['openai:gpt-5.4'] });
        await reconfigureGatewayWithEngine(engine);
        await expect(hello()).rejects.toThrow("saved keys can't be read");
        expect(sent()).toEqual([]);
      });
    });
  }

  test('used-provider-keys.json does not stop other writes to the vault, and a switched-off key stays off', async () => {
    await withEnv(env(), async () => {
      await save('voyage');
      await save('openai');
      await creds(['use', 'openai', 'off']);
      writeFileSync(file('used-provider-keys.json'), 'damaged');
      await vault().put({ id: 'google:a@example.com', provider: 'google', kind: 'oauth2', client_ref: 'byo', secret: { refresh_token: 'fake-refresh' }, meta: { account: 'a@example.com', connected_at: '2026-12-22T00:00:00.000Z' } });
      expect((await vault().get('google:a@example.com'))?.secret.refresh_token).toBe('fake-refresh');
      expect((await creds(['set', 'openai', '--replace', '--stdin'], KEY_B)).code).toBe(0);
      rmSync(file('used-provider-keys.json'));
      expect([state('voyage'), state('openai')]).toEqual(['usable', 'declined']);
    });
  });

  test('credentials.json changes nothing for someone who never used a saved key', async () => {
    await withEnv(env({ OPENAI_API_KEY: OTHER }), async () => {
      writeFileSync(file('credentials.json'), 'damaged');
      start({});
      await reconfigureGatewayWithEngine(engine);
      expect(getChatModel()).toStartWith('openai:');
      expect(existsSync(file('used-provider-keys.json'))).toBe(false);
    });
  });
});

test('an expired key does not hand its work to another provider', async () => {
  await withEnv(env({ OPENAI_API_KEY: OTHER }), async () => {
    await save('anthropic');
    const entry = (await vault().get('anthropic:default'))!;
    await vault().put({ ...entry, secret: { ...entry.secret, expiry: new Date(Date.now() + 60_000).toISOString() } });
    start({ chat_fallback_chain: ['openai:gpt-5.4'] });
    setSystemTime(new Date(Date.now() + 61_000));
    await expect(hello()).rejects.toThrow('is past the expiry date');
    expect(sent()).toEqual([]);
  });
});

test('a save prepared before the switch-off, and a yes for a key replaced since, are both refused', async () => {
  await withEnv(env(), async () => {
    await save('openai');
    const seen = (await vault().get('openai:default'))!;
    await creds(['use', 'openai', 'off']);
    await expect(vault().commitGrant({ entry: seen, expectedGeneration: seen.meta.grant_generation! })).rejects.toMatchObject({ code: 'vault_generation_changed' });
    expect(state('openai')).toBe('off');

    const asked = (await vault().get('openai:default'))!;
    await creds(['set', 'openai', '--replace', '--stdin'], KEY_B);
    await expect(vault().setProviderKeyUse('openai:default', true, asked.meta.grant_generation)).rejects.toMatchObject({ code: 'vault_generation_changed' });
    expect(state('openai')).toBe('off');
  });
});

test('a key stopped while the gateway is being set up is not kept', async () => {
  await withEnv(env(), async () => {
    await save('anthropic');
    writeConfig({ chat_model: 'anthropic:claude-sonnet-5-5' });
    const built = buildGatewayConfig(loadConfig()!);
    await creds(['use', 'anthropic', 'off']);
    configureGateway(built);
    expect(resolveAnthropicKey()).toBeUndefined();
    await expect(hello()).rejects.toThrow('is switched off');
    expect(sent()).toEqual([]);
  });
});

test('a process that turns to another brain after it started stops using the saved key', async () => {
  const before = getCliOptions();
  await withEnv(env(), async () => {
    await save('voyage');
    start({ ...VOYAGE, provider_base_urls: { voyage: `${url()}/v1` } });
    await embed(['garden']);
    expect(sent()).toEqual([KEY_A]);
    setCliOptions({ ...before, brain: 'team' });
    try { await expect(embed(['meadow'])).rejects.toThrow("isn't used for a mounted brain"); } finally { setCliOptions(before); }
    expect(sent()).toEqual([]);
  });
});

test('a refused rerank does not repeat the key', async () => {
  await withEnv(env(), async () => {
    await save('voyage');
    start({ reranker_model: 'voyage:rerank-2.5', provider_base_urls: { voyage: `${url()}/v1` } } as Partial<GBrainConfig>);
    failWith = 401;
    const error = await rerank({ query: 'garden', documents: ['a', 'b'] }).then(() => null, e => e as Error);
    expect(sent()).toEqual([KEY_A]);
    expect(error?.message).toContain('rerank HTTP 401');
    expect(error?.message).not.toContain(KEY_A);
    expect(error?.message).not.toContain(KEY_A.slice(-8));
  });
});
