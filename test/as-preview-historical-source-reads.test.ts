/**
 * Two reads that decided on the bare `remote` flag, which a local `--as <member>` preview runs with false:
 *  - an as_of read that cannot rebuild a missing edition names the file's Git history to read. The trusted local
 *    caller is given the command with the host checkout path in it; a --as preview was given that path too, though the
 *    member's own key is told the command without it (the user or host operator runs it inside the checkout);
 *  - an entity or context_pack lookup spanning `__all__` walked every live source for the trusted local caller, which a
 *    --as preview also did when the op did not floor its reads, so it walked a source another member owns.
 * Under --as each now answers as the member's own key does. Controls on every row: the remote member's key, a remote
 * caller with no source grant, an owner preview and the trusted local caller (no --as) read as before.
 * Personal source bindings are written with the access helpers and the checkout path with SQL, so this covers the
 * PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { entitySources } from '../src/core/verbs/entity-source.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const TEAM = 'team-example';
const HIDDEN_SOURCE = 'dm-carol-example';
const HOST_PATH = '/srv/brain-as-example';
const SLUG = 'policies/as-recovery-example';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Out = { isError?: boolean; content: Array<{ text: string }> };

for (const kind of testBackends()) {
  describe(`--as historical source reads (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    let ungranted: Caller;

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      for (const id of [TEAM, HIDDEN_SOURCE]) {
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [id]);
      }
      for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      await bindMemberSource(engine, OTHER, HIDDEN_SOURCE);
      const page = ['---', 'title: Recovery policy', 'type: note', "valid_from: '2026-03-01'", '---', '', 'Imported edition.', ''].join('\n');
      await importFromContent(engine, SLUG, page, { sourcePath: `${SLUG}.md`, noEmbed: true });
      await engine.executeRaw('UPDATE sources SET local_path = $1 WHERE id = $2', [HOST_PATH, 'default']);
      const grant = async (name: string, sourceGrant?: string[]): Promise<Caller> => {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read'], ...(sourceGrant ? { sourceGrant } : {}), takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
        return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] }, sourceId: 'default',
          ...(sourceGrant ? { allowedSources: sourceGrant, hasSourceGrant: true } : { hasSourceGrant: false }), scopes: ['read'], readsUnscoped: false,
          createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      };
      bob = await grant('r19-hist-token', ['default', TEAM]);
      ungranted = await grant('r19-hist-ungranted-token');
    }, 180_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    const fixOf = (text: string): Record<string, unknown> => {
      const found = (JSON.parse(text) as { fix?: Record<string, unknown> }).fix;
      return found ?? {};
    };
    const asOf = { slug: SLUG, as_of: '2026-01-01', source_id: 'default' };
    const remote = async (auth: Caller) => (await dispatchToolCall(engine, 'get_page', { ...asOf }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }) as Out).content.map(c => c.text).join('\n');
    const local = async () => (await dispatchToolCall(engine, 'get_page', { ...asOf }, { remote: false, sourceId: 'default' }) as Out).content.map(c => c.text).join('\n');
    const viaAs = async (member: string) => JSON.stringify(await asCliCall(engine, member, 'get_page', { ...asOf }));

    test('as_of recovery: a --as preview is not given the host checkout path, as the member\'s key is not', async () => {
      const seen = {
        remote: fixOf(await remote(bob)).argv, ungranted: fixOf(await remote(ungranted)).argv,
        as: fixOf(await viaAs(MEMBER)).argv,
        local: fixOf(await local()).argv,
      };
      const relative = ['git', 'log', '--follow', '-p', '--', `${SLUG}.md`];
      expect(seen).toEqual({ remote: relative, ungranted: relative, as: relative, local: ['git', '-C', HOST_PATH, 'log', '--follow', '-p', '--', `${SLUG}.md`] });
      expect(await viaAs(MEMBER)).not.toContain(HOST_PATH);
      expect(await viaAs(OWNER)).not.toContain(HOST_PATH);
    });

    const walk = (ctx: Partial<OperationContext>) => entitySources({ engine, sourceId: '__all__', dryRun: false, config: { engine: kind } as never, logger: { info() {}, warn() {}, error() {} } as never, ...ctx } as OperationContext, {}, 'entity');
    const asWalk = async (member: string) => {
      const preview = await openAsPreview(engine, member, 'entity', true, false);
      return preview.run(() => walk(preview.context({ remote: false, sourceId: '__all__' } as never)));
    };

    test('entity __all__ walk: a --as preview walks no source another member owns', async () => {
      const sorted = async (p: Promise<{ sources: string[] }>) => [...(await p).sources].sort();
      const all = ['default', HIDDEN_SOURCE, TEAM].sort();
      expect({
        remote: await sorted(walk({ remote: true, auth: bob, sourceId: 'default' })),
        ungranted: await sorted(walk({ remote: true, auth: ungranted, sourceId: '__all__' })),
        as: await sorted(asWalk(MEMBER)),
        asOwner: await sorted(asWalk(OWNER)),
        local: await sorted(walk({ remote: false })),
      }).toEqual({ remote: ['default', TEAM].sort(), ungranted: ['__all__'], as: ['default', TEAM].sort(), asOwner: all, local: all });
    });
  });
}
