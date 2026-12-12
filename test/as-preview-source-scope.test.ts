/**
 * A local `--as <member>` preview runs with `remote` false and the member's read policy. Reads that scope by the bare
 * `remote` flag took the trusted all-sources shape under it, so the preview showed a source another member owns, the
 * pages and links in it, and what its pages do to counts. These reads now scope under --as as for the member's own key.
 * The control on every row: the remote member's key reads only its granted sources, and the trusted local caller
 * (no --as) still reads the whole brain.
 *
 * Seams: a second shared source (team) the member reads, and a personal source bound to carol-example, which bob-example
 * never reads. Personal source bindings are written with SQL, so this covers the PGLite and Postgres arms.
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
import { linkEntityIdentity } from '../src/core/entity-identity.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const TEAM = 'team-example';
const HIDDEN_SOURCE = 'dm-carol-example';
const ALICE = 'people/alice-scope-example';
const LONELY = 'people/lonely-scope-example';
const SECRET = 'people/carol-scope-secret';
const TEAMMATE = 'people/team-scope-example';
const PRIVATE_PAGE = 'people/private-scope-example';
const TWIN = 'people/twin-scope-example';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Out = { isError?: boolean; content: Array<{ text: string }> };
const text = (out: Out): string => out.content.map(c => c.text).join('\n');

/** `federated`: the member's floor spans default and team; `scalar`: it is the default source alone. */
const FLOORS = {
  federated: { grant: ['default', TEAM], local: ['default', TEAM, HIDDEN_SOURCE] },
  scalar: { grant: ['default'], local: undefined },
} as const;
type Floor = keyof typeof FLOORS;

for (const kind of testBackends()) {
  describe(`--as source scope (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const bob: Record<string, Caller> = {};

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
      const put = (slug: string, title: string, sourceId: string) => engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} keeps a ledger.`, timeline: '' }, { sourceId });
      await put(ALICE, 'Alice Scope Example', 'default');
      await put(LONELY, 'Lonely Scope Example', 'default');
      await put(TEAMMATE, 'Team Scope Example', TEAM);
      await put(SECRET, 'Carol Scope Secret', HIDDEN_SOURCE);
      await engine.putPage(PRIVATE_PAGE, { type: 'person', title: 'Private Scope Example', compiled_truth: 'Kept private.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
      await put(TWIN, 'Twin Scope Example', 'default');
      await put(TWIN, 'Twin Scope Example', HIDDEN_SOURCE);
      const link = (from: string, fromSource: string, to: string, toSource: string, type: string) =>
        engine.addLink(from, to, '', type, 'manual', undefined, undefined, { fromSourceId: fromSource, toSourceId: toSource });
      await link(ALICE, 'default', SECRET, HIDDEN_SOURCE, 'knows');
      await link(ALICE, 'default', TEAMMATE, TEAM, 'knows');
      await link(ALICE, 'default', PRIVATE_PAGE, 'default', 'knows');
      await link(SECRET, HIDDEN_SOURCE, ALICE, 'default', 'knows');
      await link(SECRET, HIDDEN_SOURCE, LONELY, 'default', 'knows');
      await link(TWIN, HIDDEN_SOURCE, ALICE, 'default', 'knows');
      for (const [floor, { grant }] of Object.entries(FLOORS)) {
        const minted = await mintLegacyToken(engine, { name: `scope-${floor}-token`, scopes: ['read'], sourceGrant: [...grant], takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
        bob[floor] = { token: '', clientId: `scope-${floor}-token`, principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
          sourceId: 'default', allowedSources: [...grant], hasSourceGrant: true, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      }
      for (const [slug, sourceId] of [[ALICE, 'default'], [SECRET, HIDDEN_SOURCE]] as const) {
        await linkEntityIdentity(engine, { entityId: 'dana-scope', slug, sourceId, establishedBy: 'manual' });
      }
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    async function remote(floor: Floor, op: string, params: Record<string, unknown>): Promise<string> {
      return text(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: bob[floor], sourceId: 'default', takesHoldersAllowList: ['world'] }) as Out);
    }
    async function asMember(floor: Floor, op: string, params: Record<string, unknown>): Promise<string> {
      const preview = await openAsPreview(engine, MEMBER, op, true);
      const federated = FLOORS[floor].local;
      return text(await preview.run(() => dispatchToolCall(engine, op, { ...params },
        preview.context({ remote: false, sourceId: 'default', ...(federated ? { localFederatedSourceIds: [...federated] } : {}) }, params) as never)) as Out);
    }
    async function local(op: string, params: Record<string, unknown>): Promise<string> {
      return text(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default', localFederatedSourceIds: ['default', TEAM, HIDDEN_SOURCE] }) as Out);
    }
    /** What `view` shows of each way of reading `op`. */
    async function threeWays<T>(floor: Floor, op: string, params: Record<string, unknown>, view: (t: string) => T) {
      return { remote: view(await remote(floor, op, params)), as: view(await asMember(floor, op, params)), local: view(await local(op, params)) };
    }
    const has = (needle: string) => (t: string) => t.includes(needle);

    for (const floor of Object.keys(FLOORS) as Floor[]) {
      describe(`${floor} floor`, () => {
        test('sources_list: a --as preview lists no source another member owns', async () => {
          const ids = (t: string) => (JSON.parse(t) as { sources: Array<{ id: string }> }).sources.map(s => s.id).sort();
          const seen = await threeWays(floor, 'sources_list', {}, ids);
          expect(seen.remote).not.toContain(HIDDEN_SOURCE);
          expect(seen.as).not.toContain(HIDDEN_SOURCE);
          expect(seen.local).toContain(HIDDEN_SOURCE);
          if (floor === 'federated') expect(seen.as).toEqual(seen.remote);
        });

        test('entity: a full card of a page only in a second readable source is found by every way of reading', async () => {
          const found = (t: string) => t.includes(`"slug":"${TEAMMATE}"`) || t.includes(`\`${TEAMMATE}\``);
          const seen = await threeWays(floor, 'entity', { name: 'Team Scope Example' }, found);
          expect(seen).toEqual(floor === 'federated' ? { remote: true, as: true, local: true } : { remote: false, as: false, local: true });
        });

        test('entity: a full card follows a name variant (an honorific) to its page by every way of reading', async () => {
          const found = (t: string) => t.includes(`"slug":"${ALICE}"`) || t.includes(`\`${ALICE}\``);
          expect(await threeWays(floor, 'entity', { name: 'Dr Alice Scope Example' }, found)).toEqual({ remote: true, as: true, local: true });
        });

        test('get_links: a --as preview shows no edge into a source another member owns', async () => {
          expect(await threeWays(floor, 'get_links', { slug: ALICE }, has(SECRET))).toEqual({ remote: false, as: false, local: true });
        });

        test('get_links: a --as preview of a slug with no link of its own hints no rerun command naming a source another member owns', async () => {
          const warned = async (ctx: Record<string, unknown>, preview?: Awaited<ReturnType<typeof openAsPreview>>) => {
            const lines: string[] = [];
            const logger = { info: () => {}, warn: (m: string) => { lines.push(m); }, error: () => {} };
            const run = () => dispatchToolCall(engine, 'get_links', { slug: TWIN }, { ...ctx, logger } as never);
            await (preview ? preview.run(run) : run());
            return lines.join('\n').includes(HIDDEN_SOURCE);
          };
          const preview = await openAsPreview(engine, MEMBER, 'get_links', true);
          const as = await warned(preview.context({ remote: false, sourceId: 'default' }, { slug: TWIN }) as never, preview);
          const remoteHints = await warned({ remote: true, transport: 'http', auth: bob[floor], sourceId: 'default', takesHoldersAllowList: ['world'] });
          const local = await warned({ remote: false, sourceId: 'default' });
          expect({ remote: remoteHints, as, local }).toEqual({ remote: false, as: false, local: true });
        });

        test('get_backlinks: a --as preview shows no referrer from a source another member owns', async () => {
          expect(await threeWays(floor, 'get_backlinks', { slug: ALICE }, has(SECRET))).toEqual({ remote: false, as: false, local: true });
        });

        test('traverse_graph: a --as preview walks no edge into a source another member owns', async () => {
          expect(await threeWays(floor, 'traverse_graph', { slug: ALICE }, has(SECRET))).toEqual({ remote: false, as: false, local: true });
        });

        test('entity_identity_list: a --as preview lists no identity member in a source another member owns', async () => {
          expect(await threeWays(floor, 'entity_identity_list', {}, has(SECRET))).toEqual({ remote: false, as: false, local: true });
        });

        test('find_orphans: a --as preview counts no inbound link from a source another member owns', async () => {
          const lists = (t: string) => t.includes(LONELY);
          expect(await threeWays(floor, 'find_orphans', {}, lists)).toEqual({ remote: true, as: true, local: false });
        });

        test('rank_entities: a --as preview states coverage as a state alone, as a remote member gets it', async () => {
          const coverage = (t: string) => Object.keys((JSON.parse(t.split('\n')[0]!) as { coverage: Record<string, unknown> }).coverage).sort();
          const seen = await threeWays(floor, 'rank_entities', {}, coverage);
          expect(seen.remote).toEqual(['state']);
          expect(seen.as).toEqual(['state']);
          expect(seen.local).not.toEqual(['state']);
        });

        test('rank_entities: a --as preview ranks no private page, as a remote member does', async () => {
          expect(await threeWays(floor, 'rank_entities', { types: ['person'] }, has(PRIVATE_PAGE))).toEqual({ remote: false, as: false, local: true });
        });
      });
    }
  });
}
