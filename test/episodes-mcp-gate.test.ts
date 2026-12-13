/**
 * Engineering episodes MCP publication gate (mcp.publish_episodes) across
 * publish-gates registry, stdio/OAuth/legacy-bearer transports, request_tools,
 * initialize instructions, capabilities, and grant profiles.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { operations, type AuthInfo } from '../src/core/operations.ts';
import { KNOWN_CONFIG_KEYS, type GBrainConfig } from '../src/core/config.ts';
import { PUBLISH_GATE_KEYS, disabledOpsForPublishGates, readPublishGate } from '../src/mcp/publish-gates.ts';
import { stdioVisibleTools } from '../src/mcp/server.ts';
import { filterCallableOperations, resolveAuthCapabilities } from '../src/core/harness/capabilities.ts';
import { httpInstructionTools } from '../src/mcp/initialize-context.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { RateLimiter } from '../src/mcp/rate-limit.ts';
import { resolveGrantProfile } from '../src/core/grants/profiles.ts';
import { GRANT_PROFILES, type ClientGrant } from '../src/core/grants/model.ts';
import { ALL_SOURCES, NO_SOURCES } from '../src/core/source-id.ts';
import { setEpisodeQueryServiceForTests } from '../src/core/ops/episodes.ts';
import type { BrainEngine } from '../src/core/engine.ts';

function mockEngine(values: Record<string, string | null> | 'throws'): BrainEngine {
  return {
    getConfig: async (key: string) => {
      if (values === 'throws') throw new Error('config table unavailable');
      return values[key] ?? null;
    },
    executeRaw: async () => [],
  } as unknown as BrainEngine;
}

function eligibleAuth(over: Partial<AuthInfo> = {}): AuthInfo {
  return {
    token: 'tok-synthetic',
    clientId: 'client-ep-1',
    clientName: 'Synthetic Episode Reader',
    principal: { kind: 'oauth_client', id: 'client-ep-1' },
    scopes: ['read'],
    sourceId: 'build',
    allowedSources: ['build'],
    hasSourceGrant: true,
    allowedOperations: ['episode_query', 'whoami', 'request_tools'],
    privatePages: { mode: 'granted_sources', sources: ['build'] },
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    ...over,
  };
}

describe('mcp.publish_episodes gate registry and defaults', () => {
  test('config key is registered in KNOWN_CONFIG_KEYS and PUBLISH_GATE_KEYS', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('mcp.publish_episodes');
    expect((PUBLISH_GATE_KEYS as ReadonlySet<string>).has('mcp.publish_episodes')).toBe(true);
  });

  test('default OFF on HTTP and stdio, DB > file > false, fail-closed on DB read error', async () => {
    expect(await readPublishGate(mockEngine({}), null, 'mcp.publish_episodes', 'http')).toBe(false);
    expect(await readPublishGate(mockEngine({}), null, 'mcp.publish_episodes', 'stdio')).toBe(false);

    const fileOn = { engine: 'pglite', mcp: { publish_episodes: true } } as unknown as GBrainConfig;
    expect(await readPublishGate(mockEngine({}), fileOn, 'mcp.publish_episodes', 'http')).toBe(true);
    expect(await readPublishGate(mockEngine({ 'mcp.publish_episodes': 'false' }), fileOn, 'mcp.publish_episodes', 'http')).toBe(false);
    expect(await readPublishGate(mockEngine({ 'mcp.publish_episodes': 'true' }), null, 'mcp.publish_episodes', 'http')).toBe(true);

    // DB read failure must fail closed even when file plane says true.
    expect(await readPublishGate(mockEngine('throws'), fileOn, 'mcp.publish_episodes', 'http')).toBe(false);
    expect(await readPublishGate(mockEngine('throws'), fileOn, 'mcp.publish_episodes', 'stdio')).toBe(false);

    // Existing gate defaults remain preserved (advisor stdio-default-on, skills file fallback on DB error).
    expect(await readPublishGate(mockEngine({}), null, 'mcp.publish_advisor', 'stdio')).toBe(true);
    expect(await readPublishGate(mockEngine({}), null, 'mcp.publish_advisor', 'http')).toBe(false);
    const skillsFileOn = { engine: 'pglite', mcp: { publish_skills: true } } as unknown as GBrainConfig;
    expect(await readPublishGate(mockEngine('throws'), skillsFileOn, 'mcp.publish_skills', 'http')).toBe(true);
  });

  test('per-key independence: other publish gates do not open mcp.publish_episodes', async () => {
    const disabled = await disabledOpsForPublishGates(
      mockEngine({
        'mcp.publish_skills': 'true',
        'mcp.publish_advisor': 'true',
        'mcp.publish_memory_settings': 'true',
      }),
      null,
    );
    expect(disabled.has('episode_query')).toBe(true);
    expect(disabled.has('list_skills')).toBe(false);
    expect(disabled.has('advisor')).toBe(false);
    expect(disabled.has('set_memory_writeback')).toBe(false);
  });

  test('grant profiles never auto-grant episode_query unless already explicitly named', () => {
    for (const profile of GRANT_PROFILES) {
      const patch = resolveGrantProfile({
        profile,
        sourceId: 'build',
        ...(profile === 'coding-agent' ? { boundSlugPrefixes: ['notes/'] } : {}),
        ...(profile === 'delegating-agent' || profile === 'full' ? { boundTools: ['get_page'] } : {}),
      });
      expect(patch.allowedOperations, profile).not.toContain('episode_query');
    }
    const existing = { allowedOperations: ['get_page', 'episode_query'] } as unknown as ClientGrant;
    const kept = resolveGrantProfile({ profile: 'memory-reader', sourceId: 'build', existing });
    expect(kept.allowedOperations).toContain('episode_query');
  });
});

describe('tools/list, capabilities, initialize, and request_tools filtering', () => {
  test('stdio tools/list hides episode_query both when gate is off and when gate is on (no verified remote principal)', async () => {
    const offNames = (await stdioVisibleTools(mockEngine({ 'mcp.publish_episodes': 'false' }), operations)).map(o => o.name);
    expect(offNames).not.toContain('episode_query');

    const onNames = (await stdioVisibleTools(mockEngine({ 'mcp.publish_episodes': 'true' }), operations)).map(o => o.name);
    expect(onNames).not.toContain('episode_query');
  });

  test('filterCallableOperations enforces gate + strict positive named grants + private read + verified principal', () => {
    const baseOpts = {
      transport: 'http' as const,
      surface: 'full' as const,
      scopes: ['read'],
      publishGates: { 'mcp.publish_episodes': true },
    };

    const allowed = filterCallableOperations(operations, { ...baseOpts, auth: eligibleAuth() }).map(o => o.name);
    expect(allowed).toContain('episode_query');

    // Gate off hides it even for an eligible caller.
    const gateOff = filterCallableOperations(operations, {
      ...baseOpts,
      publishGates: { 'mcp.publish_episodes': false },
      auth: eligibleAuth(),
    }).map(o => o.name);
    expect(gateOff).not.toContain('episode_query');

    // Narrower surfaces hide it.
    for (const surface of ['verbs', 'core', 'starter'] as const) {
      const names = filterCallableOperations(operations, { ...baseOpts, surface, auth: eligibleAuth() }).map(o => o.name);
      expect(names, surface).not.toContain('episode_query');
    }

    // Disallowed auth shapes: missing/broad/unbound/expired/no-private-read/attested/archived.
    const deniedAuths: Array<[string, AuthInfo, { attest?: AuthInfo['attest'] | null }?]> = [
      ['missing principal', eligibleAuth({ principal: undefined })],
      ['malformed principal id', eligibleAuth({ principal: { kind: 'oauth_client', id: 'bad:id with space' } })],
      ['null allowedOperations (broad legacy)', eligibleAuth({ allowedOperations: null })],
      ['undefined allowedOperations', eligibleAuth({ allowedOperations: undefined })],
      ['empty allowedOperations', eligibleAuth({ allowedOperations: [] })],
      ['allowedOperations missing episode_query', eligibleAuth({ allowedOperations: ['get_page', 'whoami'] })],
      ['missing read scope', eligibleAuth({ scopes: ['agent'] })],
      ['empty scopes', eligibleAuth({ scopes: [] })],
      ['hasSourceGrant false (default ambient floor)', eligibleAuth({ hasSourceGrant: false })],
      ['NO_SOURCES', eligibleAuth({ sourceId: NO_SOURCES, allowedSources: [] })],
      ['ALL_SOURCES wildcard', eligibleAuth({ sourceId: ALL_SOURCES, allowedSources: [ALL_SOURCES] })],
      ['missing privatePages', eligibleAuth({ privatePages: undefined })],
      ['empty privatePages sources', eligibleAuth({ privatePages: { mode: 'granted_sources', sources: [] } })],
      ['privatePages disjoint from allowedSources', eligibleAuth({ allowedSources: ['other'], privatePages: { mode: 'granted_sources', sources: ['build'] } })],
      ['only granted source is archived', eligibleAuth({ archivedSources: ['build'] })],
      ['sourceActive false', eligibleAuth({ sourceActive: false })],
      ['grantProjectionDegraded true', eligibleAuth({ grantProjectionDegraded: true })],
      ['expired token', eligibleAuth({ expiresAt: Math.floor(Date.now() / 1000) - 60 })],
      ['attested request', eligibleAuth(), { attest: { system: 'qm', ops: ['episode_query'], sources: ['build'] } }],
    ];

    for (const [label, auth, extra] of deniedAuths) {
      const names = filterCallableOperations(operations, {
        ...baseOpts,
        scopes: auth.scopes,
        auth,
        ...(extra ?? {}),
      }).map(o => o.name);
      expect(names, label).not.toContain('episode_query');
    }
  });

  test('httpInstructionTools and resolveAuthCapabilities agree with tools/list', async () => {
    const engineOn = mockEngine({ 'mcp.publish_episodes': 'true' });
    const engineOff = mockEngine({ 'mcp.publish_episodes': 'false' });
    const cfg = { engine: 'pglite' } as GBrainConfig;

    const okInit = await httpInstructionTools(engineOn, cfg, { ops: operations, surface: 'full', auth: eligibleAuth() });
    expect(okInit.callable('episode_query')).toBe(true);

    const offInit = await httpInstructionTools(engineOff, cfg, { ops: operations, surface: 'full', auth: eligibleAuth() });
    expect(offInit.callable('episode_query')).toBe(false);

    const broadInit = await httpInstructionTools(engineOn, cfg, { ops: operations, surface: 'full', auth: eligibleAuth({ allowedOperations: null }) });
    expect(broadInit.callable('episode_query')).toBe(false);

    const noPrivInit = await httpInstructionTools(engineOn, cfg, { ops: operations, surface: 'full', auth: eligibleAuth({ privatePages: undefined }) });
    expect(noPrivInit.callable('episode_query')).toBe(false);

    const okCaps = await resolveAuthCapabilities(eligibleAuth(), engineOn, cfg, { surfaceCeiling: 'full' });
    expect(okCaps.available_operations).toContain('episode_query');

    const broadCaps = await resolveAuthCapabilities(eligibleAuth({ allowedOperations: null }), engineOn, cfg, { surfaceCeiling: 'full' });
    expect(broadCaps.available_operations).not.toContain('episode_query');
  });
});

describe('request_tools and real HTTP bearer transport over PGLite', () => {
  let engine: PGLiteEngine;
  let url: string;
  let stop: (() => void) | null = null;
  const BROAD_TOKEN = 'ep-gate-broad-token';
  const NO_PRIV_TOKEN = 'ep-gate-no-priv-token';
  const ELIGIBLE_TOKEN = 'ep-gate-eligible-token';
  let eligibleTokenId = '';

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const server = await startHttpTransport({
      port: 0,
      engine,
      limiters: {
        ip: new RateLimiter({ limit: 100_000, windowMs: 60_000, lruCap: 100 }),
        token: new RateLimiter({ limit: 100_000, windowMs: 60_000, lruCap: 100 }),
      },
      surface: 'full',
    });
    url = `http://localhost:${(server as { port: number }).port}/mcp`;
    stop = () => (server as unknown as { stop: (force: boolean) => void }).stop(true);
  }, 120_000);

  afterAll(async () => {
    setEpisodeQueryServiceForTests(null);
    stop?.();
    await engine.disconnect();
  });

  beforeEach(async () => {
    setEpisodeQueryServiceForTests(null);
    await resetPgliteState(engine);
    await engine.executeRaw(`INSERT INTO sources (id, name, config, archived) VALUES ('build', 'Build', '{}'::jsonb, false)`);

    const sha = (t: string) => createHash('sha256').update(t).digest('hex');
    await engine.executeRaw(
      `INSERT INTO access_tokens (name, token_hash) VALUES ($1, $2)`,
      ['broad-tok', sha(BROAD_TOKEN)],
    );
    await engine.executeRaw(
      `INSERT INTO access_tokens (name, token_hash, scopes, source_grant, source_id, allowed_operations, private_pages, permissions)
       VALUES ($1, $2, ARRAY['read'], 'scalar', 'build', ARRAY['episode_query', 'whoami', 'request_tools'], 'none', $3::jsonb)`,
      ['no-priv-tok', sha(NO_PRIV_TOKEN), JSON.stringify({ source_id: 'build', allowed_operations: ['episode_query', 'whoami', 'request_tools'] })],
    );
    const rows = await engine.executeRaw<{ id: string }>(
      `INSERT INTO access_tokens (name, token_hash, scopes, source_grant, source_id, allowed_operations, private_pages, permissions)
       VALUES ($1, $2, ARRAY['read'], 'scalar', 'build', ARRAY['episode_query', 'whoami', 'request_tools'], 'granted_sources', $3::jsonb)
       RETURNING id`,
      ['eligible-tok', sha(ELIGIBLE_TOKEN), JSON.stringify({ source_id: 'build', allowed_operations: ['episode_query', 'whoami', 'request_tools'] })],
    );
    eligibleTokenId = String(rows[0]!.id);
  });

  async function rpc(token: string, method: string, params?: unknown) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params !== undefined ? { params } : {}) }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { result: Record<string, unknown> };
  }

  async function listTools(token: string): Promise<string[]> {
    const body = await rpc(token, 'tools/list');
    return ((body.result as { tools: Array<{ name: string }> }).tools).map(t => t.name);
  }

  test('legacy HTTP transport hides episode_query when gate off or grants incomplete, lists + calls when eligible', async () => {
    let seenReader: string | undefined;
    setEpisodeQueryServiceForTests(async (_eng, q, reader) => {
      seenReader = reader;
      return { view: q.view, source_id: q.source_id, project: q.project, rows: [] };
    });

    // Gate OFF: hidden for all tokens; direct call denied with episodes_disabled + isError.
    expect(await listTools(ELIGIBLE_TOKEN)).not.toContain('episode_query');
    const offCall = (await rpc(ELIGIBLE_TOKEN, 'tools/call', {
      name: 'episode_query',
      arguments: { source_id: 'build', project: 'demo', view: 'timeline' },
    })).result as unknown as ToolResult;
    expect(offCall.isError).toBe(true);
    expect(JSON.parse(offCall.content[0]!.text).code).toBe('episodes_disabled');
    expect(seenReader).toBeUndefined();

    // Flip gate ON: broad and no-private tokens STILL do not see episode_query and fail with episodes_unavailable.
    await engine.setConfig('mcp.publish_episodes', 'true');
    expect(await listTools(BROAD_TOKEN)).not.toContain('episode_query');
    expect(await listTools(NO_PRIV_TOKEN)).not.toContain('episode_query');
    expect(await listTools(ELIGIBLE_TOKEN)).toContain('episode_query');

    const broadCall = (await rpc(BROAD_TOKEN, 'tools/call', {
      name: 'episode_query',
      arguments: { source_id: 'build', project: 'demo', view: 'timeline' },
    })).result as unknown as ToolResult;
    expect(broadCall.isError).toBe(true);
    expect(JSON.parse(broadCall.content[0]!.text).code).toBe('episodes_unavailable');

    const noPrivCall = (await rpc(NO_PRIV_TOKEN, 'tools/call', {
      name: 'episode_query',
      arguments: { source_id: 'build', project: 'demo', view: 'timeline' },
    })).result as unknown as ToolResult;
    expect(noPrivCall.isError).toBe(true);
    expect(JSON.parse(noPrivCall.content[0]!.text).code).toBe('episodes_unavailable');
    expect(seenReader).toBeUndefined();

    // Eligible token succeeds and passes verified legacy_token:<id> reader.
    const okCall = (await rpc(ELIGIBLE_TOKEN, 'tools/call', {
      name: 'episode_query',
      arguments: { source_id: 'build', project: 'demo', view: 'timeline' },
    })).result as unknown as ToolResult;
    expect(okCall.isError ?? false).toBe(false);
    expect(seenReader).toBe(`legacy_token:${eligibleTokenId}`);

    // request_tools hides episode_query for broad/no-priv and lists it for eligible.
    const reqBroad = (await rpc(BROAD_TOKEN, 'tools/call', {
      name: 'request_tools',
      arguments: { tools: ['episode_query', 'whoami'] },
    })).result as unknown as ToolResult;
    const reqBroadTools = (JSON.parse(reqBroad.content[0]!.text) as { tools: Array<{ name: string }> }).tools.map(t => t.name);
    expect(reqBroadTools).not.toContain('episode_query');

    const reqOk = (await rpc(ELIGIBLE_TOKEN, 'tools/call', {
      name: 'request_tools',
      arguments: { tools: ['episode_query', 'whoami'] },
    })).result as unknown as ToolResult;
    const reqOkTools = (JSON.parse(reqOk.content[0]!.text) as { tools: Array<{ name: string }> }).tools.map(t => t.name);
    expect(reqOkTools).toContain('episode_query');

    // Archiving the source immediately blocks direct calls (liveness recheck).
    await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = 'build'`);
    seenReader = undefined;
    const archivedCall = (await rpc(ELIGIBLE_TOKEN, 'tools/call', {
      name: 'episode_query',
      arguments: { source_id: 'build', project: 'demo', view: 'timeline' },
    })).result as unknown as ToolResult;
    expect(archivedCall.isError).toBe(true);
    expect(JSON.parse(archivedCall.content[0]!.text).code).toBe('episodes_unavailable');
    expect(seenReader).toBeUndefined();
  });

  test('request_tools on stdio never discloses episode_query even when gate is on', async () => {
    await engine.setConfig('mcp.publish_episodes', 'true');
    const res = await dispatchToolCall(engine, 'request_tools', { tools: ['episode_query', 'whoami'] }, {
      remote: true,
      transport: 'stdio',
      sourceId: 'build',
    });
    expect(res.isError ?? false).toBe(false);
    const body = JSON.parse(res.content[0]!.text) as { tools: Array<{ name: string }> };
    expect(body.tools.map(t => t.name)).not.toContain('episode_query');
  });
});
