/**
 * A local `--as <member>` preview runs with `remote` false and the member's read policy. The source-scope ladder
 * (sourceScopeOpts, assertSourceInCallerScope, resolveRequestedScope) decided who may name a source on the bare
 * `remote` flag, so under --as a preview named a source its member's key never reads (a personal source another
 * member owns, a shared source outside the key's grant) and `sources_status` / `sources_resolve_path` answered for it.
 * Each case runs one op three ways (the member's remote key, the operator's `--as` preview composed the way the CLI
 * composes it, and the trusted local caller) and the preview must answer as the remote member does, while the trusted
 * local caller keeps the whole view.
 *
 * Seams: a team source the member reads, a personal source bound to carol-example that bob-example never reads, and a
 * shared wiki source that is neither federated nor granted to bob-example. Personal source bindings are written with
 * SQL, so this covers the PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { resolveCodeIntelScope, resolveRequestedScope, sourceScopeOpts } from '../src/core/ops/context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const TEAM = 'team-example';
const WIKI = 'wiki-example';
const HIDDEN_SOURCE = 'dm-carol-example';
const ALICE = 'people/alice-ladder-example';
const WIKI_PAGE = 'notes/wiki-ladder-example';
const SECRET = 'people/carol-ladder-secret';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as source ladder (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    let ownerKey: Caller;

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      for (const id of [TEAM, HIDDEN_SOURCE]) {
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [id]);
      }
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}'::jsonb) ON CONFLICT (id) DO NOTHING`, [WIKI]);
      for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      await bindMemberSource(engine, OTHER, HIDDEN_SOURCE);
      const put = (slug: string, title: string, sourceId: string) => engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} keeps a ledger.`, timeline: '' }, { sourceId });
      await put(ALICE, 'Alice Ladder Example', 'default');
      await put(WIKI_PAGE, 'Wiki Ladder Example', WIKI);
      await put(SECRET, 'Carol Ladder Secret', HIDDEN_SOURCE);
      const grant = ['default', TEAM];
      const minted = await mintLegacyToken(engine, { name: 'ladder-token', scopes: ['read'], sourceGrant: grant, takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'ladder-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: grant, hasSourceGrant: true, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      const ownerToken = await mintLegacyToken(engine, { name: 'ladder-owner-token', scopes: ['read'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: ownerToken.id }, { member: OWNER });
      ownerKey = { token: '', clientId: 'ladder-owner-token', principal: { kind: 'legacy_token', id: ownerToken.id }, member: { id: OWNER, groups: [] },
        sourceId: 'default', hasSourceGrant: false, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    const remote = async (auth: Caller, op: string, params: Record<string, unknown>) =>
      asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    const local = async (op: string, params: Record<string, unknown>) =>
      asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    const asMember = async (member: string, op: string, params: Record<string, unknown>) => asText(await asCliCall(engine, member, op, params));
    /** What a reply is: `ok`, or the refusal's code and message (a remote refusal is JSON text, a CLI call's is `{ error, message }`). */
    function outcome(text: string): string {
      const o = json(text) as { error?: string; message?: string };
      return o.error ? `${o.error}: ${o.message}` : 'ok';
    }
    /** The reply's JSON: the text a call returns, whole or followed by its structured and meta lines (asText). */
    function json(text: string): unknown {
      const lines = text.split('\n');
      for (let n = lines.length; n > 0; n--) {
        try { return JSON.parse(lines.slice(0, n).join('\n')); } catch { /* a shorter prefix */ }
      }
      return {};
    }

    for (const target of [HIDDEN_SOURCE, WIKI]) {
      const why = target === WIKI ? 'a shared source outside the member key\'s grant' : 'a source another member owns';
      test(`sources_status: a --as preview naming ${why} answers as the member's key does`, async () => {
        const params = { id: target };
        const seen = { remote: outcome(await remote(bob, 'sources_status', params)), as: outcome(await asMember(MEMBER, 'sources_status', params)), local: outcome(await local('sources_status', params)) };
        expect(seen.remote).toEqual(`not_found: Unknown source: ${target}`);
        expect(seen.as).toEqual(seen.remote);
        expect(seen.local).toEqual('ok');
      });
      test(`sources_resolve_path: a --as preview naming ${why} answers as the member's key does`, async () => {
        const params = { id: target, paths: ['notes/x.md'] };
        const seen = { remote: outcome(await remote(bob, 'sources_resolve_path', params)), as: outcome(await asMember(MEMBER, 'sources_resolve_path', params)) };
        expect(seen.remote).toEqual(`not_found: Unknown source: ${target}`);
        expect(seen.as).toEqual(seen.remote);
        expect(outcome(await local('sources_resolve_path', params))).not.toEqual(seen.remote);
      });
    }

    test('sources_status: a --as preview of a source the member reads answers as the member\'s key does, and the trusted caller reads every source', async () => {
      const params = { id: TEAM };
      const ids = async (read: (op: string, p: Record<string, unknown>) => Promise<string>) => outcome(await read('sources_status', params));
      expect(await ids((op, p) => asMember(MEMBER, op, p))).toEqual('ok');
      expect(await ids((op, p) => remote(bob, op, p))).toEqual('ok');
      expect(await ids(local)).toEqual('ok');
    });

    test('get_page: a --as preview naming a shared source outside the member key\'s grant is refused as the key is', async () => {
      const params = { slug: WIKI_PAGE, source_id: WIKI };
      const seen = { remote: await remote(bob, 'get_page', params), as: await asMember(MEMBER, 'get_page', params), local: await local('get_page', params) };
      expect(outcome(seen.remote)).toStartWith('permission_denied: Requested source is outside your granted sources');
      expect(outcome(seen.as)).toEqual(outcome(seen.remote));
      expect(seen.as).not.toContain('Wiki Ladder Example');
      expect(seen.local).toContain('Wiki Ladder Example');
    });

    test('get_page: a --as preview naming a source the member reads still reads it', async () => {
      const params = { slug: ALICE, source_id: TEAM };
      expect(outcome(await asMember(MEMBER, 'get_page', { slug: 'people/alice-ladder-example', source_id: 'default' }))).toEqual('ok');
      expect(outcome(await remote(bob, 'get_page', { slug: 'people/alice-ladder-example', source_id: 'default' }))).toEqual('ok');
      expect(outcome(await asMember(MEMBER, 'get_page', params))).toStartWith('page_not_found');
    });

    test('sources_list: a --as preview lists what the member\'s key lists, and the trusted caller lists every source', async () => {
      // The ids in the order the reply lists them (no sort, no filter): the preview must list exactly the member's key's sources, in its order.
      const ids = (t: string) => (json(t) as { sources: Array<{ id: string }> }).sources.map(s => s.id);
      const seen = { remote: ids(await remote(bob, 'sources_list', {})), as: ids(await asMember(MEMBER, 'sources_list', {})), local: ids(await local('sources_list', {})) };
      expect([...seen.remote].sort()).toEqual(['default', TEAM]);
      expect(seen.as).toEqual(seen.remote);
      for (const id of [HIDDEN_SOURCE, WIKI]) {
        expect(seen.as).not.toContain(id);
        expect(seen.remote).not.toContain(id);
        expect(seen.local).toContain(id);
      }
    });
  });
}

/** The ladder's own functions on a crafted context: the shapes the CLI never builds (an `__all__` anchor) or a handler cannot reach yet. */
describe('--as source ladder (crafted contexts)', () => {
  const FLOOR = ['default', TEAM];
  const base = { engine: {} as BrainEngine, config: {} as never, logger: console as never, dryRun: false } as const;
  const trusted = { ...base, remote: false } as unknown as OperationContext;
  const preview = (extra: Record<string, unknown> = {}) => ({ ...base, remote: false, applyRemoteReadPolicy: true, ...extra }) as unknown as OperationContext;
  const member = (extra: Record<string, unknown> = {}) => ({ ...base, remote: true, ...extra }) as unknown as OperationContext;

  test('sourceScopeOpts: the __all__ anchor spans the brain for the trusted caller alone, and a preview spans its member\'s floor', () => {
    const all = { sourceId: '__all__', localFederatedSourceIds: FLOOR };
    expect(sourceScopeOpts({ ...trusted, ...all } as OperationContext)).toEqual({});
    expect(sourceScopeOpts({ ...member(), ...all } as OperationContext)).toEqual({ sourceId: '__all__' });
    expect(sourceScopeOpts({ ...preview(), ...all } as OperationContext)).toEqual({ sourceIds: FLOOR });
    expect(sourceScopeOpts(preview({ sourceId: '__all__' }))).toEqual({ sourceId: '__all__' });
  });

  test('sourceScopeOpts: an empty grant with no source refuses a preview as it refuses the member\'s key', () => {
    const auth = { allowedSources: [] as string[], scopes: ['read'] } as unknown as AuthInfo;
    expect(() => sourceScopeOpts(member({ auth }))).toThrow('No readable source is granted for this request.');
    expect(() => sourceScopeOpts(preview({ auth }))).toThrow('No readable source is granted for this request.');
    expect(sourceScopeOpts({ ...trusted, auth } as OperationContext)).toEqual({});
  });

  test('resolveRequestedScope: an all-sources read spans the whole brain for the trusted caller alone, and a preview reads its floor', () => {
    const floor = { sourceId: 'default', localFederatedSourceIds: FLOOR };
    expect(resolveRequestedScope({ ...trusted, ...floor } as OperationContext, '__all__')).toEqual({});
    expect(resolveRequestedScope({ ...trusted, ...floor } as OperationContext, undefined, true)).toEqual({});
    expect(resolveRequestedScope(preview(floor), '__all__')).toEqual({ sourceIds: FLOOR });
    expect(resolveRequestedScope(preview(floor), undefined, true)).toEqual({ sourceIds: FLOOR });
    expect(resolveRequestedScope(member({ sourceId: 'default' }), '__all__')).toEqual({ sourceId: 'default' });
  });

  test('resolveCodeIntelScope: a preview with no source in scope is refused as the member\'s key is, and the trusted caller spans the brain', () => {
    expect(resolveCodeIntelScope(trusted, undefined)).toEqual({ allSources: true, sourceId: undefined });
    expect(() => resolveCodeIntelScope(member(), undefined)).toThrow('No source in scope for this request.');
    expect(() => resolveCodeIntelScope(preview(), undefined)).toThrow('No source in scope for this request.');
  });
});
