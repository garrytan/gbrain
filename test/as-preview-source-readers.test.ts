/**
 * A local `--as <member>` preview runs with `remote` false and the member's read policy. Four readers decided what a
 * caller reads on the bare `remote` flag and took the trusted shape under --as:
 *  - an unnamed memory_recall kept a QM scope source (a shared scope is read only by naming it) in its sources;
 *  - sources_status showed the drain lease holder's id, host and pid, which a remote reader never sees;
 *  - open_loops with all_sources (or source_id `__all__`) came back as no scope at all, which the op refuses for a reader
 *    that applies the member policy, so the preview was refused where the member's key reads its scope.
 * Each case runs one op three ways (the member's remote key, the operator's `--as` preview composed the way the CLI
 * composes it, and the trusted local caller). The preview answers as the member's key does; the trusted local caller
 * keeps the whole view.
 *
 * Seams: a QM scope source (`config.qm_scope`, never federated) holding one world fact, a source with a live drain lease,
 * and open loops in default, a team source and a personal source bound to carol-example. Personal source bindings are
 * written with SQL, so this covers the PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { withDrainLease } from '../src/core/persistence/sync-lease.ts';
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
const SCOPE = 'scope-example';
const HIDDEN_SOURCE = 'dm-carol-example';
const SCOPE_FACT = 'zqscopefact zqscopequery';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as source readers (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    let ownerKey: Caller;

    async function key(name: string, member: string, extra: Record<string, unknown>): Promise<Caller> {
      const grant = ((extra.allowedSources as string[] | undefined) ?? ['default']).filter(id => id !== SCOPE); // the token's grant may not name a scope source; the call's auth below does
      const minted = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: grant, takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] },
        sourceId: 'default', scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60, ...extra } as unknown as Caller;
    }

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      for (const id of [TEAM, HIDDEN_SOURCE]) {
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [id]);
      }
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false, "qm_scope": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [SCOPE]);
      for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      await bindMemberSource(engine, OTHER, HIDDEN_SOURCE);
      await engine.insertFacts([{ fact: SCOPE_FACT, entity_slug: null, kind: 'fact', visibility: 'world', source: 'test', notability: 'medium' }] as never, { source_id: SCOPE });
      const at = new Date().toISOString();
      const loop = { loopType: 'unanswered_inbound' as const, detector: 'deterministic_thread' as const, lastActivityAt: at, openedAt: at };
      await upsertOpenLoop(engine, { ...loop, sourceId: 'default', dedupKey: 'thread:readerthread1:unanswered_inbound', counterpartyEmail: 'dana@example.com', summary: 'zqDefaultLoop reply owed', threadId: 'readerthread1', evidence: [{ message_id: 'readermsg1', quote: 'zqDefaultQuote' }] });
      await upsertOpenLoop(engine, { ...loop, sourceId: TEAM, dedupKey: 'thread:readerthread2:unanswered_inbound', counterpartyEmail: 'erin@example.com', summary: 'zqTeamLoop reply owed', threadId: 'readerthread2', evidence: [{ message_id: 'readermsg2', quote: 'zqTeamQuote' }] });
      await upsertOpenLoop(engine, { ...loop, sourceId: HIDDEN_SOURCE, dedupKey: 'thread:readerthread3:unanswered_inbound', counterpartyEmail: 'fay@example.com', summary: 'zqCarolLoop reply owed', threadId: 'readerthread3', evidence: [{ message_id: 'readermsg3', quote: 'zqCarolQuote' }] });
      bob = await key('readers-bob-token', MEMBER, { allowedSources: ['default', TEAM, SCOPE], hasSourceGrant: true });
      ownerKey = await key('readers-owner-token', OWNER, { hasSourceGrant: false });
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    const remote = async (auth: Caller, op: string, params: Record<string, unknown>) =>
      asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    const local = async (op: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default', ...extra }));
    /** A preview whose floor the test names (the CLI computes it from the federated sources, which never holds a scope source). */
    const asFloor = async (member: string, op: string, params: Record<string, unknown>, floor: string[]) => {
      const preview = await openAsPreview(engine, member, op, true);
      return asText(await preview.run(() => dispatchToolCall(engine, op, { ...params },
        preview.context({ remote: false, sourceId: 'default', localFederatedSourceIds: floor }, params) as never)));
    };
    /** The reply's JSON: the text a call returns, whole or followed by its structured and meta lines (asText). */
    const json = (text: string): unknown => {
      const lines = text.split('\n');
      for (let n = lines.length; n > 0; n--) {
        try { return JSON.parse(lines.slice(0, n).join('\n')); } catch { /* a shorter prefix */ }
      }
      return {};
    };
    const outcome = (text: string): string => {
      const o = json(text) as { error?: string; message?: string };
      return o.error ? `${o.error}: ${o.message}` : 'ok';
    };

    test('memory_recall: a --as preview with a scope source in its floor reads no scope source it did not name, as the member\'s key does', async () => {
      const params = { query: 'zqscopefact zqscopequery' };
      const floor = ['default', TEAM, SCOPE];
      const seen = { remote: await remote(bob, 'memory_recall', params), as: await asFloor(MEMBER, 'memory_recall', params, floor), local: await local('memory_recall', params, { localFederatedSourceIds: floor }) };
      expect(seen.remote).not.toContain('zqscopefact');
      expect(seen.as).not.toContain('zqscopefact');
      expect(seen.local).toContain('zqscopefact');
    });

    test('memory_recall: naming the scope source reads it, as the member\'s key does', async () => {
      const params = { query: 'zqscopefact zqscopequery', source_id: SCOPE };
      expect(await remote(bob, 'memory_recall', params)).toContain('zqscopefact');
      expect(await asFloor(MEMBER, 'memory_recall', params, ['default', TEAM, SCOPE])).toContain('zqscopefact');
    });

    test('sources_status: a --as preview shows no drain lease holder id, host or pid, as the member\'s key shows none', async () => {
      const holderOf = (text: string) => {
        const o = json(text) as { watermark?: { writer_heartbeat?: { holder?: Record<string, unknown> | null } } };
        return o.watermark?.writer_heartbeat?.holder ?? null;
      };
      const seen: Record<string, Record<string, unknown> | null> = {};
      await withDrainLease(engine, TEAM, { holder: { kind: 'serve', id: 'serve-example' } }, async () => {
        const params = { id: TEAM };
        seen.remote = holderOf(await remote(bob, 'sources_status', params));
        seen.as = holderOf(asText(await asCliCall(engine, MEMBER, 'sources_status', params)));
        seen.local = holderOf(await local('sources_status', params));
        return { status: 'synced' } as never;
      });
      expect(seen.remote).toMatchObject({ kind: 'serve', id: null, host: null, pid: null });
      expect(seen.as).toEqual(seen.remote);
      expect(seen.local).toMatchObject({ kind: 'serve', id: 'serve-example', pid: process.pid });
    });

    test('open_loops: an owner --as preview of every source reads its floor, as the owner\'s key reads its scope (no refusal for an empty scope)', async () => {
      const params = { all_sources: true, group_by: 'none' };
      const seen = { remote: await remote(ownerKey, 'open_loops', params), as: asText(await asCliCall(engine, OWNER, 'open_loops', params)), local: await local('open_loops', params, { localFederatedSourceIds: ['default', TEAM] }) };
      expect(outcome(seen.remote)).toEqual('ok');
      expect(outcome(seen.as)).toEqual('ok');
      expect(seen.as).toContain('zqDefaultLoop');
      expect(seen.as).toContain('zqTeamLoop');
      expect(seen.remote).toContain('zqDefaultLoop');
      expect(seen.local).toContain('zqCarolLoop');
      expect(seen.local).toContain('zqTeamLoop');
    });

    test('open_loops: the __all__ sentinel as a source_id is refused to a --as preview as it is to the owner\'s key', async () => {
      const params = { source_id: '__all__', group_by: 'none' };
      const seen = { remote: outcome(await remote(ownerKey, 'open_loops', params)), as: outcome(asText(await asCliCall(engine, OWNER, 'open_loops', params))) };
      expect(seen.remote).toStartWith('permission_denied: open_loops: source \'__all__\' is outside your granted sources');
      expect(seen.as).toEqual(seen.remote);
    });

    test('open_loops: a member --as preview of every source reads no loop of a personal source it does not read, and is not refused', async () => {
      const params = { all_sources: true, group_by: 'none' };
      const seen = { remote: await remote(bob, 'open_loops', params), as: asText(await asCliCall(engine, MEMBER, 'open_loops', params)) };
      expect(outcome(seen.remote)).toEqual('ok');
      expect(outcome(seen.as)).toEqual('ok');
      expect(seen.as).not.toContain('zqCarolLoop');
      expect(seen.remote).not.toContain('zqCarolLoop');
      expect(seen.as).toContain('zqDefaultLoop');
    });
  });
}
