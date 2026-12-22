/**
 * Engineering episodes MCP operation (episode_query): registration, shared-type
 * schema & strict input validation, remote/local principal routing, constant
 * anti-enumeration denial matrix, and operator-v1 error envelopes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { operations, operationsByName, type AuthInfo, type OperationContext } from '../src/core/operations.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { ALL_SOURCES, NO_SOURCES } from '../src/core/source-id.ts';
import { addMember } from '../src/core/access/members.ts';
import type { EpisodeQuery, EpisodeStatus } from '../src/core/episodes/types.ts';
import {
  EPISODE_STATUSES,
  EPISODE_VIEWS,
  setEpisodeQueryServiceForTests,
} from '../src/core/ops/episodes.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  setEpisodeQueryServiceForTests(null);
  await engine.disconnect();
});

beforeEach(async () => {
  setEpisodeQueryServiceForTests(null);
  await resetPgliteState(engine);
  await engine.executeRaw(`INSERT INTO sources (id, name, config, archived) VALUES
    ('build', 'Build', '{}'::jsonb, false),
    ('other', 'Other', '{"federated":true}'::jsonb, false),
    ('retired', 'Retired', '{}'::jsonb, true)`);
});

function eligibleAuth(over: Partial<AuthInfo> = {}): AuthInfo {
  return {
    token: 'demo',
    clientId: 'client-ep-1',
    clientName: 'Synthetic Episode Reader',
    principal: { kind: 'oauth_client', id: 'client-ep-1' },
    scopes: ['read'],
    sourceId: 'build',
    allowedSources: ['build'],
    hasSourceGrant: true,
    allowedOperations: ['episode_query', 'whoami'],
    privatePages: { mode: 'granted_sources', sources: ['build'] },
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    ...over,
  };
}

async function callDispatch(params: Record<string, unknown>, opts: DispatchOpts = {}) {
  const res = await dispatchToolCall(engine, 'episode_query', params, {
    remote: true,
    transport: 'http',
    sourceId: 'build',
    auth: eligibleAuth(),
    ...opts,
  });
  return { isError: res.isError === true, body: JSON.parse(res.content[0]!.text) as Record<string, any>, raw: res };
}

function makeServiceError(code: string, message = 'synthetic internal detail /var/private/policy.json'): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

describe('episode_query registration and schema', () => {
  test('registered as read-only publish-gated op with approved shared types', () => {
    const op = operationsByName['episode_query'];
    expect(op).toBeDefined();
    expect(operations.some(o => o.name === 'episode_query')).toBe(true);
    expect(op!.mutating).toBe(false);
    expect(op!.idempotent).toBe(true);
    expect(op!.scope).toBe('read');
    expect(op!.effect).toBe('read');
    expect(op!.publishGateKey).toBe('mcp.publish_episodes');
    expect(op!.outputRedaction).toBe('no_stored_text');
    expect(op!.area).toBe('episodes');

    const [def] = buildToolDefs([op!]);
    expect(def!.annotations).toEqual({ readOnlyHint: true });
    expect(def!.inputSchema.required.sort()).toEqual(['project', 'source_id']);
    for (const [k, v] of Object.entries(op!.params)) {
      expect(typeof v.description, k).toBe('string');
      expect(v.description!.trim().length, k).toBeGreaterThan(0);
    }

    const expectedViews: EpisodeQuery['view'][] = ['timeline', 'tree', 'search', 'recurrence', 'event'];
    const expectedStatuses: EpisodeStatus[] = [
      'unknown', 'running', 'pending', 'waiting', 'blocked', 'ok', 'error',
      'timeout', 'cancelled', 'crashed', 'failed', 'discarded', 'passed', 'completed', 'abandoned', 'reverted',
    ];
    expect([...EPISODE_VIEWS]).toEqual(expectedViews);
    expect([...EPISODE_STATUSES]).toEqual(expectedStatuses);
    expect((def!.inputSchema.properties.view as { enum?: string[] }).enum).toEqual(expectedViews);
    expect((def!.inputSchema.properties.outcome as { enum?: string[] }).enum).toEqual(expectedStatuses);
  });
});

describe('episode_query input validation', () => {
  test('rejects invalid inputs without echoing raw values and never invokes service', async () => {
    await engine.setConfig('mcp.publish_episodes', 'true');
    let calls = 0;
    setEpisodeQueryServiceForTests(async () => { calls++; return { rows: [] }; });

    const canary = 'canary_raw_secret_val_999';
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ['missing source_id', { project: 'demo' }],
      ['__all__ source_id', { source_id: ALL_SOURCES, project: 'demo' }],
      ['malformed source_id', { source_id: '../' + canary, project: 'demo' }],
      ['missing project', { source_id: 'build' }],
      ['traversal project', { source_id: 'build', project: '../' + canary }],
      ['wildcard project', { source_id: 'build', project: 'demo*' }],
      ['control char project', { source_id: 'build', project: 'demo\n' + canary }],
      ['oversized project', { source_id: 'build', project: 'p'.repeat(129) }],
      ['invalid view', { source_id: 'build', project: 'demo', view: 'summary' }],
      ['event view missing event', { source_id: 'build', project: 'demo', view: 'event' }],
      ['invalid outcome', { source_id: 'build', project: 'demo', outcome: 'succeeded' }],
      ['invalid since format', { source_id: 'build', project: 'demo', since: canary }],
      ['impossible calendar date', { source_id: 'build', project: 'demo', since: '2026-02-30T00:00:00Z' }],
      ['inverted since > until', { source_id: 'build', project: 'demo', since: '2026-01-04T00:00:00Z', until: '2026-01-03T00:00:00Z' }],
      ['limit 0', { source_id: 'build', project: 'demo', limit: 0 }],
      ['limit negative', { source_id: 'build', project: 'demo', limit: -1 }],
      ['limit > 100', { source_id: 'build', project: 'demo', limit: 101 }],
      ['limit float', { source_id: 'build', project: 'demo', limit: 10.5 }],
      ['control char in run', { source_id: 'build', project: 'demo', run: 'r1\u0000' + canary }],
      ['control char in term', { source_id: 'build', project: 'demo', term: 'tok\n' + canary }],
      ['whitespace-only term', { source_id: 'build', project: 'demo', term: '   ' }],
      ['invalid format', { source_id: 'build', project: 'demo', format: 'verbose' }],
      ['invalid eligibility', { source_id: 'build', project: 'demo', eligibility: 'proven' }],
      ['whitespace in domain', { source_id: 'build', project: 'demo', domain: 'bad domain' }],
      ['oversized cursor', { source_id: 'build', project: 'demo', cursor: 'a'.repeat(4097) }],
      ['whitespace in cursor', { source_id: 'build', project: 'demo', cursor: 'abc def ' + canary }],
    ];

    for (const [label, params] of invalidCases) {
      const res = await callDispatch(params);
      expect(res.isError, label).toBe(true);
      expect(res.body.code, label).toBe('invalid_params');
      expect(JSON.stringify(res.body), label).not.toContain(canary);
    }
    expect(calls).toBe(0);
  });

  test('accepts valid full EpisodeQuery with defaults and boundary limits', async () => {
    await engine.setConfig('mcp.publish_episodes', 'true');
    const seen: Array<{ q: EpisodeQuery; reader: string | undefined }> = [];
    setEpisodeQueryServiceForTests(async (_eng, q, reader) => {
      seen.push({ q, reader });
      return { ok: true, view: q.view, rows: [] };
    });

    const minRes = await callDispatch({ source_id: 'build', project: 'demo' });
    expect(minRes.isError).toBe(false);
    expect(seen[0]).toEqual({
      q: { view: 'timeline', source_id: 'build', project: 'demo', limit: 8 },
      reader: 'oauth_client:client-ep-1',
    });

    const fullRes = await callDispatch({
      source_id: 'build',
      project: 'demo',
      view: 'recurrence',
      run: 'r1',
      event: 'e2',
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-03T00:00:00Z',
      tool: 'junit',
      skill: 'verify-skill',
      revision: 'rev-1',
      outcome: 'failed',
      experiment: 'exp-1',
      domain: 'queue',
      subject: 'temp-queue-drain',
      term: 'test_failed queue drain',
      format: 'full',
      eligibility: 'eligible',
      cursor: 'cur_opaque_1',
      limit: 100,
    });
    expect(fullRes.isError).toBe(false);
    expect(seen[1]!.q).toEqual({
      view: 'recurrence',
      source_id: 'build',
      project: 'demo',
      run: 'r1',
      event: 'e2',
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-03T00:00:00Z',
      tool: 'junit',
      skill: 'verify-skill',
      revision: 'rev-1',
      outcome: 'failed',
      experiment: 'exp-1',
      domain: 'queue',
      subject: 'temp-queue-drain',
      term: 'test_failed queue drain',
      format: 'full',
      eligibility: 'eligible',
      cursor: 'cur_opaque_1',
      limit: 100,
    });
    expect(seen[1]!.reader).toBe('oauth_client:client-ep-1');
  });
});

describe('local CLI vs remote fail-closed principal contract', () => {
  test('remote === false bypasses publish gate and omits reader', async () => {
    let seenReader: string | undefined = 'SENTINEL';
    setEpisodeQueryServiceForTests(async (_eng, q, reader) => {
      seenReader = reader;
      return { view: q.view, rows: [] };
    });

    const res = await dispatchToolCall(engine, 'episode_query', { source_id: 'build', project: 'demo', view: 'tree', run: 'r1' }, {
      remote: false,
      transport: undefined,
      sourceId: 'build',
    });
    expect(res.isError ?? false).toBe(false);
    expect(seenReader).toBeUndefined();
  });

  test('remote === undefined fails closed (never omits reader)', async () => {
    await engine.setConfig('mcp.publish_episodes', 'true');
    let calls = 0;
    setEpisodeQueryServiceForTests(async () => { calls++; return { rows: [] }; });

    const op = operationsByName['episode_query']!;
    const ctx = {
      engine,
      config: { engine: 'pglite' },
      logger: { info() {}, warn() {}, error() {} },
      dryRun: false,
      sourceId: 'build',
    } as unknown as OperationContext;
    await expect(op.handler(ctx, { source_id: 'build', project: 'demo' })).rejects.toMatchObject({ code: 'episodes_unavailable' });
    expect(calls).toBe(0);
  });

  test('remote verified legacy_token passes legacy_token:<id> reader', async () => {
    await engine.setConfig('mcp.publish_episodes', 'true');
    let seenReader: string | undefined;
    setEpisodeQueryServiceForTests(async (_eng, _q, reader) => {
      seenReader = reader;
      return { rows: [] };
    });

    const res = await callDispatch(
      { source_id: 'build', project: 'demo', view: 'event', event: 'e2' },
      { auth: eligibleAuth({ principal: { kind: 'legacy_token', id: 'tok-42' } }) },
    );
    expect(res.isError).toBe(false);
    expect(seenReader).toBe('legacy_token:tok-42');
  });
});

describe('anti-enumeration denial matrix (constant episodes_unavailable + whoami verify)', () => {
  test('every unauthorized/absent/scope/shared-room denial returns byte-identical episodes_unavailable envelope', async () => {
    await engine.setConfig('mcp.publish_episodes', 'true');
    // Ambient operator privacy hatch must NOT satisfy explicit per-token private read grant.
    await engine.setConfig('search.remote_private_pages', 'visible');

    let serviceCalls = 0;
    setEpisodeQueryServiceForTests(async () => {
      serviceCalls++;
      throw makeServiceError('episodes_unavailable', 'secret policy details: principal not in allowlist');
    });

    // Baseline: authorized HTTP caller whose principal is NOT enrolled in service -> episodes_unavailable.
    const baseline = await callDispatch({ source_id: 'build', project: 'demo', view: 'timeline' });
    expect(serviceCalls).toBe(1);
    expect(baseline.isError).toBe(true);
    expect(baseline.body.code).toBe('episodes_unavailable');
    expect(baseline.body.error).toBe('episodes_unavailable');
    expect(baseline.body.contract_version).toBe(1);
    expect(baseline.body.fix?.next).toBe('tell_user_to_run');
    expect(baseline.body.fix?.argv).toEqual(['gbrain', 'episodes', 'status', '--json']);
    expect(baseline.body.fix?.verify?.argv).toEqual(['gbrain', 'whoami', '--json']);
    expect(baseline.body.fix?.verify?.mcp).toEqual({ tool: 'whoami', arguments: {} });
    // Must NEVER suggest a grant change or leak policy text.
    const baselineJson = JSON.stringify(baseline.body);
    expect(baselineJson).not.toContain('rescope');
    expect(baselineJson).not.toContain('secret policy details');

    // Reset counter: ALL pre-service denials below must NOT invoke queryEpisodes AND must match baseline!
    serviceCalls = 0;
    const compareShape = (body: Record<string, any>) => ({
      error: body.error,
      code: body.code,
      message: body.message,
      why: body.why,
      fix_argv: body.fix?.argv,
      fix_next: body.fix?.next,
      verify_argv: body.fix?.verify?.argv,
    });
    const baselineShape = compareShape(baseline.body);

    const stdioDenied = await callDispatch({ source_id: 'build', project: 'demo' }, { transport: 'stdio', auth: undefined });
    expect(stdioDenied.isError).toBe(true);
    expect(stdioDenied.body.code).toBe('episodes_unavailable');
    expect(stdioDenied.body.error).toBe('episodes_unavailable');
    expect(stdioDenied.body.message).toBe(baselineShape.message);
    expect(stdioDenied.body.why).toBe(baselineShape.why);
    expect(stdioDenied.body.fix?.next).toBe('tell_user_to_run');
    expect(stdioDenied.body.fix?.argv).toEqual(['gbrain', 'episodes', 'status', '--json', '--brain', 'host']);
    expect(stdioDenied.body.fix?.verify?.argv?.slice(0, 3)).toEqual(['gbrain', 'whoami', '--json']);
    expect(JSON.stringify(stdioDenied.body)).not.toContain('rescope');

    const cases: Array<[string, Record<string, unknown>, DispatchOpts]> = [
      ['missing auth', { source_id: 'build', project: 'demo' }, { auth: undefined }],
      ['missing principal', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ principal: undefined }) }],
      ['malformed principal id', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ principal: { kind: 'oauth_client', id: 'bad:id' } }) }],
      ['null allowedOperations', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ allowedOperations: null }) }],
      ['missing episode_query in allowedOperations', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ allowedOperations: ['whoami'] }) }],
      ['missing read scope', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ scopes: ['agent'] }) }],
      ['hasSourceGrant false', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ hasSourceGrant: false }) }],
      ['NO_SOURCES', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ sourceId: NO_SOURCES, allowedSources: [] }) }],
      ['source outside grant (even in localFederatedSourceIds)', { source_id: 'other', project: 'demo' }, { localFederatedSourceIds: ['build', 'other'] }],
      ['source via readShared without privatePages', { source_id: 'other', project: 'demo' }, { auth: eligibleAuth({ allowedSources: ['build', 'other'], readShared: true, privatePages: { mode: 'granted_sources', sources: ['build'] } }) }],
      ['missing privatePages despite search.remote_private_pages=visible', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ privatePages: undefined }) }],
      ['archived source in DB', { source_id: 'retired', project: 'demo' }, { auth: eligibleAuth({ sourceId: 'retired', allowedSources: ['retired'], privatePages: { mode: 'granted_sources', sources: ['retired'] } }), sourceId: 'retired' }],
      ['nonexistent source in DB', { source_id: 'ghost', project: 'demo' }, { auth: eligibleAuth({ sourceId: 'ghost', allowedSources: ['ghost'], privatePages: { mode: 'granted_sources', sources: ['ghost'] } }), sourceId: 'ghost' }],
      ['source listed in auth.archivedSources', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ archivedSources: ['build'] }) }],
      ['expired token', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ expiresAt: Math.floor(Date.now() / 1000) - 10 }) }],
      ['grantProjectionDegraded', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ grantProjectionDegraded: true }) }],
      ['sourceActive false', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ sourceActive: false }) }],
      ['shared room header', { source_id: 'build', project: 'demo' }, { room: { header: 'member:alice-example,guest' } }],
      ['shared room argument', { source_id: 'build', project: 'demo', room: 'member:alice-example,guest' }, {}],
      ['on_behalf_of audience header', { source_id: 'build', project: 'demo' }, { onBehalfOf: { header: 'member:alice-example' } }],
      ['attested actor header', { source_id: 'build', project: 'demo' }, { actor: { header: 'ext-user-1' } }],
      ['enforcedMember', { source_id: 'build', project: 'demo' }, { enforcedMember: true }],
      ['minTrust token floor', { source_id: 'build', project: 'demo' }, { auth: eligibleAuth({ minTrust: 'user_confirmed' }) }],
      ['missing dispatch sourceId', { source_id: 'build', project: 'demo' }, { sourceId: undefined }],
    ];

    for (const [label, params, opts] of cases) {
      const res = await callDispatch(params, opts);
      expect(res.isError, label).toBe(true);
      expect(compareShape(res.body), label).toEqual(baselineShape);
      expect(JSON.stringify(res.body), label).not.toContain('rescope');
    }
    const op = operationsByName.episode_query!;
    let subagentErr: unknown = null;
    try {
      await op.handler({
        engine,
        config: { engine: 'pglite' } as never,
        logger: { info() {}, warn() {}, error() {} },
        dryRun: false,
        remote: true,
        transport: 'http',
        sourceId: 'build',
        viaSubagent: true,
        auth: eligibleAuth(),
      }, { source_id: 'build', project: 'demo' });
    } catch (err) {
      subagentErr = err;
    }
    expect((subagentErr as { code?: string })?.code).toBe('episodes_unavailable');
    expect(serviceCalls).toBe(0);

    // Multi-member brain post-grace unbound caller fails closed at GST-363 requester_scope_required before episode admission (identical whether publish gate is on or off).
    await addMember(engine, 'alice-example', { name: 'Alice Example' });
    await addMember(engine, 'bob-example', { name: 'Bob Example' });
    await engine.setConfig('access.serves_since', new Date(Date.now() - 15 * 24 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'));
    const unboundAuth = eligibleAuth({ createdAt: Math.floor(Date.now() / 1000) + 60 });
    const multiOn = await callDispatch({ source_id: 'build', project: 'demo' }, { auth: unboundAuth });
    await engine.setConfig('mcp.publish_episodes', 'false');
    const multiOff = await callDispatch({ source_id: 'build', project: 'demo' }, { auth: unboundAuth });
    await engine.setConfig('mcp.publish_episodes', 'true');
    expect(multiOn.isError).toBe(true);
    expect(multiOn.body.code).toBe('requester_scope_required');
    expect(compareShape(multiOn.body)).toEqual(compareShape(multiOff.body));
    expect(serviceCalls).toBe(0);
  });
});

describe('operator-v1 error normalization for service errors', () => {
  test('normalizes cursor_stale, episodes_disabled, episodes_invalid, episodes_limit, episodes_failed, episodes_unsupported, and generic scope errors', async () => {
    await engine.setConfig('mcp.publish_episodes', 'true');

    // cursor_stale -> authorized restart without cursor (next: run, fix.mcp omits cursor).
    setEpisodeQueryServiceForTests(async () => { throw makeServiceError('cursor_stale'); });
    const stale = await callDispatch({ source_id: 'build', project: 'demo', view: 'timeline', run: 'r1', cursor: 'old-cur' });
    expect(stale.isError).toBe(true);
    expect(stale.body.code).toBe('cursor_stale');
    expect(stale.body.fix?.next).toBe('run');
    expect(stale.body.fix?.mcp).toEqual({
      tool: 'episode_query',
      arguments: { view: 'timeline', source_id: 'build', project: 'demo', run: 'r1', limit: 8 },
    });
    expect(stale.body.fix?.mcp?.arguments?.cursor).toBeUndefined();

    // episodes_disabled -> host enable/status, no unredacted policy path.
    setEpisodeQueryServiceForTests(async () => { throw makeServiceError('episodes_disabled', 'policy at /secret/home/policy.json disabled'); });
    const disabled = await callDispatch({ source_id: 'build', project: 'demo' });
    expect(disabled.isError).toBe(true);
    expect(disabled.body.code).toBe('episodes_disabled');
    expect(disabled.body.fix?.next).toBe('tell_user_to_run');
    expect(JSON.stringify(disabled.body)).not.toContain('/secret/home/policy.json');

    // episodes_invalid, episodes_limit, episodes_failed, episodes_unsupported -> exact code + no internal leak.
    for (const code of ['episodes_invalid', 'episodes_limit', 'episodes_failed', 'episodes_unsupported'] as const) {
      setEpisodeQueryServiceForTests(async () => { throw makeServiceError(code, 'raw internal /etc/shadow policy-secret'); });
      const res = await callDispatch({ source_id: 'build', project: 'demo' });
      expect(res.isError, code).toBe(true);
      expect(res.body.code, code).toBe(code);
      expect(res.body.contract_version, code).toBe(1);
      expect(JSON.stringify(res.body), code).not.toContain('/etc/shadow');
      expect(JSON.stringify(res.body), code).not.toContain('policy-secret');
    }

    // Generic scope/permission error from service -> normalized to constant episodes_unavailable.
    for (const code of ['permission_denied', 'insufficient_scope', 'not_found', 'unknown_source'] as const) {
      setEpisodeQueryServiceForTests(async () => { throw makeServiceError(code, 'scope mismatch for room-alpha'); });
      const res = await callDispatch({ source_id: 'build', project: 'demo' });
      expect(res.isError, code).toBe(true);
      expect(res.body.code, code).toBe('episodes_unavailable');
      expect(JSON.stringify(res.body), code).not.toContain('room-alpha');
    }
  });
});
