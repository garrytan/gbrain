/**
 * The `providers` list, the on/off switch and the save, test and removal answers of /admin/api/v1/connections: the owner
 * always sees which key is in use. Made-up keys; no provider is called.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { mountAdminConnections } from '../src/commands/serve-http-connections.ts';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { executeCreds } from '../src/commands/creds.ts';
import type { ProviderRow } from '../src/commands/serve-http-connections-model.ts';
import { buildGatewayConfig } from '../src/core/ai/build-gateway-config.ts';
import { configureGateway, getChatModel, isAvailable, reconfigureGatewayWithEngine, resetGateway } from '../src/core/ai/gateway.ts';
import { FileVaultBackend, type CredentialEntry } from '../src/core/creds/vault.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY_A = 'fake-page-key-A-00000000-tail-wxyz';
const KEY_B = 'fake-page-key-B-11111111-tail-stuv';
const OTHER = 'fake-page-key-other-9999999999';
const COOKIE = 'gbrain_admin=' + 'a'.repeat(64);

let engine: PGLiteEngine;
let home: string;
let server: Server;
let base: string;
let logs: string[];
let gitHub: (url: string, init?: RequestInit) => Promise<Response>;

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  __resetMountedBrainForTests();
  home = mkdtempSync(join(tmpdir(), 'conn-providers-'));
  logs = [];
  gitHub = async url => { throw new Error(`unexpected request to ${url}`); };
  const app = express();
  app.use(cookieParser());
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mountAdminConnections(app, {
    engine, issuerUrl: new URL(base), requireAdmin: createRequireAdmin(new Map([['a'.repeat(64), Date.now() + 3_600_000]])), adminLimits: createAdminLimiters(), usageGbrainHome: home,
  } as unknown as Parameters<typeof mountAdminConnections>[1], { gbrainHome: home, log: line => { logs.push(line); }, probeSecret: async () => ({ ok: true }), probeConnection: async ({ secret }) => ({ ok: secret === KEY_A }), fetchImpl: ((url: string, init?: RequestInit) => gitHub(String(url), init)) as unknown as typeof fetch });
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  resetGateway();
  rmSync(home, { recursive: true, force: true });
});

const clean = (extra: Record<string, string | undefined> = {}) => ({
  GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, GBRAIN_MODEL_DISCOVERY: '0',
  OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GOOGLE_GENERATIVE_AI_API_KEY: undefined, GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, VOYAGE_API_KEY: undefined,
  EXA_API_KEY: undefined, GITHUB_TOKEN: undefined, GH_TOKEN: undefined, GBRAIN_CONNECTOR_SLACK_TOKEN: undefined, GBRAIN_CONNECTOR_FIREFLIES_TOKEN: undefined, ...extra,
});

const list = async (query = ''): Promise<{ csrf: string; rows: Record<string, ProviderRow>; text: string }> => {
  const res = await fetch(`${base}/admin/api/v1/connections${query}`, { headers: { cookie: COOKIE } });
  expect(res.status).toBe(200);
  const text = await res.text();
  const body = JSON.parse(text) as { csrf_token: string; providers: ProviderRow[] };
  return { csrf: body.csrf_token, rows: Object.fromEntries(body.providers.map(p => [p.provider, p])), text };
};

const post = async (path: string, body: unknown): Promise<{ status: number; body: Record<string, any>; text: string }> => {
  const { csrf } = await list();
  const res = await fetch(`${base}/admin/api/v1/connections/${path}`, { method: 'POST', headers: { cookie: COOKIE, origin: base, 'content-type': 'application/json', 'x-gbrain-csrf': csrf, 'x-csrf-token': csrf }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text };
};

const start = () => configureGateway(buildGatewayConfig({ engine: 'pglite', embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1024 }));

describe('GET /admin/api/v1/connections providers', () => {
  test('lists what each provider would be used for and its limits before any key is saved', async () => {
    await withEnv(clean(), async () => {
      start();
      await reconfigureGatewayWithEngine(engine);
      const { rows } = await list();
      expect(rows.openai).toMatchObject({ display_name: 'OpenAI', input: 'api_key', key_in_use: 'none', env_var_name: null, saved_key: 'none', saved_key_note: null, saved_key_used: true, can_test: false, sources: 'all' });
      expect(rows.openai!.used_for.map(u => u.feature)).toEqual(expect.arrayContaining(['search_index', 'chat']));
      expect(rows.openai!.background_jobs).toContainEqual({ name: 'embed-backfill', label: 'Make older pages searchable by meaning' });
      expect(rows.openai!.spending_limits).toContainEqual({ label: 'Making older pages searchable, for each source', usd: 25, per: 'day', setting: 'embed.backfill_max_usd_per_source_24h' });
      expect(rows.exa).toMatchObject({ saved_key_used: true, saved_key: 'none', can_test: false, key_in_use: 'none', background_jobs: [] });
      expect(rows.github).toMatchObject({ saved_key_used: true, saved_key: 'none', key_in_use: 'none', background_jobs: [], github_sources: [] });
      expect(rows.google).toMatchObject({ input: 'oauth2', can_test: true });
      expect(rows.imessage).toMatchObject({ can_test: false });
      expect(Object.keys((await list('?provider=voyage')).rows)).toEqual(['voyage']);
      expect(Object.keys((await list('?store=connector')).rows).sort()).toEqual(['chatgpt', 'claude', 'fireflies', 'imessage', 'slack', 'x']);
    });
  });

  test('asks the brain two questions, however many providers and sources there are', async () => {
    await withEnv(clean({ OPENAI_API_KEY: OTHER, ANTHROPIC_API_KEY: OTHER }), async () => {
      start();
      await reconfigureGatewayWithEngine(engine);
      const held = engine as unknown as { _db: typeof engine.db }, db = held._db, asked: string[] = [];
      held._db = new Proxy(db, { get: (_, name) => name === 'query' ? (sql: string, ...more: unknown[]) => { asked.push(/FROM (\w+)/.exec(sql)?.[1] ?? sql); return db.query(sql, ...more as []); } : Reflect.get(db, name) });
      try {
        const { rows } = await list();
        expect(rows.openai!.spending_limits).not.toEqual([]);
        expect(asked.sort()).toEqual(['config', 'sources']);
      } finally { held._db = db; }
    });
  });

  test('shows a limit the owner changed or lifted', async () => {
    await withEnv(clean(), async () => {
      start();
      await engine.setConfig('embed.backfill_max_usd_per_source_24h', '7');
      await engine.setConfig('embed.backfill_max_usd', 'off');
      try {
        const limits = Object.fromEntries((await list()).rows.openai!.spending_limits.map(l => [l.setting, l.usd]));
        expect(limits['embed.backfill_max_usd_per_source_24h']).toBe(7);
        expect(limits['embed.backfill_max_usd']).toBeNull();
      } finally {
        await engine.unsetConfig('embed.backfill_max_usd_per_source_24h');
        await engine.unsetConfig('embed.backfill_max_usd');
      }
    });
  });

  test('names the sources that use their own variable and so ignore the saved key', async () => {
    await withEnv(clean(), async () => {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('team-chat', 'team-chat', '{"kind":"slack","s_token_env":"TEAM_SLACK"}'::jsonb), ('calls', 'calls', '{"kind":"meetings","m_token_env":"CALLS_TOKEN"}'::jsonb)`);
      try {
        const { rows } = await list();
        expect(rows.slack!.sources_using_other_keys).toEqual([{ source_id: 'team-chat', env_var_name: 'TEAM_SLACK' }]);
        expect(rows.fireflies!.sources_using_other_keys).toEqual([{ source_id: 'calls', env_var_name: 'CALLS_TOKEN' }]);
        expect(rows.openai!.sources_using_other_keys).toEqual([]);
      } finally { await engine.executeRaw(`DELETE FROM sources WHERE id IN ('team-chat', 'calls')`); }
    });
  });

  test('says it could not check the sources instead of naming none', async () => {
    await withEnv(clean(), async () => {
      const original = engine.executeRaw;
      engine.executeRaw = (async (sql: string, ...rest: unknown[]) => {
        if (/FROM sources/i.test(sql)) throw new Error('database is away');
        return (original as (...args: unknown[]) => unknown).call(engine, sql, ...rest);
      }) as typeof engine.executeRaw;
      try { expect((await list()).rows.slack!.sources_using_other_keys).toBeNull(); } finally { engine.executeRaw = original; }
    });
  });

  test('needs the owner session', async () => {
    expect((await fetch(`${base}/admin/api/v1/connections`)).status).toBe(401);
    expect((await fetch(`${base}/admin/api/v1/connections/openai:default/use`, { method: 'POST', body: '{"enabled":true}' })).status).toBe(401);
  });
});

describe('saving, switching and removing on the page', () => {
  test('a save applies to the running server at once, and so do the switch and the removal', async () => {
    await withEnv(clean(), async () => {
      start();
      await reconfigureGatewayWithEngine(engine);
      expect([isAvailable('embedding'), getChatModel().split(':')[0]]).toEqual([false, 'anthropic']);

      const saved = await post('openai:default/secret', { secret: KEY_A, save_mode: 'save_unverified' });
      expect(saved.status).toBe(200);
      expect(saved.body.notice).toBeNull();
      expect(saved.body.provider_row).toMatchObject({ key_in_use: 'saved', saved_key: 'on' });
      expect([isAvailable('embedding'), getChatModel().split(':')[0]]).toEqual([true, 'openai']);

      const off = await post('openai:default/use', { enabled: false });
      expect(off.body.provider_row).toMatchObject({ key_in_use: 'none', saved_key: 'off' });
      expect(off.body.provider_row.saved_key_note).toContain('is switched off');
      expect(isAvailable('embedding')).toBe(false);

      const replaced = await post('openai:default/secret', { secret: KEY_B, save_mode: 'save_unverified' });
      expect(replaced.body.provider_row).toMatchObject({ saved_key: 'off' });
      expect(replaced.body.notice).toContain('is switched off');
      expect(isAvailable('embedding')).toBe(false);

      expect((await post('openai:default/secret', { secret: KEY_B, save_mode: 'save_unverified', enabled: true })).body.provider_row).toMatchObject({ saved_key: 'on' });
      expect(isAvailable('embedding')).toBe(true);

      const removed = await post('openai:default/revoke', {});
      expect(removed.body).toMatchObject({ outcome: 'revoked', notice: null, provider_row: { key_in_use: 'none', saved_key: 'removed' } });
      expect([isAvailable('embedding'), getChatModel().split(':')[0]]).toEqual([false, 'openai']);
      for (const text of [saved.text, off.text, replaced.text, removed.text, (await list()).text, ...logs]) for (const key of [KEY_A, KEY_B, KEY_A.slice(-4), KEY_B.slice(-4)]) expect(text).not.toContain(key);
    });
  });

  test('a key its owner said no to before it was ever used stays off when it is replaced', async () => {
    await withEnv(clean(), async () => {
      start();
      await reconfigureGatewayWithEngine(engine);
      const replace = (provider: string, extra: Record<string, unknown> = {}) => post(`${provider}:default/secret`, { secret: KEY_B, save_mode: 'save_unverified', ...extra });

      const first = await post('openai:default/secret', { secret: KEY_A, save_mode: 'save_unverified', enabled: false });
      expect(first.body.provider_row).toMatchObject({ key_in_use: 'none', saved_key: 'off' });
      expect(getChatModel()).toStartWith('anthropic:');
      expect((await replace('openai')).body.provider_row).toMatchObject({ key_in_use: 'none', saved_key: 'off' });
      expect(first.body.notice).toContain('is switched off');
      expect(isAvailable('embedding')).toBe(false);
      expect((await replace('openai', { enabled: true })).body.provider_row).toMatchObject({ key_in_use: 'saved', saved_key: 'on' });

      const vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
      const old: CredentialEntry = { id: 'voyage:default', provider: 'voyage', kind: 'api_key', client_ref: 'byo', secret: { token: KEY_A }, meta: { account: 'default', connected_at: '2026-01-01T00:00:00.000Z' } };
      await vault.put(old);
      expect(await executeCreds(['use', 'voyage', 'off'], { stdout: () => {}, stderr: () => {} })).toBe(0);
      await vault.put(old);
      expect((await replace('voyage')).body.provider_row).toMatchObject({ key_in_use: 'none', saved_key: 'off' });
      expect((await post('voyage:default/use', { enabled: true })).body.provider_row).toMatchObject({ key_in_use: 'saved', saved_key: 'on' });
      expect((await replace('voyage')).body.provider_row).toMatchObject({ key_in_use: 'saved', saved_key: 'on' });
    });
  });

  test('an environment variable that wins is named after a save and after a removal', async () => {
    await withEnv(clean({ OPENAI_API_KEY: OTHER, GOOGLE_API_KEY: OTHER }), async () => {
      start();
      const saved = await post('openai:default/secret', { secret: KEY_A, save_mode: 'save_unverified' });
      expect(saved.body.notice).toBe('Saved, but OPENAI_API_KEY is in use.');
      expect(saved.body.provider_row).toMatchObject({ key_in_use: 'environment', env_var_name: 'OPENAI_API_KEY', saved_key: 'on', saved_key_note: 'Saved, but OPENAI_API_KEY is in use.' });
      const removed = await post('openai:default/revoke', {});
      expect(removed.body.notice).toBe('GBrain still calls OpenAI with OPENAI_API_KEY.');
      expect(removed.body.provider_row).toMatchObject({ key_in_use: 'environment', saved_key: 'removed' });
      expect((await post('gemini:default/secret', { secret: KEY_A, save_mode: 'save_unverified' })).body.provider_row).toMatchObject({ key_in_use: 'saved', env_var_name: null });
      expect(JSON.stringify([saved, removed])).not.toContain(OTHER);
    });
  });

  test('config.json that wins is named too', async () => {
    await withEnv(clean(), async () => {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'db'), voyage_api_key: OTHER }));
      start();
      const saved = await post('voyage:default/secret', { secret: KEY_A, save_mode: 'save_unverified' });
      expect(saved.body).toMatchObject({ notice: 'Saved, but voyage_api_key in config.json is in use.', provider_row: { key_in_use: 'config_file', env_var_name: null } });
    });
  });

  test('a test always tries the saved key and says so', async () => {
    await withEnv(clean({ GBRAIN_CONNECTOR_SLACK_TOKEN: OTHER }), async () => {
      expect((await post('slack:default/secret', { secret: KEY_A, save_mode: 'save_unverified' })).body.notice).toBe('Saved, but GBRAIN_CONNECTOR_SLACK_TOKEN is in use.');
      expect((await post('slack:default/test', {})).body).toMatchObject({ ok: true, key_tested: 'saved' });
    });
  });

  test('a page opened before a switch cannot undo it, and gets the new generation from the switch', async () => {
    await withEnv(clean(), async () => {
      start();
      const before = (await post('openai:default/secret', { secret: KEY_A, save_mode: 'save_unverified' })).body.connection.grant_generation;
      const off = await post('openai:default/use', { enabled: false });
      const stale = await post('openai:default/secret', { secret: KEY_B, save_mode: 'save_unverified', enabled: true, expected_generation: before });
      expect([stale.status, stale.body.code]).toEqual([409, 'GENERATION_CONFLICT']);
      expect((await post('openai:default/use', { enabled: true, expected_generation: before })).status).toBe(409);
      expect((await list()).rows.openai).toMatchObject({ saved_key: 'off' });
      expect((await post('openai:default/use', { enabled: true, expected_generation: off.body.grant_generation })).body.provider_row).toMatchObject({ saved_key: 'on' });
    });
  });

  test('an expiry date that makes no sense refuses the save instead of being ignored', async () => {
    await withEnv(clean(), async () => {
      const saved = await post('openai:default/secret', { secret: KEY_A, save_mode: 'save_unverified', expires_at: 'next summer' });
      expect([saved.status, saved.body.detail]).toEqual([400, 'expires_at must be an ISO 8601 date.']);
      expect((await list()).rows.openai).toMatchObject({ saved_key: 'none' });
    });
  });

  test('the switch refuses other providers and a missing key', async () => {
    await withEnv(clean(), async () => {
      expect((await post('slack:default/use', { enabled: true })).status).toBe(400);
      expect((await post('exa:default/use', { enabled: true })).status).toBe(404);
      expect((await post('openai:default/use', { enabled: 'yes' })).status).toBe(400);
      expect((await post('openai:default/use', { enabled: true })).status).toBe(404);
    });
  });
});

describe('saved Exa and GitHub keys', () => {
  test('Exa: a key saved before is off until its owner switches it on, and the row says what may spend', async () => {
    await withEnv(clean(), async () => {
      await new FileVaultBackend().put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: KEY_A }, meta: { account: 'default', connected_at: '2026-01-01T00:00:00.000Z' } } as CredentialEntry);
      expect((await list()).rows.exa).toMatchObject({ saved_key: 'off', key_in_use: 'none' });
      expect((await post('exa:default/use', { enabled: true })).body.provider_row).toMatchObject({ saved_key: 'on', key_in_use: 'saved', used_for: [], spending_limits: [] });
      await engine.setConfig('dedupe.exa', 'on');
      const on = await post('exa:default/use', { enabled: true });
      await engine.setConfig('dedupe.exa', 'off');
      expect(on.body.provider_row.used_for).toHaveLength(1);
      expect(on.body.provider_row.spending_limits.map((l: { setting: string }) => l.setting)).toEqual(['dedupe.exa_run_cap', 'dedupe.exa_total_cap_usd']);
      expect(on.text).not.toContain(KEY_A);
    });
  });

  test('GitHub: switching the key on lets no source read; a source needs the list and a yes for exactly that list', async () => {
    const repos: Record<string, boolean> = { 'acme-example/open': false, 'acme-example/secret': true };
    const sent: string[] = [];
    gitHub = async (url, init) => {
      sent.push(new Headers(init?.headers).get('authorization') ?? '');
      return new Response(JSON.stringify(new URL(url).pathname === '/user/repos' ? Object.entries(repos).map(([full_name, p]) => ({ id: Number(Bun.hash.crc32(full_name)), full_name, private: p, archived: false, default_branch: 'main' })) : []), { headers: { 'content-type': 'application/json' } });
    };
    await withEnv(clean({ TEAM_TOKEN: undefined }), async () => {
      const add = (id: string, tokenEnv: string) => addSource(engine, { id, name: id, github: { tokenEnv, handle: '', scope: 'auto', repos: [], dir: join(home, id), involvement: true } } as Parameters<typeof addSource>[1]);
      await add('gh', 'GH_TOKEN');
      await add('gh-team', 'TEAM_TOKEN');
      try {
        await post('github:default/secret', { secret: KEY_A, save_mode: 'save_unverified' });
        expect((await list()).rows.github).toMatchObject({
          saved_key: 'on', background_jobs: [], saved_key_note: "1 GitHub source doesn't read with this key until you allow it.",
          github_sources: [{ source_id: 'gh', key: 'needs_yes', private_repositories: [] }, { source_id: 'gh-team', key: 'own_variable', private_repositories: [] }],
          sources_using_other_keys: [{ source_id: 'gh-team', env_var_name: 'TEAM_TOKEN' }],
        });
        expect(sent).toEqual([]);

        const asked = await post('github:default/use', { enabled: true, source_id: 'gh' });
        expect(asked.body).toMatchObject({ needs_confirmation: true, repositories: [{ name: 'acme-example/open', visibility: 'public' }, { name: 'acme-example/secret', visibility: 'private' }] });
        expect(asked.body.provider_row.github_sources[0].key).toBe('needs_yes');
        repos['acme-example/new-secret'] = true;
        const again = await post('github:default/use', { enabled: true, source_id: 'gh', confirm: asked.body.confirm });
        expect(again.body.needs_confirmation).toBe(true);
        expect(again.body.confirm).not.toBe(asked.body.confirm);
        expect(again.body.provider_row.github_sources[0].key).toBe('needs_yes');

        const yes = await post('github:default/use', { enabled: true, source_id: 'gh', confirm: again.body.confirm });
        expect(yes.body.needs_confirmation).toBeUndefined();
        expect(yes.body.provider_row).toMatchObject({ saved_key_note: null, github_sources: [{ source_id: 'gh', key: 'saved', private_repositories: ['acme-example/new-secret', 'acme-example/secret'] }, { key: 'own_variable' }] });
        expect(yes.body.provider_row.background_jobs).toHaveLength(1);
        expect(new Set(sent)).toEqual(new Set([`Bearer ${KEY_A}`]));

        sent.length = 0;
        const own = await post('github:default/use', { enabled: true, source_id: 'gh-team' });
        expect([own.status, own.body.detail]).toEqual([400, 'GitHub source "gh-team" names its own token variable, TEAM_TOKEN, and keeps it.']);
        expect((await post('exa:default/use', { enabled: true, source_id: 'gh' })).status).toBe(400);
        const off = await post('github:default/use', { enabled: false, source_id: 'gh' });
        expect(off.body.provider_row.github_sources[0]).toEqual({ source_id: 'gh', key: 'needs_yes', private_repositories: [] });
        expect(sent).toEqual([]);

        gitHub = async () => new Response(`bad key ${KEY_A}`, { status: 401 });
        const refused = await post('github:default/use', { enabled: true, source_id: 'gh' });
        expect(refused.status).toBeGreaterThanOrEqual(400);
        gitHub = async () => { throw new Error(`socket closed while sending ${KEY_A}`); };
        const cut = await post('github:default/use', { enabled: true, source_id: 'gh' });
        expect(cut.status).toBeGreaterThanOrEqual(400);
        expect([refused.text, cut.text, ...logs].join('\n')).not.toContain(KEY_A);
      } finally { await engine.executeRaw("DELETE FROM sources WHERE id IN ('gh', 'gh-team')"); }
    });
  });
});
