/**
 * "Use this key first": a provider key its owner types on the connections page (`use_first: true`) is the key GBrain
 * calls the provider with, also when the server has its own in the environment, config.json or the brain's settings, and
 * the server's own comes back when it is stopped. Through the real admin route and the real gateway, with made-up keys
 * and a stand-in provider on localhost. Postgres too when DATABASE_URL is set.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { mountAdminConnections } from '../src/commands/serve-http-connections.ts';
import { executeCreds } from '../src/commands/creds.ts';
import { embeddingKeySource } from '../src/commands/doctor/checks/embedding-health.ts';
import { resolveAnthropicKey } from '../src/core/ai/anthropic-key.ts';
import { buildGatewayConfig } from '../src/core/ai/build-gateway-config.ts';
import { chat, configureGateway, embed, freshGatewayConfig, reconfigureGatewayWithEngine, refreshGatewayEnvFromFilePlane, requireConfig, resetGateway } from '../src/core/ai/gateway.ts';
import { embeddingAuthFailedError } from '../src/core/ai/key-warnings.ts';
import { mergedProviderEnv, providerKeyShadows } from '../src/core/ai/provider-env.ts';
import { savedKeyStatuses } from '../src/core/ai/saved-provider-keys.ts';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { getCliOptions, setCliOptions } from '../src/core/cli-options.ts';
import { loadConfig, loadConfigWithEngine, type GBrainConfig } from '../src/core/config.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { legacyMessagesClient } from '../src/core/minions/handlers/subagent.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const TYPED = 'fake-typed-key-0000000000000000';
const SECOND = 'fake-second-key-1111111111111111';
const SERVER = 'fake-server-key-9999999999999999';
const COOKIE = 'gbrain_admin=' + 'a'.repeat(64);

for (const kind of testBackends()) {
  describe(`a key typed to go first (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let home: string;
    let app: Server;
    let base: string;
    let provider: ReturnType<typeof Bun.serve>;
    let calls: string[];
    let checks: string[];
    let checkAnswer: (key: string) => Response | Promise<Response>;
    let beforeAnswer: () => Promise<void>;
    let refuse: string | null;
    let logs: string[];

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
    }, 120_000);
    afterAll(async () => { await close(); });

    beforeEach(async () => {
      __resetMountedBrainForTests();
      home = mkdtempSync(join(tmpdir(), 'key-first-'));
      calls = [];
      checks = [];
      logs = [];
      refuse = null;
      beforeAnswer = async () => {};
      checkAnswer = () => Response.json({ object: 'list', data: [] });
      provider = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(req) {
          const path = new URL(req.url).pathname;
          const key = req.headers.get('x-api-key') ?? req.headers.get('x-goog-api-key') ?? req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
          const body = await req.json().catch(() => ({})) as { model?: string; input?: unknown };
          if (path.endsWith('/models') || body.model === 'voyage-4-lite') { checks.push(key); return checkAnswer(key); }
          calls.push(key);
          await beforeAnswer();
          if (refuse === key) return Response.json({ type: 'error', error: { type: 'authentication_error', message: `Incorrect API key provided: ${key}` } }, { status: 401 });
          if (path.endsWith('/embeddings')) return Response.json({ object: 'list', model: 'm', data: [{ object: 'embedding', index: 0, embedding: Array(1024).fill(0.01) }], usage: { prompt_tokens: 1, total_tokens: 1 } });
          if (path.includes('mbedContent')) return Response.json({ embeddings: [{ values: Array(1024).fill(0.01) }], embedding: { values: Array(1024).fill(0.01) } });
          return Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
        },
      });
      const web = express();
      web.use(cookieParser());
      await new Promise<void>(resolve => { app = web.listen(0, '127.0.0.1', () => resolve()); });
      base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
      mountAdminConnections(web, {
        engine, issuerUrl: new URL(base), requireAdmin: createRequireAdmin(new Map([['a'.repeat(64), Date.now() + 3_600_000]])), adminLimits: createAdminLimiters(), usageGbrainHome: home,
      } as unknown as Parameters<typeof mountAdminConnections>[1], { gbrainHome: home, log: line => { logs.push(line); } });
    });
    afterEach(async () => {
      setSystemTime();
      await new Promise<void>(resolve => app.close(() => resolve()));
      provider.stop(true);
      resetGateway();
      __resetMountedBrainForTests();
      rmSync(home, { recursive: true, force: true });
    });

    const url = () => `http://127.0.0.1:${provider.port}`;
    const env = (extra: Record<string, string | undefined> = {}) => ({
      GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, GBRAIN_MODEL: undefined, GBRAIN_MODEL_DISCOVERY: '0', GBRAIN_AI_RESPONSE_CACHE: undefined,
      OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, GOOGLE_GENERATIVE_AI_API_KEY: undefined, GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, VOYAGE_API_KEY: undefined,
      OPENAI_BASE_URL: url(), ANTHROPIC_BASE_URL: url(), GOOGLE_GENERATIVE_AI_BASE_URL: url(), ...extra,
    });
    const writeConfig = (extra: Partial<GBrainConfig> = {}) => {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'db'), provider_base_urls: { voyage: `${url()}/v1` }, ...extra }));
    };
    /** Sets the gateway up the way `gbrain serve` does: config.json, then the brain's settings. */
    const start = async (extra: Partial<GBrainConfig> = {}) => {
      writeConfig(extra);
      configureGateway(buildGatewayConfig((await loadConfigWithEngine(engine, loadConfig()!))!));
      await reconfigureGatewayWithEngine(engine);
    };
    const list = async () => {
      const res = await fetch(`${base}/admin/api/v1/connections`, { headers: { cookie: COOKIE } });
      const text = await res.text();
      for (const key of [TYPED, SECOND, SERVER]) expect(text).not.toContain(key);
      return JSON.parse(text) as { csrf_token: string; providers: Array<Record<string, any>>; connections: Array<Record<string, any>> };
    };
    const row = async (name: string) => (await list()).providers.find(p => p.provider === name)!;
    const connection = async (id: string) => (await list()).connections.find(c => c.credential_id === id)!;
    const post = async (path: string, body: unknown): Promise<{ status: number; body: Record<string, any> }> => {
      const { csrf_token } = await list();
      const res = await fetch(`${base}/admin/api/v1/connections/${path}`, { method: 'POST', headers: { cookie: COOKIE, origin: base, 'content-type': 'application/json', 'x-gbrain-csrf': csrf_token }, body: JSON.stringify(body) });
      const text = await res.text();
      for (const key of [TYPED, SECOND, SERVER]) expect(text).not.toContain(key);
      return { status: res.status, body: JSON.parse(text) };
    };
    const type = (name: string, secret = TYPED, extra: object = {}) => post(`${name}:default/secret`, { secret, save_mode: 'save_unverified', use_first: true, ...extra });
    const vault = () => new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
    const used = () => calls.splice(0);

    const PROVIDERS = [
      { name: 'openai', variable: 'OPENAI_API_KEY', field: 'openai_api_key', config: { embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1024 }, call: () => embed(['garden']) },
      { name: 'gemini', variable: 'GEMINI_API_KEY', field: 'google_api_key', config: { embedding_model: 'google:gemini-embedding-001', embedding_dimensions: 1024 }, call: () => embed(['garden']) },
      { name: 'voyage', variable: 'VOYAGE_API_KEY', field: 'voyage_api_key', config: { embedding_model: 'voyage:voyage-4', embedding_dimensions: 1024 }, call: () => embed(['garden']) },
      { name: 'anthropic', variable: 'ANTHROPIC_API_KEY', field: 'anthropic_api_key', config: { chat_model: 'anthropic:claude-sonnet-5-5' }, call: () => chat({ messages: [{ role: 'user', content: 'hi' }] }) },
    ] as const;
    const [openai, , voyage, anthropic] = PROVIDERS;

    for (const p of PROVIDERS) {
      test(`${p.name}: used at once over the environment, and the server's key comes back after each way to stop it`, async () => {
        await withEnv(env({ [p.variable]: SERVER }), async () => {
          await start(p.config);
          await p.call();
          expect(used()).toEqual([SERVER]);
          expect(await row(p.name)).toMatchObject({ key_in_use: 'environment', env_var_name: p.variable, saved_key: 'none', saved_key_can_go_first: true, saved_key_first: false, fallback_key: 'none', fallback_env_var_name: null });

          const saved = await type(p.name);
          expect(saved.status).toBe(200);
          expect(checks.splice(0)).toEqual([TYPED]);
          const inUse = { key_in_use: 'saved', env_var_name: null, saved_key: 'on', saved_key_note: null, saved_key_can_go_first: true, saved_key_first: true, fallback_key: 'environment', fallback_env_var_name: p.variable };
          expect(saved.body).toMatchObject({ verified: true, save_mode: 'save_unverified', notice: null, provider_row: inUse, connection: { status: 'ready', source: 'vault_file', env_shadowed: false, env_var_name: null } });
          expect(saved.body.connection.last_verified_at).toBeString();
          expect(await connection(`${p.name}:default`)).toMatchObject({ source: 'vault_file', env_shadowed: false, status: 'ready' });
          await p.call();
          expect(used()).toEqual([TYPED]);

          const off = await post(`${p.name}:default/use`, { enabled: false });
          expect(off.body.notice).toMatch(new RegExp(`^GBrain calls \\w+ with ${p.variable} again\\.$`));
          expect(off.body.provider_row).toMatchObject({ key_in_use: 'environment', env_var_name: p.variable, saved_key: 'off', saved_key_first: true, fallback_key: 'none', fallback_env_var_name: null });
          await p.call();
          expect(used()).toEqual([SERVER]);

          const on = await post(`${p.name}:default/use`, { enabled: true, expected_generation: off.body.grant_generation });
          expect(on.body).toMatchObject({ notice: null, provider_row: inUse });
          await p.call();
          expect(used()).toEqual([TYPED]);

          expect((await type(p.name, SECOND)).status).toBe(200);
          await p.call();
          expect(used()).toEqual([SECOND]);

          const removed = await post(`${p.name}:default/revoke`, {});
          expect(removed.body).toMatchObject({ outcome: 'file_deleted_env_still_active', env_still_active: true, env_var_name: p.variable, connection: { source: 'env', env_shadowed: true }, provider_row: { key_in_use: 'environment', saved_key: 'removed', saved_key_first: false } });
          expect(removed.body.notice).toMatch(new RegExp(`with ${p.variable} again\\.$`));
          await p.call();
          expect(used()).toEqual([SERVER]);
          expect(logs.join('\n')).not.toMatch(/fake-(typed|second|server)-key/);
        });
      });

      test(`${p.name}: a process that starts later uses it, also over config.json`, async () => {
        await withEnv(env(), async () => {
          await start({ ...p.config, [p.field]: SERVER });
          expect((await type(p.name)).body.provider_row).toMatchObject({ key_in_use: 'saved', fallback_key: 'config_file', fallback_env_var_name: null });
          resetGateway();
          await start({ ...p.config, [p.field]: SERVER });
          await p.call();
          expect(used()).toEqual([TYPED]);
          await post(`${p.name}:default/revoke`, {});
          await p.call();
          expect(used()).toEqual([SERVER]);
        });
      });

      test(`${p.name}: goes before a key in the brain's settings, which comes back`, async () => {
        await withEnv(env(), async () => {
          await engine.setConfig(p.field, SERVER);
          try {
            await start(p.config);
            await p.call();
            await type(p.name);
            await p.call();
            await post(`${p.name}:default/revoke`, {});
            await p.call();
            expect(used()).toEqual([SERVER, TYPED, SERVER]);
            await type(p.name);
            resetGateway();
            await start(p.config);
            await p.call();
            await post(`${p.name}:default/revoke`, {});
            await p.call();
            expect(used()).toEqual([TYPED, SERVER]);
          } finally { await engine.unsetConfig(p.field); }
        });
      });
    }

    test('saved without the wish, the server\'s key stays, and a replacement needs the wish again', async () => {
      await withEnv(env({ OPENAI_API_KEY: SERVER }), async () => {
        await start(openai.config);
        const plain = await post('openai:default/secret', { secret: TYPED, save_mode: 'save_unverified' });
        expect(plain.body).toMatchObject({ verified: false, notice: 'Saved, but OPENAI_API_KEY is in use.', provider_row: { key_in_use: 'environment', saved_key: 'on', saved_key_first: false }, connection: { env_shadowed: true, status: 'ready' } });
        expect(checks).toEqual([]);
        await openai.call();
        await type('openai');
        await openai.call();
        await post('openai:default/secret', { secret: SECOND, save_mode: 'save_unverified' });
        await openai.call();
        await type('openai');
        await openai.call();
        const code = await executeCreds(['set', 'openai', '--stdin', '--replace'], { vault: vault(), stdinIsTTY: false, readStdin: async () => ({ ok: true, raw: Buffer.from(SECOND) }) as never, stdout: () => {}, stderr: () => {} });
        expect(code).toBe(0);
        await openai.call();
        expect(used()).toEqual([SERVER, TYPED, SERVER, TYPED, SERVER]);
      });
    });

    test('a key that did not pass the check is not saved, and the one from before stays in use', async () => {
      await withEnv(env({ OPENAI_API_KEY: SERVER }), async () => {
        await start(openai.config);
        const cases: Array<[() => Response | Promise<Response>, number, string, boolean]> = [
          [() => Response.json({ error: { message: `Incorrect API key provided: ${SECOND}` } }, { status: 401 }), 422, 'PROBE_FAILED', false],
          [() => Response.json({ error: { message: 'missing scope' } }, { status: 403 }), 422, 'KEY_NOT_CONFIRMED', false],
          [() => new Response('<html>Sign in to the wifi</html>'), 422, 'KEY_NOT_CONFIRMED', false],
          [() => new Response('', { status: 302, headers: { location: 'https://elsewhere.example/' } }), 422, 'PROBE_FAILED', true],
          [() => new Response('no', { status: 503 }), 422, 'PROBE_FAILED', true],
          [() => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } }), 429, 'UPSTREAM_RATE_LIMITED', true],
        ];
        const tryAll = async (inUse: string) => {
          for (const [answer, status, code, retryable] of cases) {
            checkAnswer = answer;
            for (const save_mode of ['save_unverified', 'verify_first']) {
              const res = await type('openai', SECOND, { save_mode });
              expect(res).toMatchObject({ status, body: { code, retryable } });
              if (code === 'UPSTREAM_RATE_LIMITED') expect(res.body.retry_after).toBe(7);
            }
            await openai.call();
            expect(used()).toEqual([inUse]);
          }
        };
        await tryAll(SERVER);
        expect(await vault().get('openai:default')).toBeNull();
        checkAnswer = () => Response.json({ data: [] });
        await type('openai');
        await tryAll(TYPED);
        expect((await vault().get('openai:default'))?.secret.token).toBe(TYPED);
        expect(logs.join('\n')).not.toContain(SECOND);

        checkAnswer = () => Response.json({ error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }, { status: 400 });
        expect(await type('gemini')).toMatchObject({ status: 422, body: { code: 'PROBE_FAILED', retryable: false } });
      });
    });

    test('the check goes to the owner\'s own address only, and not at all while config.json cannot be read', async () => {
      await withEnv(env({ VOYAGE_API_KEY: SERVER }), async () => {
        const elsewhere: string[] = [];
        const other = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) { elsewhere.push(req.headers.get('authorization') ?? ''); return Response.json({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: Array(1024).fill(0.01) }], usage: { prompt_tokens: 1, total_tokens: 1 } }); } });
        try {
          writeConfig();
          configureGateway(buildGatewayConfig({ ...loadConfig()!, ...voyage.config, provider_base_urls: { voyage: `http://127.0.0.1:${other.port}/v1` } }));
          expect(await row('voyage')).toMatchObject({ saved_key_can_go_first: false });
          expect((await type('voyage')).body.provider_row).toMatchObject({ key_in_use: 'environment', saved_key: 'unavailable', saved_key_first: true });
          expect(checks).toEqual([TYPED]);
          await voyage.call();
          expect(elsewhere).toEqual([`Bearer ${SERVER}`]);
        } finally { other.stop(true); }
        writeFileSync(join(home, '.gbrain', 'config.json'), '{ broken');
        expect(await row('voyage')).toMatchObject({ saved_key_can_go_first: false });
        expect(await type('voyage', SECOND)).toMatchObject({ status: 422, body: { code: 'KEY_NOT_CONFIRMED' } });
        expect(checks).toEqual([TYPED]);
      });
    });

    test('the wish is refused where it means nothing', async () => {
      await withEnv(env(), async () => {
        for (const [id, body] of [['openai:default', { use_first: 'yes' }], ['openai:default', { use_first: true, enabled: false }], ['openai:work', { use_first: true }], ['exa:default', { use_first: true }], ['slack:default', { use_first: true }]] as const) {
          expect(await post(`${id}/secret`, { secret: TYPED, save_mode: 'save_unverified', ...body })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
        }
        expect(checks).toEqual([]);
        expect(await vault().list()).toEqual([]);
      });
    });

    test('the wish switches a key on again that its owner had switched off', async () => {
      await withEnv(env({ OPENAI_API_KEY: SERVER }), async () => {
        await start(openai.config);
        await type('openai');
        await post('openai:default/use', { enabled: false });
        expect((await type('openai', SECOND)).body.provider_row).toMatchObject({ key_in_use: 'saved', saved_key: 'on' });
        await openai.call();
        expect(used()).toEqual([SECOND]);
      });
    });

    test('an expiry date gives the server\'s key back in a running process', async () => {
      await withEnv(env({ VOYAGE_API_KEY: SERVER }), async () => {
        await start(voyage.config);
        await type('voyage', TYPED, { expires_at: new Date(Date.now() + 60_000).toISOString() });
        await voyage.call();
        setSystemTime(new Date(Date.now() + 120_000));
        await voyage.call();
        expect(used()).toEqual([TYPED, SERVER]);
        expect(savedKeyStatuses().find(s => s.provider === 'voyage')).toMatchObject({ state: 'expired', first: true });
      });
    });

    test('an imported key carries no wish', async () => {
      await withEnv(env({ VOYAGE_API_KEY: SERVER, PASS: 'a long passphrase for a test' }), async () => {
        await start(voyage.config);
        await type('voyage');
        const file = join(home, 'bundle.json');
        const creds = (args: string[]) => executeCreds(args, { vault: vault(), stdinIsTTY: false, stdout: () => {}, stderr: () => {} });
        expect(await creds(['export', '--out', file, '--passphrase-env', 'PASS'])).toBe(0);
        await post('voyage:default/revoke', {});
        expect(await creds(['import', file, '--passphrase-env', 'PASS'])).toBe(0);
        expect((await vault().get('voyage:default'))?.meta.use_first_at).toBeUndefined();
        await vault().setProviderKeyUse('voyage:default', true);
        await voyage.call();
        expect(used()).toEqual([SERVER]);
      });
    });

    test('it stays with this computer\'s main brain', async () => {
      const before = getCliOptions();
      await withEnv(env({ VOYAGE_API_KEY: SERVER }), async () => {
        await start(voyage.config);
        await type('voyage');
        setCliOptions({ ...before, brain: 'team' });
        try {
          expect(await row('voyage')).toMatchObject({ key_in_use: 'environment', saved_key: 'unavailable', saved_key_can_go_first: false });
          await voyage.call();
          await start(voyage.config);
          await voyage.call();
          expect(used()).toEqual([SERVER, SERVER]);
        } finally { setCliOptions(before); }
      });
    });

    test('a worker that is already running, and clients that resolve the Anthropic key themselves, follow every change', async () => {
      await withEnv(env({ ANTHROPIC_API_KEY: SERVER }), async () => {
        await start(anthropic.config);
        const client = legacyMessagesClient(engine);
        const ask = async () => {
          refreshGatewayEnvFromFilePlane(); // what a worker does before each job
          await client.create({ model: 'claude-sonnet-5-5', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] });
          await anthropic.call();
          return [...new Set([...used(), resolveAnthropicKey()!])];
        };
        expect(await ask()).toEqual([SERVER]);
        await type('anthropic');
        expect(await ask()).toEqual([TYPED]);
        await post('anthropic:default/revoke', {});
        expect(await ask()).toEqual([SERVER]);
      });
    });

    test('a key saved while the gateway is being set up is used, and a gateway given its own keys keeps them', async () => {
      await withEnv(env({ OPENAI_API_KEY: SERVER }), async () => {
        writeConfig(openai.config);
        const config = buildGatewayConfig(loadConfig()!);
        await type('openai');
        configureGateway(config);
        await openai.call();
        expect(used()).toEqual([TYPED]);
        const given = 'fake-given-key-2222222222222222'; // never saved, so nothing takes it for a saved one
        configureGateway({ ...openai.config, env: { OPENAI_API_KEY: given, OPENAI_BASE_URL: url() } });
        await openai.call();
        await post('openai:default/revoke', {});
        await openai.call();
        expect(used()).toEqual([given, given]);
        expect(mergedProviderEnv(null, { OPENAI_API_KEY: given }).OPENAI_API_KEY).toBe(given);
      });
    });

    test('a running server still counts as set up like a new process, so quick commands keep their warm path', async () => {
      await withEnv(env({ OPENAI_API_KEY: SERVER }), async () => {
        await start(openai.config);
        const same = async () => {
          const fresh = await freshGatewayConfig(engine, buildGatewayConfig((await loadConfigWithEngine(engine, loadConfig()!))!));
          expect(JSON.stringify(requireConfig().server_keys)).toBe(JSON.stringify(fresh.server_keys));
          expect(requireConfig().env.OPENAI_API_KEY).toBe(fresh.env.OPENAI_API_KEY);
        };
        await same();
        await type('openai');
        await same();
        await post('openai:default/revoke', {});
        await same();
      });
    });

    test('neither key shows up in an error, also when the change comes during the call', async () => {
      await withEnv(env({ ANTHROPIC_API_KEY: SERVER }), async () => {
        await start(anthropic.config);
        const failure = () => anthropic.call().then(() => '', e => [e.message, e.stack, e.cause?.message, e.cause?.responseBody].join());
        refuse = SERVER;
        beforeAnswer = async () => { beforeAnswer = async () => {}; await type('anthropic'); await anthropic.call(); };
        const first = await failure();
        expect(first).not.toBe('');
        refuse = TYPED;
        const second = await failure();
        expect(second).not.toBe('');
        for (const key of [TYPED, SERVER]) expect(first + second).not.toContain(key);
      });
    });

    test('a server key changed in config.json while the typed one is used is taken up afterwards, and stays out of errors', async () => {
      const rotated = 'fake-rotated-key-3333333333333333'; // never saved: every key that was once read from the vault is scrubbed anyway
      await withEnv(env(), async () => {
        await start({ ...anthropic.config, anthropic_api_key: SERVER });
        await type('anthropic');
        await anthropic.call();
        expect(used()).toEqual([TYPED]);
        writeConfig({ ...anthropic.config, anthropic_api_key: rotated });
        await anthropic.call();
        await post('anthropic:default/revoke', {});
        refuse = rotated;
        const failure = () => anthropic.call().then(() => '', e => [e.message, e.stack, e.cause?.message, e.cause?.responseBody].join());
        const first = await failure();
        expect(calls.at(-1)).toBe(rotated);
        beforeAnswer = async () => { beforeAnswer = async () => {}; await type('anthropic'); await anthropic.call(); };
        const second = await failure();
        for (const text of [first, second]) {
          expect(text).not.toBe('');
          for (const key of [TYPED, SERVER, rotated]) expect(text).not.toContain(key);
        }
      });
    });

    test('a call that is waiting for its answer keeps its key out of the error, whatever changes meanwhile', async () => {
      const old = 'fake-older-key-4444444444444444';
      const changed = 'fake-newer-key-5555555555555555';
      await withEnv(env(), async () => {
        await start({ ...anthropic.config, anthropic_api_key: old });
        writeConfig({ ...anthropic.config, anthropic_api_key: changed });
        refuse = old;
        beforeAnswer = async () => { beforeAnswer = async () => {}; await type('anthropic'); await anthropic.call(); };
        const text = await anthropic.call().then(() => '', e => [e.message, e.stack, e.cause?.message, e.cause?.responseBody].join());
        expect(calls).toEqual([old, TYPED]);
        expect(text).not.toBe('');
        for (const key of [old, changed, TYPED]) expect(text).not.toContain(key);
      });
    });

    test('a client that resolves the Anthropic key itself keeps the key a gateway was given', async () => {
      await withEnv(env(), async () => {
        await start({ ...anthropic.config, anthropic_api_key: SERVER });
        await type('anthropic');
        expect(resolveAnthropicKey()).toBe(TYPED);
        const given = 'fake-given-key-2222222222222222';
        configureGateway({ ...anthropic.config, env: { ANTHROPIC_API_KEY: given } });
        expect(resolveAnthropicKey()).toBe(given);
        await start({ ...anthropic.config, anthropic_api_key: SERVER });
        expect(resolveAnthropicKey()).toBe(TYPED);
      });
    });

    test('what GBrain says about the key in effect fits', async () => {
      await withEnv(env({ OPENAI_API_KEY: SERVER }), async () => {
        await start({ ...openai.config, openai_api_key: SECOND });
        const file = { ...openai.config, openai_api_key: SECOND } as GBrainConfig;
        expect(providerKeyShadows(file)).toHaveLength(1);
        await type('openai');
        expect(providerKeyShadows(file)).toEqual([]);
        expect(embeddingKeySource(file, process.env, 'config.json')).toMatchObject({ status: 'ok', message: expect.stringContaining('The embedding key in effect is the saved one (openai:default).') });
        const error = embeddingAuthFailedError({ id: 'openai', name: 'OpenAI', auth_env: { required: ['OPENAI_API_KEY'] } }, 401, file);
        expect(error.message).toContain('it goes before OPENAI_API_KEY and config.json');
        expect(error.message).not.toContain('is not set');
      });
    });
  });
}
