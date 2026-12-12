/**
 * context_pack's always-loaded core block reads the session's sources (`default` plus the home source) narrowed to the
 * caller's grant. A local `--as <member>` preview has no grant (ctx.auth unset), so the narrowing was skipped and the
 * block packed a core page of `default` even where `default` is another member's personal source, which the member's
 * own key never reads. It now narrows to the member's floor (the federated sources the preview keeps).
 * Controls: the member's remote key (grant: team) packs no `default` core page; the trusted local caller packs both.
 * The personal source binding is written with SQL, so this covers the PGLite and Postgres arms.
 *
 * Two more repros of the same narrowing. (a) A remote caller with no source list (a floor token with its source grant omitted,
 * or a stdio server bound to a member) has no grant to narrow by, yet its floor read already moved its source off a personal
 * source bound to someone else, so the core block packed that member's `default` core page; it now drops it, as the preview
 * does. (b) With `default` shared (nobody's personal source) and the caller's source set outside the floor
 * (GBRAIN_SOURCE, a .gbrain-source file, or a source that is not federated), a --as preview of the member or of the owner
 * dropped `default`'s core page where the remote key and the trusted local caller keep it; it now keeps it.
 *
 * Third repro (carol owns `default`). A remote call that reads as someone other than its credential's own member, or as nobody,
 * has no single member the core block can narrow by: an on_behalf_of naming several members, a guest, or a group (identity
 * empty or a group), a non-owner key (or a shared one) acting for the owner, and a shared credential whose x-qm-actor names the
 * owner. The block read the audience's identity, found no member (or the owner, who is exempt), kept both sources and packed
 * carol's `default` core page. It now narrows to the member that read is judged as (nobody: every personal source is hidden),
 * and the owner exemption is the credential's own, never one an audience or an attested actor names.
 *
 * Gemini round 8 G6: a bound key acting for its own member read as that member twice (once as the audience, once as the key's
 * bound member), so the source owners were read twice for one answer; it reads them once.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { CORE_CONFIG_KEYS } from '../src/core/core-memory.ts';
import { __resetPrivateVisibilityCacheForTests, currentCallerAccess, OWNER_MEMBER_KEY, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { isRemoteCaller, withRemoteCaller } from '../src/core/remote-caller.ts';
import { coreAllowedSources } from '../src/core/ops/core-sources.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';
import { withEnv } from './helpers/with-env.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const TEAM = 'team-example';
const PERSON = 'people/zqpack-team-person';
const DEFAULT_CORE = 'zqcoredefaultrule';
const TEAM_CORE = 'zqcoreteamrule';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Out = { isError?: boolean; content: Array<{ text: string }> };
const text = (out: Out): string => out.content.map(c => c.text).join('\n');

for (const kind of testBackends()) {
  describe(`--as context_pack core block sources (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [TEAM]);
      for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      await engine.setConfig(CORE_CONFIG_KEYS.enabled, 'true');
      await bindMemberSource(engine, OTHER, 'default');
      await engine.putPage('notes/zq-core-default', { type: 'note', title: 'Core default', compiled_truth: `Standing rule ${DEFAULT_CORE}.`, frontmatter: { always_load: true } } as never, { sourceId: 'default' });
      await engine.putPage('notes/zq-core-team', { type: 'note', title: 'Core team', compiled_truth: `Standing rule ${TEAM_CORE}.`, frontmatter: { always_load: true } } as never, { sourceId: TEAM });
      await engine.putPage(PERSON, { type: 'person', title: 'Zqpack Team Person', compiled_truth: 'A teammate.', timeline: '' }, { sourceId: TEAM });
      const minted = await mintLegacyToken(engine, { name: 'pack-core-token', scopes: ['read'], sourceGrant: [TEAM], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'pack-core-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: TEAM, allowedSources: [TEAM], hasSourceGrant: true, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    const params = { entities: [PERSON] };
    /** Which core pages a pack carries. Only a successful pack reads: the reply must hold the entity's card, so an error, a refusal or an empty reply never reads as "no core page". */
    const view = (t: string) => {
      expect(t).toContain(`"slug":"${PERSON}"`);
      return { defaultCore: t.includes(DEFAULT_CORE), teamCore: t.includes(TEAM_CORE) };
    };

    test('a --as preview packs no core page of a source another member owns, as the member\'s key does not', async () => {
      const remote = text(await dispatchToolCall(engine, 'context_pack', { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: TEAM, takesHoldersAllowList: ['world'] }) as Out);
      const preview = await openAsPreview(engine, MEMBER, 'context_pack', true);
      const p = { ...params };
      const as = text(await preview.run(() => dispatchToolCall(engine, 'context_pack', p,
        preview.context({ remote: false, sourceId: 'default', localFederatedSourceIds: ['default', TEAM] }, p) as never)) as Out);
      const local = text(await dispatchToolCall(engine, 'context_pack', { ...params }, { remote: false, sourceId: 'default', localFederatedSourceIds: ['default', TEAM] }) as Out);
      expect({ remote: view(remote), as: view(as), local: view(local) }).toEqual({
        remote: { defaultCore: false, teamCore: true },
        as: { defaultCore: false, teamCore: true },
        local: { defaultCore: true, teamCore: false },
      });
    }, 60_000);

    const text2 = (out: unknown) => asText(out);
    const floorToken = async (name: string, member: string): Promise<Caller> => {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] }, sourceId: 'default', scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    };
    const floor = { sourceId: 'default', localFederatedSourceIds: ['default', TEAM] };
    const remoteFloor = (auth: Caller) => dispatchToolCall(engine, 'context_pack', { ...params }, { remote: true, transport: 'http', auth, ...floor, takesHoldersAllowList: ['world'] } as never);
    const stdio = (member: string) => dispatchToolCall(engine, 'context_pack', { ...params }, { remote: true, transport: 'stdio', stdioMember: member, ...floor, takesHoldersAllowList: ['world'] } as never);

    test('(a) a remote caller with no source list, and a stdio server bound to the member, pack no core page of a source another member owns', async () => {
      const seen = {
        floorToken: view(text2(await remoteFloor(await floorToken('pack-core-floor', MEMBER)))),
        stdioMember: view(text2(await stdio(MEMBER))),
        stdioOwner: view(text2(await stdio(OWNER))),
        local: view(text2(await dispatchToolCall(engine, 'context_pack', { ...params }, { remote: false, ...floor }))),
      };
      expect(seen).toEqual({
        floorToken: { defaultCore: false, teamCore: true },
        stdioMember: { defaultCore: false, teamCore: true },
        stdioOwner: { defaultCore: true, teamCore: false },
        local: { defaultCore: true, teamCore: false },
      });
    }, 60_000);

    describe('a remote call that reads as an audience, a group, a guest or an attested person', () => {
      const GROUP = 'team-a';
      const DAVE = 'dave-example';
      const ids: Record<string, string> = {};
      const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const mint = async (name: string, binding: { member?: string; mayActFor?: string[]; attestActor?: string; attestOps?: string[] }) => {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'] });
        ids[name] = minted.token;
        if (Object.keys(binding).length) await bindCredential(engine, { kind: 'token', id: minted.id }, binding);
        if (!binding.member) await readsUnscopedOnPurpose(engine, minted.id);
      };
      beforeAll(async () => {
        await addMember(engine, DAVE);
        await addGroup(engine, GROUP, [MEMBER]);
        await mint('shared', { mayActFor: ['*'] });
        await mint('bob-key', { member: MEMBER, mayActFor: ['*'] });
        await mint('owner-key', { member: OWNER, mayActFor: ['*'] });
        await mint('carol-key', { member: OTHER, mayActFor: ['*'] });
        await mint('attest', { attestActor: 'qm', attestOps: ['context_pack'] });
        for (const [member, id] of [[OWNER, 'U0OWNER'], [MEMBER, 'U0BOB'], [OTHER, 'U0CAROL']] as const) await linkMember(engine, member, 'qm', id);
      }, 120_000);

      const verify = async (key: string) => await provider().verifyAccessToken(ids[key]!) as unknown as AuthInfo;
      const packAs = async (key: string, ch: { obo?: string; actor?: string } = {}) => view(text2(await dispatchToolCall(engine, 'context_pack', { ...params },
        { remote: true, transport: 'http', auth: await verify(key), ...floor, takesHoldersAllowList: ['world'],
          ...(ch.obo ? { onBehalfOf: { header: ch.obo } } : {}), ...(ch.actor ? { actor: { header: ch.actor } } : {}) } as never)));
      const kept = { defaultCore: true, teamCore: expect.anything() };
      const dropped = { defaultCore: false, teamCore: expect.anything() };

      test('control: carol\'s own key, and an audience of just carol, read her default core page', async () => {
        expect(await packAs('carol-key')).toMatchObject(kept);
        expect(await packAs('shared', { obo: `member:${OTHER}` })).toMatchObject(kept);
      }, 60_000);

      // Carbon round 7 K1: an audience never widens the credential's own floor. bob's key reads no personal source of carol's
      // (dispatch narrows its grant by the key's bound member, memberFloorScope), so acting for carol must not pack hers.
      // This was pinned as `kept`, which was the bug.
      test('bob\'s key acting for carol packs no core page of carol\'s personal source (the key\'s own floor still applies)', async () => {
        expect(await packAs('bob-key', { obo: `member:${OTHER}` })).toMatchObject(dropped);
      }, 60_000);

      test('with the owner owning default, bob\'s key acting for the owner packs no core page of the owner\'s personal source; the owner\'s key does', async () => {
        await engine.executeRaw(`DELETE FROM access_member_sources WHERE source_id = 'default'`);
        __resetPrivateVisibilityCacheForTests();
        try {
          await bindMemberSource(engine, OWNER, 'default');
          __resetPrivateVisibilityCacheForTests();
          expect({ bob: await packAs('bob-key', { obo: `member:${OWNER}` }), owner: await packAs('owner-key', { obo: `member:${OWNER}` }), ownerKey: await packAs('owner-key') })
            .toMatchObject({ bob: dropped, owner: kept, ownerKey: kept });
        } finally {
          await engine.executeRaw(`DELETE FROM access_member_sources WHERE source_id = 'default'`);
          await bindMemberSource(engine, OTHER, 'default');
          __resetPrivateVisibilityCacheForTests();
        }
      }, 60_000);

      for (const [label, obo] of [
        ['several members', `member:${MEMBER},member:${DAVE}`],
        ['a guest', 'guest'],
        ['a group', `group:${GROUP}`],
      ] as const) {
        for (const key of ['bob-key', 'shared', 'owner-key']) {
          test(`on_behalf_of ${label} (${key}) packs no core page of another member's personal source`, async () => {
            expect(await packAs(key, { obo })).toMatchObject(dropped);
          }, 60_000);
        }
      }

      test('a non-owner key, and a shared key, acting for the owner pack no core page of carol\'s personal source', async () => {
        expect({ bob: await packAs('bob-key', { obo: `member:${OWNER}` }), shared: await packAs('shared', { obo: `member:${OWNER}` }) })
          .toMatchObject({ bob: dropped, shared: dropped });
      }, 60_000);

      test('a shared credential whose x-qm-actor names the owner packs no core page of carol\'s personal source; bob and carol read as themselves', async () => {
        expect({ owner: await packAs('attest', { actor: 'U0OWNER' }), bob: await packAs('attest', { actor: 'U0BOB' }), carol: await packAs('attest', { actor: 'U0CAROL' }) })
          .toMatchObject({ owner: dropped, bob: dropped, carol: kept });
      }, 60_000);

      test('an attested actor naming the owner narrows the core block with no owner exemption (the dispatch also narrows the grant first, so this reads the block itself)', async () => {
        const ctx = { engine, remote: true, transport: 'http' } as never;
        const as = (member: string) => withCallerAccess({ identity: [`member:${member}`], audience: [`member:${member}`], actor: { system: 'qm', external_id: 'U0X', member } },
          () => coreAllowedSources(ctx, false, 'default'));
        expect({ owner: await as(OWNER), bob: await as(MEMBER), carol: await as(OTHER) }).toEqual({ owner: [], bob: [], carol: null });
      }, 60_000);

      // Neon round 7 N6: the owner lookup that exempts the owner's own key is read as the dispatch preamble reads a floor
      // (outside the caller record, not remote-marked), like the bound member and the source owners next to it.
      test('the owner lookup runs outside the caller record and the remote mark', async () => {
        const seen: Array<{ identity: number; remote: boolean }> = [];
        const spy = new Proxy(engine, { get: (t, prop) => {
          const v = Reflect.get(t, prop, t) as unknown;
          if (prop === 'getConfig') return async (key: string) => { if (key === OWNER_MEMBER_KEY) seen.push({ identity: currentCallerAccess().identity.length, remote: isRemoteCaller() }); return (v as (k: string) => Promise<unknown>).call(t, key); };
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        } }) as BrainEngine;
        const ctx = { engine: spy, remote: true, transport: 'http', auth: await verify('bob-key') } as never;
        const out = await withRemoteCaller(true, () => withCallerAccess({ identity: [`member:${MEMBER}`] }, () => coreAllowedSources(ctx, false, 'default')));
        expect({ out, seen }).toEqual({ out: [], seen: [{ identity: 0, remote: false }] });
      }, 60_000);

      // Gemini round 8 G6: a bound key acting for its own member reads as that member once, not twice (the audience's member and
      // the key's bound member are the same one), so the source owners are read once; the block is unchanged.
      test('a bound key acting for its own member reads the source owners once, and the block is unchanged', async () => {
        let reads = 0;
        const spy = new Proxy(engine, { get: (t, prop) => {
          const v = Reflect.get(t, prop, t) as unknown;
          if (prop === 'readSharedSourceRows') return async () => { reads++; return (v as () => Promise<unknown>).call(t); };
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        } }) as BrainEngine;
        const ctx = { engine: spy, remote: true, transport: 'http', auth: await verify('bob-key') } as never;
        const out = await withCallerAccess({ identity: [`member:${MEMBER}`], audience: [`member:${MEMBER}`] }, () => coreAllowedSources(ctx, false, 'default'));
        expect({ out, reads, pack: await packAs('bob-key', { obo: `member:${MEMBER}` }) }).toEqual({ out: [], reads: 1, pack: { defaultCore: false, teamCore: expect.anything() } });
      }, 60_000);

      test('guards: the owner\'s key, an audience of the owner on the owner\'s own key, --as <owner> and the trusted local caller keep the core page; --as <member> and a bound floor key drop it', async () => {
        expect({
          ownerKey: await packAs('owner-key'),
          ownerKeyForOwner: await packAs('owner-key', { obo: `member:${OWNER}` }),
          bobKey: await packAs('bob-key'),
          asOwner: view(text2(await asCliCall(engine, OWNER, 'context_pack', { ...params }))),
          asBob: view(text2(await asCliCall(engine, MEMBER, 'context_pack', { ...params }))),
          local: view(text2(await dispatchToolCall(engine, 'context_pack', { ...params }, { remote: false, ...floor }))),
        }).toMatchObject({ ownerKey: kept, ownerKeyForOwner: kept, bobKey: dropped, asOwner: kept, asBob: dropped, local: kept });
      }, 60_000);
    });

    describe('(b) default shared, the caller\'s source set outside the floor', () => {
      const dirs: string[] = [];
      afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
      const pick: Array<[string, () => Promise<void>, () => Promise<void>, Record<string, string | undefined>, string?]> = [
        ['GBRAIN_SOURCE', async () => {}, async () => {}, { GBRAIN_SOURCE: TEAM }],
        ['.gbrain-source', async () => {}, async () => {}, { GBRAIN_SOURCE: undefined }, 'dotfile'],
        ['a source that is not federated', async () => { await engine.executeRaw(`UPDATE sources SET config = '{"federated": false}'::jsonb WHERE id = $1`, [TEAM]); },
          async () => { await engine.executeRaw(`UPDATE sources SET config = '{"federated": true}'::jsonb WHERE id = $1`, [TEAM]); }, { GBRAIN_SOURCE: TEAM }],
      ];
      for (const [label, arrange, restore, env, dotfile] of pick) {
        test(`${label}: --as <member> and --as <owner> keep default's core page, as the remote key and the local CLI do`, async () => {
          await engine.executeRaw(`DELETE FROM access_member_sources WHERE source_id = 'default'`);
          __resetPrivateVisibilityCacheForTests();
          const cwd = process.cwd();
          let dir: string | undefined;
          try {
            await arrange();
            if (dotfile) { dir = mkdtempSync(join(tmpdir(), 'gbrain-core-dot-')); dirs.push(dir); writeFileSync(join(dir, '.gbrain-source'), `${TEAM}\n`); process.chdir(dir); }
            const as = (member: string) => withEnv(env, async () => view(text2(await asCliCall(engine, member, 'context_pack', { ...params }))));
            const seen = {
              asMember: await as(MEMBER),
              asOwner: await as(OWNER),
              remote: view(text2(await dispatchToolCall(engine, 'context_pack', { ...params }, { remote: true, transport: 'http', auth: await floorToken(`pack-core-b-${label}`, MEMBER), sourceId: TEAM, takesHoldersAllowList: ['world'] } as never))),
              local: view(text2(await dispatchToolCall(engine, 'context_pack', { ...params }, { remote: false, sourceId: TEAM }))),
            };
            const both = { defaultCore: true, teamCore: true };
            expect(seen).toEqual({ asMember: both, asOwner: both, remote: both, local: both });
          } finally {
            process.chdir(cwd);
            await restore();
            await bindMemberSource(engine, OTHER, 'default');
            __resetPrivateVisibilityCacheForTests();
          }
        }, 60_000);
      }
    });
  });
}
