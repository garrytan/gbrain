/**
 * context_pack's always-loaded core block reads the session's sources (`default` plus the home source) narrowed to the
 * caller's grant. A local `--as <member>` preview has no grant (ctx.auth unset), so the narrowing was skipped and the
 * block packed a core page of `default` even where `default` is another member's personal source, which the member's
 * own key never reads. It now narrows to the member's floor (the federated sources the preview keeps).
 * Controls: the member's remote key (grant: team) packs no `default` core page; the trusted local caller packs both.
 * The personal source binding is written with SQL, so this covers the PGLite and Postgres arms.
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
  });
}
