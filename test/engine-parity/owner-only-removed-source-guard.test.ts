/**
 * BrainEngine parity — the owner-only guard after the last owner-only source is removed.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: after the only owner-only source is removed, `readOwnerOnlySourcesPresent` still answers true while a page
 *    derived from that source keeps its owner-only mark (migration v322). So with `search.remote_private_pages` on, a
 *    non-owner remote `get_page` and `search` still hide the derived page, and the owner still reads it, on every arm.
 *  - Regression: the Rust member read only the current source rows, so it answered false once the source was gone. The
 *    remote read policy then treated the brain as holding nothing owner-only and a non-owner caller read the marked page.
 *  - Why existing coverage misses it: test/owner-only-removal-lineage.test.ts runs the removal on PGLite and Postgres only
 *    (raw SQL), and the parity owner-only cases never remove the source.
 *  - Seam: none. The token is minted by mintLegacyToken and verified by the OAuth provider; the reads are dispatchToolCall with
 *    remote: true. No member or owner is set, so the caller is a non-owner whom the relaxed-privacy hatch leaves to the owner-only test.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { deleteSourceRow } from '../../src/core/source-delete.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const Q = 'marshwort';
const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${Q} ledger of ${title}`, timeline: '' });

/** One remote read of `op` under a bearer token bound to no member (granted the default source): the text it returned. */
async function readAs(engine: BrainEngine, op: string, params: Record<string, unknown>): Promise<string> {
  const minted = await mintLegacyToken(engine, { name: `k-${op}-${Math.random().toString(36).slice(2, 8)}`, scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
  const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
  const out = await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] });
  return out.content.map(c => c.text).join('\n');
}

describe('engine parity: the owner-only guard after the last owner-only source is removed', () => {
  parityTest(
    'a page derived from a removed owner-only source stays hidden from a non-owner remote get_page and search under search.remote_private_pages',
    {
      methods: ['putPage', 'sealChunks', 'recordDerivationEdges', 'deleteSourceRecord', 'readOwnerOnlySourcesPresent', 'setConfig'],
      timeout: 240_000,
    },
    async (engine, backend) => {
      await createSource(engine, backend, 'vault', { owner_only: true });
      await seedPage(engine, { slug: 'notes/vault', input: page('vault'), chunks: [chunk(0, `${Q} ledger of vault`)] }, { sourceId: 'vault' });
      await seedPage(engine, { slug: 'notes/derived', input: page('derived'), chunks: [chunk(0, `${Q} ledger of derived`)] }, { sourceId: 'default' });
      await seedPage(engine, { slug: 'notes/open', input: page('open'), chunks: [chunk(0, `${Q} ledger of open`)] }, { sourceId: 'default' });
      const id = async (slug: string, sourceId: string) => String((await engine.getPage(slug, { sourceId }))!.id);
      await engine.recordDerivationEdges({ table: 'pages', id: await id('notes/derived', 'default') }, 'default', [{ table: 'pages', id: await id('notes/vault', 'vault') }]);
      await engine.setConfig('search.remote_private_pages', 'true');

      // What the non-owner caller reads.
      const seen = async () => {
        __resetPrivateVisibilityCacheForTests();
        const search = await readAs(engine, 'search', { query: Q, match: 'keyword', fields: 'full', limit: 50, source_id: 'default' });
        const derivedPage = (await readAs(engine, 'get_page', { slug: 'notes/derived' })).includes('ledger of derived');
        const openPage = (await readAs(engine, 'get_page', { slug: 'notes/open' })).includes('ledger of open');
        return { derivedPage, derivedSearch: search.includes('ledger of derived'), openPage, openSearch: search.includes('ledger of open') };
      };
      const hidden = { derivedPage: false, derivedSearch: false };
      const leaks = (r: { derivedPage: boolean; derivedSearch: boolean }) => ({ derivedPage: r.derivedPage, derivedSearch: r.derivedSearch });
      const before = leaks(await seen());
      expect(before).toEqual(hidden);

      expect(await deleteSourceRow(engine, 'vault')).toBe(true);
      const present = await engine.readOwnerOnlySourcesPresent();
      const read = await seen();
      const after = leaks(read);
      expect(after).toEqual(hidden);
      expect(present).toBe(true);
      // The control: the caller still reads the open page, so hiding the derived one is not a blanket refusal.
      expect(read).toEqual({ ...hidden, openPage: true, openSearch: true });
      return { before, present, after };
    },
  );
});
