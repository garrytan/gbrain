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
import { CORE_CONFIG_KEYS } from '../src/core/core-memory.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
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
    const view = (t: string) => ({ defaultCore: t.includes(DEFAULT_CORE), teamCore: t.includes(TEAM_CORE) });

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
