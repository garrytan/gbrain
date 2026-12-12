/**
 * A local `--as <member>` preview runs with `remote` false and the member's read policy. known_names for the OWNER's
 * preview passes the bulk-name admission and then decided its completeness on the bare `remote` flag: the owner's key
 * with no source grant is refused (`source_bound`) when a source it cannot read by default holds pages, because the
 * list would cover part of the brain; the preview answered with a list that reads as complete. And the empty-read
 * refusal (`sources_not_readable`) never ran for a preview, so a --as search of a brain whose readable sources hold
 * nothing came back empty where the member's key is told why. Each case answers three ways (the member's remote key,
 * the operator's `--as` preview composed the way the CLI composes it, and the trusted local caller) and the preview
 * answers as the key does, while the trusted local caller keeps the whole view.
 *
 * Seams: a shared wiki source that is not federated and holds a person page. Source rows are written with SQL, so this
 * covers the PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { assertUnscopedReadReachesPages } from '../src/core/sources-not-readable.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const WIKI = 'wiki-example';
const ALICE = 'people/alice-names-example';
const WIKI_PERSON = 'people/wiki-names-example';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as known_names scope (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let ownerKey: Caller;

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}'::jsonb) ON CONFLICT (id) DO NOTHING`, [WIKI]);
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const put = (slug: string, title: string, sourceId: string) => engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} keeps a ledger.`, timeline: '' }, { sourceId });
      await put(ALICE, 'Alice Names Example', 'default');
      await put(WIKI_PERSON, 'Wiki Names Example', WIKI);
      const minted = await mintLegacyToken(engine, { name: 'names-owner-token', scopes: ['read'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: OWNER });
      ownerKey = { token: '', clientId: 'names-owner-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: OWNER, groups: [] },
        sourceId: 'default', hasSourceGrant: false, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    const remote = async (op: string, params: Record<string, unknown>) =>
      asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: ownerKey, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    const local = async (op: string, params: Record<string, unknown>) =>
      asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    const json = (text: string): Record<string, unknown> => {
      const lines = text.split('\n');
      for (let n = lines.length; n > 0; n--) {
        try { return JSON.parse(lines.slice(0, n).join('\n')) as Record<string, unknown>; } catch { /* a shorter prefix */ }
      }
      return {};
    };

    test('known_names: an owner --as preview is refused a list that would cover part of the brain, as the owner\'s key with no grant is', async () => {
      const seen = { remote: json(await remote('known_names', {})), as: json(asText(await asCliCall(engine, OWNER, 'known_names', {}))), local: json(await local('known_names', {})) };
      expect(seen.remote.error).toEqual('known_names_unavailable');
      expect(seen.as.error).toEqual(seen.remote.error);
      expect(seen.as.message).toEqual(seen.remote.message);
      expect(seen.local.error).toBeUndefined();
      expect(JSON.stringify(seen.local.people)).toContain('wiki-names-example');
      expect(seen.local.complete).toBe(true);
    });

    test('known_names: an owner --as preview that names its source reads that source, as the owner\'s key does', async () => {
      const params = { source_id: 'default' };
      const seen = { remote: json(await remote('known_names', params)), as: json(asText(await asCliCall(engine, OWNER, 'known_names', params))) };
      expect(seen.remote.error).toBeUndefined();
      expect(seen.as.error).toBeUndefined();
      expect(JSON.stringify(seen.as.people)).toContain('alice-names-example');
      expect(JSON.stringify(seen.as.people)).not.toContain('wiki-names-example');
      expect(seen.as.total_people).toEqual(seen.remote.total_people);
    });

    describe('assertUnscopedReadReachesPages', () => {
      const base = { engine: undefined as unknown as BrainEngine, config: {} as never, logger: console as never, dryRun: false };
      /** A context whose readable sources hold no page while the wiki holds one: the brain the empty-read refusal exists for. */
      async function refusal(ctx: Partial<OperationContext>, op = 'search'): Promise<string> {
        const preview = ctx.applyRemoteReadPolicy ? await openAsPreview(engine, MEMBER, op, true) : undefined;
        const run = async () => { try { await assertUnscopedReadReachesPages(op, { query: 'x' }, { ...base, engine, ...ctx } as OperationContext); return 'ok'; } catch (e) { return (e as { code?: string }).code ?? 'error'; } };
        return preview ? preview.run(run) : run();
      }

      test('a --as preview whose floor holds no readable page is refused an empty read as the member\'s key is, and the trusted caller is not', async () => {
        // Move the only default page out of the way: default (the floor) then holds no page while the wiki does.
        await engine.executeRaw(`UPDATE pages SET source_id = $1 WHERE slug = $2`, [WIKI, ALICE]).catch(() => undefined);
        const empty = await engine.executeRaw<{ n: number | string }>(`SELECT count(*) AS n FROM pages WHERE source_id = 'default'`);
        try {
          if (Number(empty[0]!.n) !== 0) throw new Error('the floor still holds a page: this arm cannot build the empty-floor brain');
          const seen = {
            remote: await refusal({ remote: true, auth: ownerKey, sourceId: 'default' }),
            as: await refusal({ remote: false, applyRemoteReadPolicy: true, sourceId: 'default', localFederatedSourceIds: ['default'] }),
            local: await refusal({ remote: false, sourceId: 'default' }),
          };
          expect(seen).toEqual({ remote: 'sources_not_readable', as: 'sources_not_readable', local: 'ok' });
        } finally {
          await engine.executeRaw(`UPDATE pages SET source_id = 'default' WHERE slug = $1`, [ALICE]).catch(() => undefined);
        }
      });
    });
  });
}
