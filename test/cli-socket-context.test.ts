/**
 * Warm CLI socket context parity: the serve builds the CLI's OperationContext
 * (src/core/cli-socket/execute.ts cliRequestContext) from the caller's
 * GBRAIN_SOURCE and cwd, mirroring makeContext in src/cli/main.ts.
 *
 * 1. Protects: a warm search/query/get resolves the same source, tier-derived
 *    scope (implicit flag, federated set) and trust (remote: false) as the cold
 *    CLI, and the serve's own GBRAIN_SOURCE never leaks into a CLI request.
 * 2. Fails when: makeContext gains or changes a field the mirror lacks, or the
 *    mirror reads process.env instead of the caller's routing.
 * 3. The E2E compares printed bytes for one routing; this pins every tier,
 *    plus the serve-side timeout answer.
 * 4. No production seam.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { makeContext } from '../src/cli/main.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { cliRequestContext, executeCliSocketRequest, settingsRefusal, mergedRequestConfig } from '../src/core/cli-socket/execute.ts';
import { cliSocketIdentity } from '../src/core/cli-socket/identity.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { MODEL_SETTINGS_REFUSAL, refusalFor, SEARCH_SETTINGS_REFUSAL, SETTINGS_UNREADABLE, serializeOperationError, warmRoundTripTimeout, type CliSocketRequest } from '../src/core/cli-socket/protocol.ts';
import { _uninstallOutputCaptureForTests, installOutputCapture } from '../src/core/cli-socket/output-capture.ts';

import { mergeDbPlaneConfig } from '../src/cli/db-plane-config.ts';
import { reconfigureGatewayWithEngine, requireConfig, resetGateway, settleSavedKeyModels } from '../src/core/ai/gateway.ts';
import { loadConfig } from '../src/core/config.ts';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { FILE_CONFIG_BY_ENGINE } from '../src/core/published-config.ts';
import { _resetHnswIterativeScanForTests, resolveHnswIterativeScan } from '../src/core/search/hnsw-iterative-scan.ts';
import { _resetVectorLegacyGuardForTests, resolveVectorLegacyGuard } from '../src/core/search/vector-legacy-guard.ts';
import { resolveVectorHalfvecIndex } from '../src/core/search/vector-halfvec-index.ts';
import { loadEngineIntentPatterns } from '../src/core/search/query-intent.ts';
import { requestConfigRows, withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let engine: PGLiteEngine;
const op = { params: {} };
const noop = { emitResponseMeta: () => {}, emitNotice: () => {} };

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
}, 60_000);

afterAll(async () => { await engine.disconnect(); });
afterEach(() => _uninstallOutputCaptureForTests());

beforeEach(async () => {
  __resetMountedBrainForTests();
  await resetPgliteState(engine);
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config) VALUES
       ('source-a', 'source-a', $1, '{"federated": true}'::jsonb),
       ('source-b', 'source-b', NULL, '{"federated": true}'::jsonb)`, [process.cwd()]);
});

function comparable(ctx: Record<string, unknown>): Record<string, unknown> {
  const { engine: _e, logger: _l, emitResponseMeta: _m, emitNotice: _n, cliOpts: _c, brainId: _b, writeWaitMs: _w, ...rest } = ctx;
  return { keys: Object.keys(ctx).sort(), ...rest };
}

async function both(callerEnv: string | undefined, params: Record<string, unknown> = {}) {
  const cold = await withEnv({ GBRAIN_SOURCE: callerEnv }, () => makeContext(engine, params, op));
  // The serve runs with its own (different) GBRAIN_SOURCE; the caller's must win.
  const warm = await withEnv({ GBRAIN_SOURCE: 'source-b' }, async () => cliRequestContext(engine, params, op,
    { routing: { cwd: process.cwd(), source_env: callerEnv ?? null }, cli: { quiet: false, timeout_ms: null } },
    await mergedRequestConfig(engine), noop));
  return { cold: comparable(cold as unknown as Record<string, unknown>), warm: comparable(warm as unknown as Record<string, unknown>) };
}

describe('cliRequestContext mirrors makeContext', () => {
  test('registered-path tier (implicit, federated set)', async () => {
    const { cold, warm } = await both(undefined);
    expect(cold.sourceId).toBe('source-a');
    expect(cold.localSourceImplicit).toBe(true);
    expect(cold.localFederatedSourceIds).toEqual(expect.arrayContaining(['source-a', 'source-b']));
    expect(warm).toEqual(cold);
  });

  test('caller GBRAIN_SOURCE tier, not the serve\'s', async () => {
    const { cold, warm } = await both('default');
    expect(cold.sourceId).toBe('default');
    expect(cold.localSourceImplicit).toBeUndefined();
    expect(warm).toEqual(cold);
  });

  test('a serve-side timeout answers a retryable timeout error (no cold rerun) while the work keeps the request active until it settles', async () => {
    // Config reads and SQL wait on a gate, so the request is still working when its deadline passes. A bare short
    // deadline is not enough: PGLite can finish the whole search before the timer gets a turn (stress gate, seed
    // 193478). The capture is installed as the serve installs it (process-global, so an earlier test in the same
    // process may already have done it), and with SQL gated the source resolution cannot finish first: the
    // timeout frame carries no resolved source whatever ran before this test.
    installOutputCapture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // Source resolution reads `sources` through typed members: the proxy hands them out bound to the real engine, so a gate on executeRaw alone no longer holds them. They wait on the gate too.
    const gatedSourceReads = ['listLocalPathSources', 'listSourceRoutingRows', 'listAllSources', 'listSourceRecords', 'listActiveSourceConfigs', 'readSourceRow', 'countDefaultSourceSplit', 'countSourcePages', 'getSource'];
    const gated = new Proxy(engine, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'getConfig' || key === 'getAllConfig' || key === 'executeRaw' || (typeof key === 'string' && gatedSourceReads.includes(key))) return async (...args: unknown[]) => { await gate; return (value as (...a: unknown[]) => unknown).apply(target, args); };
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const { frame, settled } = await executeCliSocketRequest(gated, { v: 1, identity: cliSocketIdentity({ config: { engine: 'postgres' }, brainId: 'host', configDir: '/nonexistent', configFile: '/nonexistent/config.json', version: 'x', env: {} }), command: 'search', kind: 'op', op: 'search', params: { query: 'alpha' },
      routing: { cwd: process.cwd(), source_env: null }, cli: { quiet: false, timeout_ms: 5 } });
    let done = false;
    void settled.then(() => { done = true; });
    expect(frame).toEqual({ v: 1, kind: 'error', error: serializeOperationError(warmRoundTripTimeout('search', 5, 'serve')), output: [], source: null });
    await Bun.sleep(20);
    expect(done).toBe(false);
    release();
    await settled;
    expect(done).toBe(true);
  });

  test('explicit --source', async () => {
    const { cold, warm } = await both(undefined, { source: 'source-b' });
    expect(cold.sourceId).toBe('source-b');
    expect(warm).toEqual(cold);
  });
});

describe('a serve whose models were changed in the brain (gbrain config set, a database row)', () => {
  test('refuses instead of sending query text to the model it started with, until its settings match again', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cli-sock-settings-'));
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'brain'), chat_model: 'litellm:model-file' }));
    installOutputCapture();
    try {
      await withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_MODEL: undefined, GBRAIN_CHAT_MODEL: undefined, GBRAIN_EXPANSION_MODEL: undefined, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined,
        LITELLM_BASE_URL: 'http://127.0.0.1:9/v1' }, async () => {
        await engine.setConfig('models.expansion', 'litellm:model-old');
        await mergeDbPlaneConfig(engine, loadConfig()!, new WeakMap());
        const ask = async (extra: Partial<CliSocketRequest> = {}, on: PGLiteEngine = engine) => {
          const { frame, settled } = await executeCliSocketRequest(on, { v: 1, identity: cliSocketIdentity({ config: { engine: 'postgres' }, brainId: 'host', configDir: home, configFile: join(home, 'config.json'), version: 'x', env: { LITELLM_BASE_URL: process.env.LITELLM_BASE_URL } }),
            command: 'search', kind: 'op', op: 'search', params: { query: 'alpha' }, routing: { cwd: home, source_env: null }, cli: { quiet: true, timeout_ms: null }, ...extra } as CliSocketRequest, undefined, settingsRefusal);
          await settled;
          return frame.kind === 'fallback' ? frame.reason : frame.kind;
        };
        const recall = { command: 'recall', kind: 'recall', args: ['--query', 'alpha', '--json'] } as Partial<CliSocketRequest>;
        expect(await ask()).toBe('result');
        expect(await ask(recall)).toBe('result');
        await engine.setConfig('search.mode', 'balanced');
        expect(await ask()).toBe('result');
        for (const [key, value] of [['models.expansion', 'litellm:model-new'], ['models.chat', 'litellm:model-new'], ['models.default', 'litellm:model-new'], ['provider_base_urls.litellm', 'http://127.0.0.1:10/v1'], ['voyage_api_key', 'synthetic']] as const) {
          const before = await engine.getConfig(key);
          await engine.setConfig(key, value);
          expect(await ask(), key).toBe(MODEL_SETTINGS_REFUSAL);
          if (key === 'models.expansion') {
            expect(await ask(recall)).toBe(MODEL_SETTINGS_REFUSAL);
            // Background work re-reads the models: the serve is on the new one, so going back to the old setting must refuse too.
            await reconfigureGatewayWithEngine(engine);
            expect(await ask()).toBe('result');
            await engine.setConfig(key, before!);
            expect(await ask()).toBe(MODEL_SETTINGS_REFUSAL);
            await reconfigureGatewayWithEngine(engine);
          }
          if (before == null) await engine.unsetConfig(key); else await engine.setConfig(key, before);
          expect(await ask(), `${key} restored`).toBe('result');
        }
        // The same name in a form the cold CLI rejects at connect: the cold path must say so.
        await engine.setConfig('models.expansion', 'unknown:example');
        await reconfigureGatewayWithEngine(engine);
        expect(await ask()).toBe('result');
        await engine.setConfig('models.expansion', 'unknown/example');
        expect(await ask()).toBe(MODEL_SETTINGS_REFUSAL);
        await engine.setConfig('models.expansion', 'litellm:model-old');
        await reconfigureGatewayWithEngine(engine);
        expect(await ask()).toBe('result');

        // A model that runs through the `claude` command: the login it uses must be the caller's.
        const as = (env: Record<string, string>) => ask({ identity: cliSocketIdentity({ config: { engine: 'postgres' }, brainId: 'host', configDir: home, configFile: join(home, 'config.json'), version: 'x', env: { LITELLM_BASE_URL: process.env.LITELLM_BASE_URL, ...env } }) });
        await withEnv({ CLAUDE_CONFIG_DIR: '/profiles/a', CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
          await engine.setConfig('search.intent_patterns', JSON.stringify({ temporal: ['claude-cli release'] }));
          expect(await as({ HOME: home, CLAUDE_CONFIG_DIR: '/profiles/b' })).toBe('result');
          await engine.unsetConfig('search.intent_patterns');
          for (const [key, value] of [['models.expansion', 'claude-cli:haiku'], ['models.example_task', 'Claude-CLI/haiku']] as const) {
            await engine.setConfig(key, value);
            await reconfigureGatewayWithEngine(engine);
            expect(await as({ HOME: home, CLAUDE_CONFIG_DIR: '/profiles/a' }), key).toBe('result');
            expect(await as({ HOME: home, CLAUDE_CONFIG_DIR: '/profiles/b' }), key).toBe(refusalFor('env CLAUDE_CONFIG_DIR'));
            expect(await as({ HOME: home }), key).toBe(refusalFor('env CLAUDE_CONFIG_DIR'));
            expect(await as({ HOME: '/home/alice-example', CLAUDE_CONFIG_DIR: '/profiles/a' }), key).toBe(refusalFor('env HOME'));
            expect(await as({ HOME: home, CLAUDE_CONFIG_DIR: '/profiles/a', CLAUDE_CODE_OAUTH_TOKEN: 'synthetic' }), key).toBe(refusalFor('env CLAUDE_CODE_OAUTH_TOKEN'));
            if (key === 'models.expansion') await engine.setConfig(key, 'litellm:model-old'); else await engine.unsetConfig(key);
            await reconfigureGatewayWithEngine(engine);
          }
        });

        // Search settings a process keeps from its first search on. Two first requests whose settings differ cannot both pass.
        _resetHnswIterativeScanForTests();
        const merged = await mergedRequestConfig(engine);
        const first = await withRequestConfigSnapshot(engine, async () => {
          await requestConfigRows(engine);
          const identity = cliSocketIdentity({ config: { engine: 'postgres' }, brainId: 'host', configDir: home, configFile: join(home, 'config.json'), version: 'x', env: { LITELLM_BASE_URL: process.env.LITELLM_BASE_URL } });
          const other = await settingsRefusal(engine, { ...merged, search: { ...merged.search, hnsw_iterative_scan: 'off' } }, identity);
          return [other, await settingsRefusal(engine, merged, identity)];
        });
        expect(first).toEqual([null, SEARCH_SETTINGS_REFUSAL]);
        // A call refused for another reason keeps no search setting.
        _resetHnswIterativeScanForTests();
        await engine.setConfig('models.expansion', 'litellm:model-new');
        await engine.setConfig('search.hnsw_iterative_scan', 'off');
        expect(await ask()).toBe(MODEL_SETTINGS_REFUSAL);
        await engine.setConfig('models.expansion', 'litellm:model-old');
        await engine.unsetConfig('search.hnsw_iterative_scan');
        expect(await ask()).toBe('result');
        _resetHnswIterativeScanForTests();
        resolveHnswIterativeScan(engine, merged); resolveVectorLegacyGuard(engine, merged); resolveVectorHalfvecIndex(engine, merged);
        for (const [key, value] of [['search.hnsw_iterative_scan', 'off'], ['search.vector_legacy_guard', 'true'], ['search.vector_halfvec_index', 'false']] as const) {
          await engine.setConfig(key, value);
          expect(await ask(), key).toBe(SEARCH_SETTINGS_REFUSAL);
          expect(await ask(recall), key).toBe(SEARCH_SETTINGS_REFUSAL);
          await engine.unsetConfig(key);
          expect(await ask(), `${key} restored`).toBe('result');
        }

        // Settings that cannot be read are no proof that the serve still has them.
        await engine.setConfig('provider_base_urls.litellm', 'http://127.0.0.1:10/v1');
        const unreadable = new Proxy(engine, { get(target, key) {
          if (key === 'getAllConfig' || key === 'listConfigKeys') return async () => { throw new Error('unreadable'); };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        expect(await ask({}, unreadable)).toBe(SETTINGS_UNREADABLE);
        expect(await ask(recall, unreadable)).toBe(SETTINGS_UNREADABLE);
      });
    } finally {
      resetGateway();
      _resetHnswIterativeScanForTests();
      _resetVectorLegacyGuardForTests();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a provider key saved while the serve runs is used at once, and refuses only while it leaves the serve on a default model a cold CLI would not pick', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cli-sock-saved-key-'));
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'brain') }));
    installOutputCapture();
    const dead = 'http://127.0.0.1:9';
    try {
      await withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_BRAIN_ID: undefined, GBRAIN_MODEL: undefined, GBRAIN_CHAT_MODEL: undefined, GBRAIN_EXPANSION_MODEL: undefined, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_MODEL_DISCOVERY: '0',
        OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GOOGLE_GENERATIVE_AI_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined, DEEPSEEK_API_KEY: undefined,
        OPENAI_ORG_ID: 'org-a', OPENAI_BASE_URL: dead, ANTHROPIC_BASE_URL: dead, GOOGLE_GENERATIVE_AI_BASE_URL: dead }, async () => {
        await mergeDbPlaneConfig(engine, loadConfig()!, new WeakMap());
        const caller = { OPENAI_BASE_URL: dead, ANTHROPIC_BASE_URL: dead, GOOGLE_GENERATIVE_AI_BASE_URL: dead };
        const ask = async (env: Record<string, string> = caller) => {
          const { frame, settled } = await executeCliSocketRequest(engine, { v: 1, identity: cliSocketIdentity({ config: { engine: 'postgres' }, brainId: 'host', configDir: home, configFile: join(home, 'config.json'), version: 'x', env }),
            command: 'search', kind: 'op', op: 'search', params: { query: 'alpha', match: 'keyword' }, routing: { cwd: home, source_env: null }, cli: { quiet: true, timeout_ms: null } } as CliSocketRequest, undefined, settingsRefusal);
          await settled;
          return frame.kind === 'fallback' ? frame.reason : frame.kind;
        };
        const save = (provider: string) => new FileVaultBackend().upsertGrant({ entry: { id: `${provider}:default`, provider, kind: 'api_key', client_ref: 'byo', secret: { token: `synthetic-${provider}` },
          meta: { account: 'default', connected_at: '2026-12-01T00:00:00.000Z', use_allowed_at: '2026-12-01T00:00:00.000Z' } } });
        expect(await ask()).toBe('result');
        await save('voyage');
        expect(await ask()).toBe('result');
        expect(requireConfig().env.VOYAGE_API_KEY).toBe('synthetic-voyage');
        await save('openai');
        expect(await ask()).toBe(MODEL_SETTINGS_REFUSAL);
        await settleSavedKeyModels(engine);
        expect(requireConfig().expansion_model).toStartWith('openai:');
        // The key makes the serve's OpenAI organization matter, which was idle when the socket opened.
        expect(await ask()).toBe(refusalFor('env OPENAI_ORG_ID'));
        expect(await ask({ ...caller, OPENAI_ORG_ID: 'org-b' })).toBe(refusalFor('env OPENAI_ORG_ID'));
        expect(await ask({ ...caller, OPENAI_ORG_ID: 'org-a' })).toBe('result');
      });
    } finally {
      resetGateway();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a request the serve accepted keeps its models: another provider installed meanwhile by an MCP call gets the next request, not this one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cli-sock-pinned-'));
    const asked: string[] = [];
    const provider = (name: string) => Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const body = await req.text();
      if (body.includes('alpha')) asked.push(`${name}${new URL(req.url).pathname}`);
      return Response.json({ error: { message: 'example' } }, { status: 400 });
    } });
    const [checked, later] = [provider('checked'), provider('later')];
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'brain'), chat_model: 'litellm:model-example', embedding_model: 'litellm:embed-example', embedding_dimensions: 1536 }));
    installOutputCapture();
    // As in the serve, where an MCP call runs outside the CLI request's async context.
    const outside = AsyncLocalStorage.snapshot();
    try {
      await withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_MODEL: undefined, GBRAIN_CHAT_MODEL: undefined, GBRAIN_EXPANSION_MODEL: undefined, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_MODEL_DISCOVERY: '0',
        OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GOOGLE_GENERATIVE_AI_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined, OPENAI_ORG_ID: undefined, OPENAI_PROJECT: undefined,
        LITELLM_BASE_URL: `${checked.url.href}v1`, OPENAI_BASE_URL: `${later.url.href}v1` }, async () => {
        const env = { LITELLM_BASE_URL: process.env.LITELLM_BASE_URL, OPENAI_BASE_URL: process.env.OPENAI_BASE_URL };
        for (const form of [{ command: 'query', kind: 'op', op: 'query', params: { query: 'alpha example question', expand: true } }, { command: 'recall', kind: 'recall', args: ['--query', 'alpha example question', '--json'] }] as Partial<CliSocketRequest>[]) {
          await engine.setConfig('search.mode', 'tokenmax');
          await engine.setConfig('models.expansion', 'litellm:model-example');
          await mergeDbPlaneConfig(engine, loadConfig()!, new WeakMap());
          const seen: string[] = [];
          const watched = new Proxy(engine, { get(target, key) {
            if (key === 'searchKeyword') seen.push(requireConfig().expansion_model!);
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          } });
          const { frame, settled } = await executeCliSocketRequest(watched, { v: 1, identity: cliSocketIdentity({ config: { engine: 'postgres' }, brainId: 'host', configDir: home, configFile: join(home, 'config.json'), version: 'x', env }),
            routing: { cwd: home, source_env: null }, cli: { quiet: true, timeout_ms: null }, ...form } as CliSocketRequest, undefined, async (...args) => {
            const refusal = await settingsRefusal(...args);
            await outside(async () => {
              await engine.setConfig('models.expansion', 'openai:model-example');
              await new FileVaultBackend().upsertGrant({ entry: { id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token: `synthetic-${form.command}` },
                meta: { account: 'default', connected_at: '2026-12-01T00:00:00.000Z', use_allowed_at: '2026-12-01T00:00:00.000Z' } } });
              await settleSavedKeyModels(engine);
              expect(requireConfig().expansion_model).toBe('openai:model-example');
            });
            return refusal;
          });
          await settled;
          expect(frame.kind, form.command).toBe('result');
          expect(seen, form.command).not.toEqual([]);
          expect(new Set(seen), form.command).toEqual(new Set(['litellm:model-example']));
          expect(asked.filter(a => a.startsWith('later')), form.command).toEqual([]);
          if (form.command === 'query') expect(asked).toContain('checked/v1/chat/completions');
          expect(requireConfig().expansion_model).toBe('openai:model-example');
        }
      });
    } finally {
      resetGateway();
      await Promise.all([checked.stop(true), later.stop(true)]);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a recall whose config.json is pointed at another brain mid-request is answered by this brain, never forwarded', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cli-sock-recall-'));
    const forwarded: string[] = [];
    const remote = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) { forwarded.push(await req.text()); return new Response('{}', { status: 500 }); } });
    installOutputCapture();
    try {
      await withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        mkdirSync(join(home, '.gbrain'));
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', remote_mcp: { issuer_url: remote.url.href, mcp_url: `${remote.url.href}mcp`, oauth_client_id: 'client-example', oauth_client_secret: 'synthetic' } }));
        FILE_CONFIG_BY_ENGINE.set(engine, { engine: 'postgres' });
        const { frame, settled } = await executeCliSocketRequest(engine, { v: 1, identity: cliSocketIdentity({ config: { engine: 'postgres' }, brainId: 'host', configDir: home, configFile: join(home, 'config.json'), version: 'x', env: {} }),
          command: 'recall', kind: 'recall', args: ['--query', 'alpha', '--json'], routing: { cwd: home, source_env: null }, cli: { quiet: true, timeout_ms: null } });
        await settled;
        expect(frame.kind).toBe('result');
        expect(forwarded).toEqual([]);
      });
    } finally {
      FILE_CONFIG_BY_ENGINE.delete(engine);
      await remote.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('intent patterns changed in the brain apply to the next request, not after the 30-second cache', async () => {
    const fingerprint = () => withRequestConfigSnapshot(engine, async () => (await loadEngineIntentPatterns(engine)).fingerprint);
    const before = await fingerprint();
    await engine.setConfig('search.intent_patterns', JSON.stringify({ temporal: ['quarterly example'] }));
    expect(await fingerprint()).not.toBe(before);
  });
});
