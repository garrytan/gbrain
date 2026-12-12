/**
 * What the replies of the memory and fact writers say to a local `gbrain <op> --as <member>` preview. The preview runs
 * with remote false (write trust stays the trusted local CLI's) but its reads are the member's, so every sentence a
 * writer builds from what the caller may read must be the one the member's own key gets. Per site, three rows:
 * the member's remote key, the --as preview, and the trusted local caller (who keeps its own, fuller answer).
 *  - put_page: the placement notice the trusted local CLI gets on a brain that serves several people;
 *  - forget_fact, committed: the local compiled-view warning (stale_compiled_views) naming checkout paths;
 *  - forget_fact of a fact the member cannot read (a private fact on a page the member reads): not found, not forgotten;
 *  - remember --replaces of a fact the member cannot read: not found, never "is private" or "was forgotten";
 *  - remember --replaces of a fact on another member's page: not found, never saved onto that member's page;
 *  - a withdrawal stored with its detail by a deferred refusal: the member's reply carries no `withdrawn` detail;
 *  - the unbound-source refusal: no checkout path of the brain host;
 *  - the guest-note stamp: no writer of a guest note for a member that is not the owner.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { updateCompiledCoreRecord } from '../src/core/context/compiled-core.ts';
import { initGuestSource, changeGuestWriters } from '../src/core/guests/sources.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { factWithdrawnRefusal } from '../src/core/facts/single-prepare.ts';
import { writeResponse } from '../src/core/persistence/service.ts';
import { getWriteRequestById } from '../src/core/persistence/journal.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';
import { operationsByName } from '../src/core/operations.ts';
import { makeContext } from '../src/cli/main.ts';
import { openAsPreviewFor } from '../src/cli/as-preview.ts';
import { withRequestIdentityMemo } from '../src/core/persistence/identity.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PUB = 'people/zqpub-example';
const OWNER_PAGE = `memory/members/${OWNER}`;
const GUEST_SRC = 'guests-example';
const GUEST_PAGE = 'notes/zqguest-example';
const HOST_PAGE = 'notes/zqhost-example';
const ROOT_MARK = 'zqcheckout-example';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-memory-replies-'));
const checkout = join(home, ROOT_MARK);

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Row = { claim: string; visibility: 'world' | 'private' };
const WHO = ['remote', 'as', 'local'] as const;
type Who = typeof WHO[number];
const rows = (...claims: Array<[string, 'world' | 'private']>): Row[] => claims.map(([claim, visibility]) => ({ claim, visibility }));
const factRow = (n: number, r: Row) => ({ rowNum: n, claim: r.claim, kind: 'fact', confidence: 1, visibility: r.visibility, notability: 'medium', active: true });
const page = (title: string, facts: Row[], extra = '') =>
  `---\ntype: person\ntitle: ${title}\n${extra}---\n# ${title}\n\nProfile of ${title}.\n\n## Facts\n\n${renderFactsTable(facts.map((r, i) => factRow(i + 1, r)) as never)}\n`;
const claimOf = (kind: string, who: Who) => `Zq${kind} ${who} claim`;
const trio = (kind: string, visibility: 'world' | 'private'): Row[] => WHO.map(who => ({ claim: claimOf(kind, who), visibility }));
const errorOf = (text: string) => ({ code: /"error":\s*"([a-z_]+)"/.exec(text)?.[1] ?? null, message: /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? null });

for (const kind of testBackends()) {
  describe(`--as memory and fact mutation replies (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    let broker: Caller;

    const scoped = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home }, async () => { __resetPrivateVisibilityCacheForTests(); return fn(); });
    const remote = (op: string, params: Record<string, unknown>) => scoped(async () => asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] })));
    const as = (op: string, params: Record<string, unknown>) => scoped(async () => asText(await asCliCall(engine, MEMBER, op, params)));
    const local = (op: string, params: Record<string, unknown>, implicit = false) => scoped(async () => asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default', ...(implicit ? { localSourceImplicit: true } : {}) })));
    /** The preview as the CLI runs it, with the whole refusal it prints (asCliCall keeps only the code and the message). */
    const asFull = (op: string, params: Record<string, unknown>) => scoped(async () => {
      const def = operationsByName[op]!;
      const p = { ...params };
      const preview = await openAsPreviewFor(engine, MEMBER, op, def);
      try {
        const ctx = preview.context(await makeContext(engine, p, def), p);
        return JSON.stringify(await preview.run(() => withRequestIdentityMemo(() => def.handler(ctx, p))));
      } catch (e: unknown) {
        const err = e as Record<string, unknown>;
        return JSON.stringify({ error: err.code, message: err.message, suggestion: err.suggestion, fix: err.fix, withdrawn: err.withdrawn, detail: err.detail });
      }
    });
    const call = (who: Who, op: string, params: Record<string, unknown>, full = false) => (who === 'remote' ? remote : who === 'as' ? (full ? asFull : as) : local)(op, params);
    const factId = async (claim: string) => Number((await engine.executeRaw<{ id: number | string }>(`SELECT id FROM facts WHERE fact = $1 ORDER BY id LIMIT 1`, [claim]))[0]?.id);
    const seed = async (slug: string, title: string, facts: Row[], extra = '') => {
      const out = await local('put_page', { slug, content: page(title, facts, extra) });
      expect(out).toContain('created_or_updated');
    };

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      mkdirSync(checkout, { recursive: true });
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const mint = async (name: string, binding: { member?: string; mayActFor?: string[] }, grant: string[]) => {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], sourceGrant: grant, takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, binding);
        return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, ...(binding.member ? { member: { id: binding.member, groups: [] } } : {}),
          sourceId: 'default', allowedSources: grant, hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      };
      bob = await mint('memory-replies-bob', { member: MEMBER }, ['default', GUEST_SRC]);
      await initGuestSource(engine, GUEST_SRC, []);
      const brokerToken = await mintLegacyToken(engine, { name: 'memory-replies-broker', scopes: ['read', 'write'], sourceGrant: [GUEST_SRC], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: brokerToken.id }, { mayActFor: [`member:${MEMBER}`] });
      await readsUnscopedOnPurpose(engine, brokerToken.id);
      await changeGuestWriters(engine, GUEST_SRC, { add: [`legacy_token:${brokerToken.id}`] });
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      broker = await provider.verifyAccessToken(brokerToken.token) as unknown as Caller;
      await engine.setConfig('access.serves', 'several');
    }), 180_000);
    afterAll(async () => { installFaultHook(undefined); resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('put_page: the placement notice of the trusted local CLI is not added to a --as preview or the member\'s key', async () => {
      const put = (who: Who) => call(who, 'put_page', { request_id: randomUUID(), slug: `notes/zqplace-${who}`, content: '---\ntype: note\ntitle: Placed\n---\n\nBody.' });
      // The local row names no source, as the CLI's put does (localSourceImplicit); the preview's context carries it too.
      const seen = { remote: (await put('remote')).includes('"placement"'), as: (await put('as')).includes('"placement"'),
        local: (await local('put_page', { request_id: randomUUID(), slug: 'notes/zqplace-local', content: '---\ntype: note\ntitle: Placed\n---\n\nBody.' }, true)).includes('"placement"') };
      expect(seen).toEqual({ remote: false, as: false, local: true });
    }, 120_000);

    test('forget_fact, committed: the local compiled-view warning is not added to a --as preview or the member\'s key', async () => {
      await seed(PUB, 'Zqpub Example', trio('stale', 'world'));
      const compiled = join(checkout, 'compiled-context.md');
      writeFileSync(compiled, 'compiled summary\n');
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const recorded = updateCompiledCoreRecord(compiled, { target: 'claude-code', source_id: 'default', revision: null, command: 'gbrain compile-context' });
        expect(recorded.ok).toBe(true);
      });
      // The member's own fact (private, on its member page): committed, and nothing is withdrawn from the world.
      expect(await remote('remember', { request_id: randomUUID(), fact: claimOf('stale', 'remote'), provenance: 'chat' })).toContain('"inserted"');
      const seen: Record<string, { committed: boolean; stale: boolean }> = {};
      for (const who of WHO) {
        const out = await call(who, 'forget_fact', { request_id: randomUUID(), id: who === 'remote' ? await factIdOnMemberPage(claimOf('stale', 'remote')) : await factId(claimOf('stale', who)) });
        seen[who] = { committed: out.includes('"committed"'), stale: out.includes('stale_compiled_views') };
      }
      expect(seen).toEqual({ remote: { committed: true, stale: false }, as: { committed: true, stale: false }, local: { committed: true, stale: true } });
    }, 120_000);

    const factIdOnMemberPage = async (claim: string) => Number((await engine.executeRaw<{ id: number | string }>(
      `SELECT id FROM facts WHERE fact = $1 AND source_markdown_slug = $2 ORDER BY id LIMIT 1`, [claim, `memory/members/${MEMBER}`]))[0]?.id);

    test('forget_fact of a fact the member cannot read (private, on a page the member reads): not found for --as as for the member\'s key, forgotten for the local caller', async () => {
      await seed('people/zqprivfacts-example', 'Zqpriv Example', trio('privforget', 'private'));
      const seen: Record<string, string | null> = {};
      for (const who of WHO) {
        const id = await factId(claimOf('privforget', who));
        const out = await call(who, 'forget_fact', { request_id: randomUUID(), id });
        seen[who] = errorOf(out).code ?? (out.includes('"committed"') ? 'committed' : 'other');
      }
      expect(seen).toEqual({ remote: 'fact_not_found', as: 'fact_not_found', local: 'committed' });
      const active = await engine.executeRaw<{ fact: string }>(`SELECT fact FROM facts WHERE fact LIKE 'Zqprivforget%' AND expired_at IS NULL ORDER BY fact`);
      expect(active.map(r => r.fact)).toEqual([claimOf('privforget', 'as'), claimOf('privforget', 'remote')]);
    }, 120_000);

    test('remember --replaces of a private fact the member cannot read: the same not-found for --as as for the member\'s key', async () => {
      await seed('people/zqprivrepl-example', 'Zqprivrepl Example', trio('privrepl', 'private'));
      const seen: Record<string, ReturnType<typeof errorOf>> = {};
      for (const who of WHO) {
        const out = await call(who, 'remember', { request_id: randomUUID(), fact: `Zqprivrepl ${who} newer claim`, provenance: 'chat', entity: 'people/zqprivrepl-example', visibility: 'private', replaces: String(await factId(claimOf('privrepl', who))) });
        seen[who] = errorOf(out);
        if (who === 'local') expect(out).toContain('superseded');
      }
      expect(seen.remote!.code).toBe('not_found');
      expect(seen.as!.code).toBe('not_found');
      expect(seen.as!.message).toContain('to replace');
      expect(seen.local).toEqual({ code: null, message: null });
    }, 120_000);

    test('remember --replaces of a private fact the member cannot read, with no visibility given: not found for --as as for the member\'s key, never saved as a private replacement', async () => {
      await seed('people/zqdefvis-example', 'Zqdefvis Example', trio('defvis', 'private'));
      const seen: Record<string, ReturnType<typeof errorOf>> = {};
      for (const who of WHO) {
        const out = await call(who, 'remember', { request_id: randomUUID(), fact: `Zqdefvis ${who} newer claim`, provenance: 'chat', entity: 'people/zqdefvis-example', replaces: String(await factId(claimOf('defvis', who))) });
        seen[who] = errorOf(out);
        if (who === 'local') expect(out).toContain('superseded');
      }
      expect({ remote: seen.remote!.code, as: seen.as!.code }).toEqual({ remote: 'not_found', as: 'not_found' });
      expect(seen.as!.message?.replace(/\d+/g, 'N')).toBe(seen.remote!.message?.replace(/\d+/g, 'N'));
      expect(seen.local).toEqual({ code: null, message: null });
      const saved = await engine.executeRaw<{ fact: string }>(`SELECT fact FROM facts WHERE fact LIKE 'Zqdefvis % newer claim' ORDER BY fact`);
      expect(saved.map(r => r.fact)).toEqual(['Zqdefvis local newer claim']);
    }, 120_000);

    test('remember --replaces of a fact on another member\'s page: not found for --as as for the member\'s key, and nothing is saved on that page', async () => {
      await seed(OWNER_PAGE, 'Owner member page', trio('otherpage', 'private'), `readable_by: [member:${OWNER}]\n`);
      const before = Number((await engine.executeRaw<{ n: number | string }>(`SELECT count(*) AS n FROM facts WHERE source_markdown_slug = $1`, [OWNER_PAGE]))[0]!.n);
      const seen: Record<string, ReturnType<typeof errorOf>> = {};
      for (const who of ['remote', 'as'] as const) {
        const out = await call(who, 'remember', { request_id: randomUUID(), fact: `Zqotherpage ${who} newer claim`, provenance: 'chat', replaces: String(await factId(claimOf('otherpage', who))) });
        seen[who] = errorOf(out);
      }
      expect(seen.remote!.code).toBe('not_found');
      const unnumbered = (e: ReturnType<typeof errorOf>) => ({ code: e.code, message: e.message?.replace(/#?\d+/g, 'N') });
      expect(unnumbered(seen.as!)).toEqual(unnumbered(seen.remote!));
      const after = Number((await engine.executeRaw<{ n: number | string }>(`SELECT count(*) AS n FROM facts WHERE source_markdown_slug = $1`, [OWNER_PAGE]))[0]!.n);
      expect(after).toBe(before);
    }, 120_000);

    test('a deferred withdrawn refusal stored with its detail: the reply to a --as preview carries no `withdrawn`, as the member\'s key gets none; the local caller keeps it', async () => {
      await seed('people/zqwithdrawn-example', 'Zqwithdrawn Example', trio('withdrawn', 'world'));
      const seen: Record<string, { refused: boolean; detail: boolean; hookRan: boolean }> = {};
      for (const who of WHO) {
        const claim = claimOf('withdrawn', who);
        const seedId = await factId(claim);
        let armed = true;
        let hookRan = false;
        // The claim is forgotten after the write was admitted and before it is prepared: only the preparation refuses it.
        installFaultHook(async (point, detail) => {
          if (!armed || point !== 'consumer:preparing' || detail.operation !== 'remember') return;
          armed = false;
          hookRan = true;
          await recordFactWithdrawal(engine, seedId, 'default');
        });
        // A member credential shares a fact with share: true (visibility "world" is refused up front), so the member's key
        // writes the same world claim the withdrawal covers; without it the member's fact is private and is never refused.
        const out = await call(who, 'remember', { request_id: randomUUID(), fact: claim, provenance: 'chat', entity: 'people/zqwithdrawn-example', ...(who === 'remote' ? { share: true } : { visibility: 'world' }) }, true).finally(() => installFaultHook(undefined));
        // Refused means the withdrawal refusal itself: the invalid_params error carrying the fact_withdrawn message, not a
        // reply that merely mentions the word (the page name of the fixture contains it) and not a successful write.
        const { code, message } = errorOf(out);
        seen[who] = { refused: code === 'invalid_params' && message?.startsWith('fact_withdrawn:') === true && !out.includes('"inserted"'), detail: /"withdrawn":\s*\{/.test(out), hookRan };
      }
      expect({ remote: seen.remote!.hookRan, as: seen.as!.hookRan, local: seen.local!.hookRan }).toEqual({ remote: true, as: true, local: true });
      expect({ remote: seen.remote!.refused, as: seen.as!.refused, local: seen.local!.refused }).toEqual({ remote: true, as: true, local: true });
      expect(seen.remote!.detail).toBe(false);
      expect(seen.as!.detail).toBe(false);
      expect(seen.local!.detail).toBe(true);
    }, 120_000);

    test('the unbound-source refusal of a fact names no checkout path of the brain host to a --as preview, as to the member\'s key', async () => {
      await seed('people/zqunbound-example', 'Zqunbound Example', rows(['Zqunbound seed claim', 'world']));
      await engine.setConfig('sync.repo_path', checkout);
      await engine.setConfig('persistence.database_only_sources', JSON.stringify(['default']));
      try {
        const outs: Record<string, string> = {};
        for (const who of WHO) outs[who] = await call(who, 'remember', { request_id: randomUUID(), fact: `Zqunbound ${who} claim`, provenance: 'chat', entity: 'people/zqunbound-example', ...(who === 'remote' ? {} : { visibility: 'world' }) }, true);
        expect(outs.local!).toContain('no canonical owner');
        expect(outs.local!.includes(ROOT_MARK)).toBe(true);
        expect(outs.remote!).toContain('no canonical owner');
        expect(outs.remote!.includes(ROOT_MARK)).toBe(false);
        expect(outs.as!).toContain('no canonical owner');
        expect(outs.as!.includes(ROOT_MARK)).toBe(false);
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key IN ('sync.repo_path', 'persistence.database_only_sources')`);
      }
    }, 120_000);

    test('a guest note\'s writer is stamped only for the owner: a --as preview of another member gets the stamp without it, as the member\'s key does', async () => {
      const content = ['---', 'type: note', 'title: Guest note', `readable_by: [${OWNER}, ${MEMBER}]`, 'guest_group: team-a', 'guest_sender: "Carol Example"', 'saved_at: 2026-11-13T10:00:00Z', '---', '# Guest note', '', 'Carol says the offsite moved to Friday.'].join('\n');
      const put = await dispatchToolCall(engine, 'put_page', { slug: GUEST_PAGE, content }, { remote: true, transport: 'http', auth: broker, sourceId: GUEST_SRC,
        takesHoldersAllowList: ['world'], onBehalfOf: { header: MEMBER }, guest: { requestMeta: { guest: { sender_label: 'Carol Example', group: 'team-a' } } } } as never);
      expect(asText(put)).not.toContain('"error"');
      await local('put_page', { slug: HOST_PAGE, content: `---\ntype: note\ntitle: Host\nref:\n  source_id: ${GUEST_SRC}\n  slug: ${GUEST_PAGE}\n---\n# Host\n\nThe host plans the review.\n` });
      const stamped = (t: string) => /"origin":\s*"guest"/.test(t);
      const writerOf = (t: string) => /"writer":\s*"([^"]+)"/.exec(t)?.[1] ?? null;
      const outs = { remote: await remote('get_page', { slug: GUEST_PAGE, source_id: GUEST_SRC }), as: await as('get_page', { slug: GUEST_PAGE, source_id: GUEST_SRC }), local: await local('get_page', { slug: GUEST_PAGE, source_id: GUEST_SRC }) };
      expect({ remote: stamped(outs.remote), as: stamped(outs.as), local: stamped(outs.local) }).toEqual({ remote: true, as: true, local: true });
      expect({ remote: writerOf(outs.remote), as: writerOf(outs.as) }).toEqual({ remote: null, as: null });
      expect(writerOf(outs.local)).not.toBeNull();
    }, 120_000);

    test('a refusal of a withdrawn claim names what was withdrawn only to the trusted local caller: not inside a --as preview, as the member\'s key gets none', async () => {
      await seed('people/zqrefusal-example', 'Zqrefusal Example', [{ claim: 'Zqrefusal seed claim', visibility: 'world' }]);
      await local('forget_fact', { request_id: randomUUID(), id: await factId('Zqrefusal seed claim') });
      const intent = { fact: 'Zqrefusal seed claim', kind: 'fact' as const, visibility: 'world' as const, entity_slug: 'people/zqrefusal-example' };
      const detail = async (opts: { remote?: boolean }) => (await factWithdrawnRefusal(engine, 'default', intent, { excludePrivate: false, ...opts })).withdrawn;
      const preview = await withCallerAccess({ applyRemoteReadPolicy: true }, () => detail({ remote: false }));
      expect({ remote: await detail({ remote: true }), as: preview }).toEqual({ remote: undefined, as: undefined });
      expect((await detail({ remote: false }))?.visibility).toBe('world');
    }, 120_000);

    test('a committed write that normalized a fence names no file of the brain host to a --as preview, as the member\'s key is told none; the local caller keeps them', async () => {
      await seed('people/zqfence-example', 'Zqfence Example', [{ claim: 'Zqfence seed claim', visibility: 'world' }]);
      await local('forget_fact', { request_id: randomUUID(), id: await factId('Zqfence seed claim') });
      const [last] = await engine.executeRaw<{ id: string }>(`SELECT id::text AS id FROM persistence_requests WHERE state = 'committed' ORDER BY sequence DESC LIMIT 1`);
      const stored = (await getWriteRequestById(engine, last!.id))!;
      const report = { count: 1, by_class: { kind_map: 1 }, sample_paths: ['people/zqfence-example.md'], common_prefix: 'people' };
      // A remote writer's report is stored without the paths (fence-repair/report.ts); the local writer's carries them.
      const row = (remote: boolean) => ({ ...stored, authority: { ...stored.authority!, remote }, outcome: { ...(stored.outcome ?? {}), fences_normalized: remote ? { count: 1, by_class: { kind_map: 1 } } : report } });
      const pathsIn = (out: Record<string, unknown>) => JSON.stringify(out).includes('people/zqfence-example.md');
      const preview = withCallerAccess({ applyRemoteReadPolicy: true }, () => writeResponse(row(false) as never));
      expect({ remote: pathsIn(writeResponse(row(true) as never)), as: pathsIn(preview), local: pathsIn(writeResponse(row(false) as never)) }).toEqual({ remote: false, as: false, local: true });
    }, 120_000);
  });
}
