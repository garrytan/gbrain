/**
 * The keys saved on the Connections page (or with `gbrain creds set`) reach the provider request, for each of the four
 * providers GBrain calls itself. Made-up keys and a stand-in provider on localhost only.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chat, configureGateway, embed, getChatModel, reconfigureGatewayWithEngine, resetGateway, settleSavedKeyModels } from '../src/core/ai/gateway.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { hasAnthropicKey, resolveAnthropicKey } from '../src/core/ai/anthropic-key.ts';
import { PAID_JOB_LABELS } from '../src/core/ai/saved-key-report.ts';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { savedKeyStatuses } from '../src/core/ai/saved-provider-keys.ts';
import { resolveTierDefault } from '../src/core/model-config.ts';
import { getCliOptions, setCliOptions } from '../src/core/cli-options.ts';
import { loadConfig } from '../src/core/config.ts';
import { GATEWAY_REFRESH_JOB_NAMES } from '../src/commands/jobs.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { buildGatewayConfig } from '../src/core/ai/build-gateway-config.ts';
import { executeCreds } from '../src/commands/creds.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY_A = 'fake-saved-key-A-0000000000000000';
const KEY_B = 'fake-saved-key-B-1111111111111111';
const OTHER = 'fake-other-key-9999999999999999';

let home: string;
let server: ReturnType<typeof Bun.serve>;
let hits: Array<{ path: string; key: string }>;

beforeEach(() => {
  __resetMountedBrainForTests();
  home = mkdtempSync(join(tmpdir(), 'saved-keys-'));
  hits = [];
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const key = req.headers.get('x-api-key') ?? req.headers.get('x-goog-api-key') ?? req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      hits.push({ path, key });
      const body = await req.json().catch(() => ({})) as { input?: unknown; requests?: unknown[] };
      const usage = { prompt_tokens: 1, total_tokens: 1 };
      if (path.endsWith('/embeddings')) {
        const n = Array.isArray(body.input) ? body.input.length : 1;
        return Response.json({ object: 'list', model: 'm', data: Array.from({ length: n }, (_, index) => ({ object: 'embedding', index, embedding: Array(1024).fill(0.01) })), usage });
      }
      if (path.includes(':batchEmbedContents')) return Response.json({ embeddings: (body.requests ?? [1]).map(() => ({ values: Array(1024).fill(0.01) })) });
      if (path.includes(':embedContent')) return Response.json({ embedding: { values: Array(1024).fill(0.01) } });
      return Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    },
  });
});

afterEach(() => {
  server.stop(true);
  resetGateway();
  _resetCliExitVerdictForTests();
  process.exitCode = 0; // a refused `creds use` leaves its exit code behind
  rmSync(home, { recursive: true, force: true });
});

const env = (extra: Record<string, string | undefined> = {}) => {
  const url = `http://127.0.0.1:${server.port}`;
  return {
    GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, GBRAIN_MODEL_DISCOVERY: '0', GBRAIN_AI_RESPONSE_CACHE: undefined,
    OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GOOGLE_GENERATIVE_AI_API_KEY: undefined, GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, VOYAGE_API_KEY: undefined,
    OPENAI_BASE_URL: url, ANTHROPIC_BASE_URL: url, GOOGLE_GENERATIVE_AI_BASE_URL: url,
    ...extra,
  };
};

const CALLS: Array<{ provider: string; variable: string; config: Partial<GBrainConfig>; call: () => Promise<unknown> }> = [
  { provider: 'openai', variable: 'OPENAI_API_KEY', config: { embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1024 }, call: () => embed(['garden']) },
  { provider: 'gemini', variable: 'GOOGLE_GENERATIVE_AI_API_KEY', config: { embedding_model: 'google:gemini-embedding-001', embedding_dimensions: 1024 }, call: () => embed(['garden']) },
  { provider: 'voyage', variable: 'VOYAGE_API_KEY', config: { embedding_model: 'voyage:voyage-4', embedding_dimensions: 1024 }, call: () => embed(['garden']) },
  { provider: 'anthropic', variable: 'ANTHROPIC_API_KEY', config: { chat_model: 'anthropic:claude-sonnet-5-5' }, call: () => chat({ messages: [{ role: 'user', content: 'hi' }] }) },
];

/** The stand-in's address is the owner's own, so it comes from config.json: one from the brain's settings withholds a saved key. */
const start = (config: Partial<GBrainConfig>) => {
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'db'), provider_base_urls: { voyage: `http://127.0.0.1:${server.port}/v1` } }));
  configureGateway(buildGatewayConfig({ ...loadConfig()!, ...config }));
};

const creds = async (args: string[], stdin = ''): Promise<{ code: number; out: string }> => {
  let out = '';
  const code = await executeCreds(args, {
    vault: new FileVaultBackend(), stdinIsTTY: false, readStdin: async () => ({ ok: true, raw: Buffer.from(stdin) }) as never,
    stdout: chunk => { out += chunk; }, stderr: chunk => { out += chunk; },
  });
  return { code, out };
};

/** A key as an older release saved it: no word from its owner about spending. */
const saveAsOlderRelease = async (provider: string, key: string) => {
  await new FileVaultBackend().upsertGrant({ entry: {
    id: `${provider}:default`, provider, kind: 'api_key', client_ref: 'byo', secret: { token: key }, meta: { account: 'default', connected_at: '2026-12-01T00:00:00.000Z' },
  } });
};

const save = async (provider: string, key: string, args: string[] = []) => {
  const { code, out } = await creds(['set', provider, '--stdin', ...args], key);
  expect(out).not.toContain(key);
  expect(code).toBe(0);
};

const usedKeys = () => hits.splice(0).map(h => h.key);

describe('a saved provider key', () => {
  for (const c of CALLS) {
    test(`${c.provider}: save A, replace with B, remove, all in one running process`, async () => {
      await withEnv(env(), async () => {
        start(c.config);
        if (c.provider === 'openai') await c.call(); // #4385: with OPENAI_BASE_URL set, a local server that needs no key gets a placeholder
        else await expect(c.call()).rejects.toThrow(c.variable);
        expect(usedKeys()).toEqual(c.provider === 'openai' ? ['unauthenticated'] : []);

        await save(c.provider, KEY_A);
        expect(usedKeys()).toEqual([]);
        await c.call();
        expect(usedKeys()).toEqual([KEY_A]);

        await save(c.provider, KEY_B, ['--replace']);
        await c.call();
        expect(usedKeys()).toEqual([KEY_B]);

        await new FileVaultBackend().delete(`${c.provider}:default`);
        await expect(c.call()).rejects.toThrow(/key was removed, so GBrain no longer calls/);
        expect(usedKeys()).toEqual([]);
      });
    });

    test(`${c.provider}: an environment key wins, before and after a save`, async () => {
      await withEnv(env({ [c.variable]: OTHER }), async () => {
        start(c.config);
        await save(c.provider, KEY_A);
        await c.call();
        expect(usedKeys()).toEqual([OTHER]);
      });
    });
  }

  test('config.json wins over a saved key', async () => {
    await withEnv(env(), async () => {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'db'), openai_api_key: OTHER, embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1024 }));
      configureGateway(buildGatewayConfig(loadConfig()!));
      const { out } = await creds(['set', 'openai', '--stdin'], KEY_A);
      expect(out).toContain('Saved, but openai_api_key in config.json is in use.');
      await embed(['garden']);
      expect(usedKeys()).toEqual([OTHER]);
    });
  });

  test('saving says when an environment variable is in use instead', async () => {
    await withEnv(env({ GEMINI_API_KEY: OTHER }), async () => {
      expect((await creds(['set', 'gemini', '--stdin'], KEY_A)).out).toContain('Saved, but GEMINI_API_KEY is in use.');
    });
  });

  test('a process that starts later uses it, and one already running sees every change', async () => {
    await withEnv(env(), async () => {
      start({});
      const child = Bun.spawn([process.execPath, '-e', `
        import { configureGateway, embed } from ${JSON.stringify(join(import.meta.dir, '../src/core/ai/gateway.ts'))};
        import { buildGatewayConfig } from ${JSON.stringify(join(import.meta.dir, '../src/core/ai/build-gateway-config.ts'))};
        configureGateway(buildGatewayConfig({ engine: 'pglite', embedding_model: 'voyage:voyage-4', embedding_dimensions: 1024, provider_base_urls: { voyage: 'http://127.0.0.1:${server.port}/v1' } }));
        for await (const line of console) { await embed(['garden']).then(() => console.log('ok'), e => console.log(e.message)); }
      `], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', env: { ...process.env } });
      const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      const ask = async () => { child.stdin.write('go\n'); child.stdin.flush(); return (await lines.read()).value!.trim(); };
      try {
        expect(await ask()).toContain('VOYAGE_API_KEY');
        await save('voyage', KEY_A);
        expect([await ask(), usedKeys()]).toEqual(['ok', [KEY_A]]);
        await save('voyage', KEY_B, ['--replace']);
        expect([await ask(), usedKeys()]).toEqual(['ok', [KEY_B]]);
        await new FileVaultBackend().delete('voyage:default');
        expect(await ask()).toContain('key was removed');
        expect(usedKeys()).toEqual([]);
      } finally { child.stdin.end(); await child.exited; }
    });
  });
});

describe('spending needs the owner to say yes', () => {
  const voyage = CALLS.find(c => c.provider === 'voyage')!;

  test('a key saved by an older release is used by nothing until its owner allows it', async () => {
    await withEnv(env(), async () => {
      await saveAsOlderRelease('voyage', KEY_A);
      start(voyage.config);
      await expect(voyage.call()).rejects.toThrow(/it was saved before GBrain used saved keys.*gbrain creds use voyage on/);

      const refused = await creds(['use', 'voyage', 'on', '--json']);
      expect(refused.code).toBe(3);
      await expect(voyage.call()).rejects.toThrow('VOYAGE_API_KEY');
      expect(usedKeys()).toEqual([]);

      expect((await creds(['use', 'voyage', 'on', '--yes'])).code).toBe(0);
      await voyage.call();
      expect(usedKeys()).toEqual([KEY_A]);
    });
  });

  test('switching it off keeps the key and stops the calls', async () => {
    await withEnv(env(), async () => {
      start(voyage.config);
      await save('voyage', KEY_A);
      expect((await creds(['use', 'voyage', 'off'])).out).toContain('The key is still saved.');
      await expect(voyage.call()).rejects.toThrow(/is switched off, so GBrain no longer calls Voyage/);
      expect((await new FileVaultBackend().get('voyage:default'))?.secret.token).toBe(KEY_A);
      expect(usedKeys()).toEqual([]);
    });
  });

  test('an imported key stays off', async () => {
    await withEnv(env({ PASS: 'a long passphrase for a test' }), async () => {
      await save('voyage', KEY_A);
      const file = join(home, 'bundle.json');
      expect((await creds(['export', '--out', file, '--passphrase-env', 'PASS'])).code).toBe(0);
      expect(readFileSync(file, 'utf8')).not.toContain(KEY_A);
      await new FileVaultBackend().delete('voyage:default');
      expect((await creds(['import', file, '--passphrase-env', 'PASS'])).code).toBe(0);
      start(voyage.config);
      await expect(voyage.call()).rejects.toThrow('gbrain creds use voyage on');
      expect(usedKeys()).toEqual([]);
    });
  });
});

describe('a stopped key does not hand its work to another provider', () => {
  const fakeEngine = { getConfig: async () => null, kind: 'pglite' } as unknown as BrainEngine;

  test('a removed or switched-off Anthropic key keeps the default model on Anthropic, also after a restart', async () => {
    await withEnv(env({ OPENAI_API_KEY: OTHER }), async () => {
      expect(resolveTierDefault('reasoning')).toStartWith('openai:');
      await save('anthropic', KEY_A);
      expect(resolveTierDefault('reasoning')).toStartWith('anthropic:');
      await creds(['use', 'anthropic', 'off']);
      expect(resolveTierDefault('reasoning')).toStartWith('anthropic:');
      await new FileVaultBackend().delete('anthropic:default');
      start({});
      await reconfigureGatewayWithEngine(fakeEngine);
      expect(getChatModel()).toStartWith('anthropic:');
      await expect(chat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow('key was removed');
      expect(usedKeys()).toEqual([]);
    });
  });

  test('a key that was never in use leaves the default model where it was', async () => {
    await withEnv(env({ OPENAI_API_KEY: OTHER }), async () => {
      await saveAsOlderRelease('anthropic', KEY_A);
      expect(resolveTierDefault('reasoning')).toStartWith('openai:');
      await new FileVaultBackend().delete('anthropic:default');
      expect(resolveTierDefault('reasoning')).toStartWith('openai:');
    });
  });

  test('a running server picks up the default model a new key makes available', async () => {
    await withEnv(env(), async () => {
      start({});
      await reconfigureGatewayWithEngine(fakeEngine);
      expect(getChatModel()).toStartWith('anthropic:');
      await save('openai', KEY_A);
      await settleSavedKeyModels(fakeEngine);
      expect(getChatModel()).toStartWith('openai:');
    });
  });

  test('code that builds its own Anthropic client stops at once too', async () => {
    await withEnv(env(), async () => {
      await save('anthropic', KEY_A);
      start({});
      expect(resolveAnthropicKey()).toBe(KEY_A);
      await new FileVaultBackend().delete('anthropic:default');
      expect(hasAnthropicKey()).toBe(false);
    });
  });
});

describe('the saved key belongs to the main brain only', () => {
  const voyage = CALLS.find(c => c.provider === 'voyage')!;
  const refuses = async (reason: string) => {
    start(voyage.config);
    await expect(voyage.call()).rejects.toThrow(reason);
    expect(usedKeys()).toEqual([]);
  };

  test('--brain', async () => {
    const before = getCliOptions();
    await withEnv(env(), async () => {
      await save('voyage', KEY_A);
      setCliOptions({ ...before, brain: 'team' });
      try { await refuses("belongs to this computer's main brain and isn't used for a mounted brain. Set VOYAGE_API_KEY"); } finally { setCliOptions(before); }
    });
  });

  test('GBRAIN_BRAIN_ID, and an id that makes no sense', async () => {
    await withEnv(env(), async () => save('voyage', KEY_A));
    await withEnv(env({ GBRAIN_BRAIN_ID: 'team' }), () => refuses("isn't used for a mounted brain"));
    await withEnv(env({ GBRAIN_BRAIN_ID: 'Not A Brain!' }), () => refuses("GBrain can't tell which brain is meant here"));
  });

  test('a folder file', async () => {
    const folder = join(home, 'team-notes');
    mkdirSync(folder, { mode: 0o755 });
    writeFileSync(join(folder, '.gbrain-mount'), 'team\n', { mode: 0o644 });
    const cwd = process.cwd();
    await withEnv(env(), async () => {
      await save('voyage', KEY_A);
      process.chdir(folder);
      try { await refuses("isn't used for a mounted brain"); } finally { process.chdir(cwd); }
    });
  });

  test('another account of the same provider is never used', async () => {
    await withEnv(env(), async () => {
      expect((await creds(['set', 'voyage', '--account', 'work', '--stdin'], KEY_B)).code).toBe(0);
      await refuses('VOYAGE_API_KEY');
      await save('voyage', KEY_A);
      await new FileVaultBackend().delete('voyage:default');
      await refuses('key was removed');
    });
  });
});

test('a vault that cannot be read supplies no key and its text reaches no error', async () => {
  await withEnv(env(), async () => {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'credentials.json'), `{ "credentials": ${KEY_A}`);
    expect(savedKeyStatuses().map(s => s.state)).toEqual(['unreadable', 'unreadable', 'unreadable', 'unreadable']);
    start(CALLS[2]!.config);
    const error = await embed(['garden']).then(() => '', e => String(e?.stack ?? e));
    expect(error).toContain('VOYAGE_API_KEY');
    expect(error).not.toContain(KEY_A);
  });
});

test('every queued job that calls a provider has a label the owner can read', () => {
  const labelled = new Set([...Object.keys(PAID_JOB_LABELS.search_index), ...Object.keys(PAID_JOB_LABELS.chat)]);
  expect([...GATEWAY_REFRESH_JOB_NAMES].filter(name => !labelled.has(name))).toEqual([]);
});
