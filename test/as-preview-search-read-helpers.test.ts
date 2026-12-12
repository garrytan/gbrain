/**
 * The search and page-read ops fed the bare `remote` flag to the shared read-policy helpers (the private-page exclusion,
 * the world-only facts view, the held-fence overlay, the query arms, the modes readiness redaction). A local
 * `gbrain <op> --as <member>` preview runs those ops with the flag false, so each decided as the trusted local CLI;
 * they now take whether the remote read policy applies, which is also true for a --as preview.
 *  - search_modes: the member's key is given the reranker verdict without the host's provider-key inventory; a --as
 *    preview was given the inventory;
 *  - search, query, search_exact, find_pages, get_chunks, get_page and a view op: a private fact on a page is shown to
 *    the trusted local caller and the brain owner, and to neither the member's key nor a --as preview.
 * Controls on every row: the member's key, the remote brain owner and the trusted local caller read as before.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PAGE = 'people/zqsearch-example';
const WORLD = 'zqsearchworldfact';
const PRIVATE = 'zqsearchprivatefact';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-search-helpers-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
const factRow = (n: number, claim: string, visibility: string) => ({ rowNum: n, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', active: true });
const personNote = `---\ntype: person\ntitle: Zqsearch Example\n---\n# Zqsearch Example\n\nProfile of Zqsearch Example.\n\n## Facts\n\n${renderFactsTable([factRow(1, `Zqsearch ${WORLD}`, 'world'), factRow(2, `Zqsearch ${PRIVATE}`, 'private')] as never)}\n`;

for (const kind of testBackends()) {
  describe(`--as search and page-read helper inputs (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    let owner: Caller;

    const grant = async (member: string, name: string, holders: string[]): Promise<Caller> => {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: holders });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] }, sourceId: 'default',
        allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    };
    const remote = async (auth: Caller, op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    });
    const as = async (member: string, op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCall(engine, member, op, params));
    });
    const local = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    });

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      bob = await grant(MEMBER, 'search-helpers-member-token', ['world']);
      owner = await grant(OWNER, 'search-helpers-owner-token', ['world', 'private']);
      await local('put_page', { slug: PAGE, content: personNote });
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('search_modes: a --as preview is given no provider-key inventory, as the member\'s key is not', async () => {
      const inventory = (t: string) => t.includes('key_present');
      expect({ remote: inventory(await remote(bob, 'search_modes', {})), as: inventory(await as(MEMBER, 'search_modes', {})), local: inventory(await local('search_modes', {})) })
        .toEqual({ remote: false, as: false, local: true });
    }, 120_000);

    const surfaces: Array<[string, Record<string, unknown>]> = [
      ['search', { query: 'zqsearch' }], ['query', { query: 'zqsearch', expand: false }], ['search_exact', { phrase: 'Zqsearch' }],
      ['find_pages', { pattern: 'zqsearch-example' }], ['entity_timeline', { slug: PAGE }], ['get_chunks', { slug: PAGE }], ['get_page', { slug: PAGE }],
    ];
    test('page reads: the private fact reaches the owner and the local caller, not the member\'s key or a --as preview', async () => {
      const seen: Record<string, unknown> = {};
      for (const [op, params] of surfaces) {
        const shows = (t: string) => ({ page: t.includes('zqsearch'), world: t.includes(WORLD), private: t.includes(PRIVATE) });
        seen[op] = {
          remote: shows(await remote(bob, op, params)), as: shows(await as(MEMBER, op, params)),
          owner: shows(await remote(owner, op, params)), local: shows(await local(op, params)),
        };
      }
      const member = (world: boolean) => ({ page: true, world, private: false });
      const wide = (world: boolean) => ({ page: true, world, private: world });
      const same = (row: ReturnType<typeof member>) => ({ remote: row, as: row, owner: row, local: row });
      const split = { remote: member(true), as: member(true), owner: wide(true), local: wide(true) };
      expect(seen).toEqual({
        search: split, query: split, get_page: split,
        search_exact: same(member(false)), find_pages: same(member(false)), entity_timeline: same(member(false)), get_chunks: same(member(true)),
      });
    }, 120_000);
  });
}
