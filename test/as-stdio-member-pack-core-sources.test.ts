/**
 * context_pack's always-loaded core block reads the session's sources (`default` plus the home source), narrowed to the
 * caller's grant. A remote caller with no source list (a stdio server bound to a member with --stdio-member, or a token with
 * no grant) has no grant to narrow by, so `default` stayed in the block even where `default` is another member's personal
 * source, which that caller's own floor read drops everywhere else (memberFloorScope). The block now drops the same
 * personal sources from the floor it reads, and keeps `default` where nobody owns it.
 *
 * Controls: a member with a granted source list (unchanged), the owner's stdio server (owner keeps the floor),
 * the trusted local CLI, and the same stdio member when `default` is nobody's personal source (default core kept).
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

import { CORE_CONFIG_KEYS } from '../src/core/core-memory.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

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
  describe(`stdio member context_pack core block sources (${kind})`, () => {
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
    const floor = { sourceId: 'default', localFederatedSourceIds: ['default', TEAM] };
    const stdio = (member: string) => dispatchToolCall(engine, 'context_pack', { ...params }, { remote: true, transport: 'stdio', stdioMember: member, ...floor, takesHoldersAllowList: ['world'] } as never);

    test('a stdio server bound to a member packs no core page of a source another member owns', async () => {
      const seen = {
        member: view(text(await stdio(MEMBER) as Out)),
        owner: view(text(await stdio(OWNER) as Out)),
        local: view(text(await dispatchToolCall(engine, 'context_pack', { ...params }, { remote: false, ...floor }) as Out)),
        granted: view(text(await dispatchToolCall(engine, 'context_pack', { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: TEAM, takesHoldersAllowList: ['world'] }) as Out)),
      };
      expect(seen).toEqual({
        member: { defaultCore: false, teamCore: true },
        owner: { defaultCore: true, teamCore: false },
        local: { defaultCore: true, teamCore: false },
        granted: { defaultCore: false, teamCore: true },
      });
    }, 60_000);

    test('a token with no source grant never reads default core of another member either', async () => {
      const minted = await mintLegacyToken(engine, { name: 'pack-core-nogrant', scopes: ['read'], sourceGrant: [], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      const noGrant = { token: '', clientId: 'pack-core-nogrant', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: [], hasSourceGrant: false, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 };
      const out = await dispatchToolCall(engine, 'context_pack', { ...params }, { remote: true, transport: 'http', auth: noGrant as never, ...floor, takesHoldersAllowList: ['world'] } as never) as Out;
      expect(text(out).includes(DEFAULT_CORE)).toBe(false);
    }, 60_000);

    test('when nobody owns default, the stdio member keeps its core page', async () => {
      await engine.executeRaw(`DELETE FROM access_member_sources WHERE source_id = 'default'`);
      __resetPrivateVisibilityCacheForTests();
      try { expect(view(text(await stdio(MEMBER) as Out)).defaultCore).toBe(true); }
      finally { await bindMemberSource(engine, OTHER, 'default'); __resetPrivateVisibilityCacheForTests(); }
    }, 60_000);
  });
}
