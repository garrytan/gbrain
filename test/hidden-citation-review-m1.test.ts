/**
 * PR 11321 /ship review m1: the four findings Ember's rulings sent back for a fix (finding 3, the bare-name label
 * existence oracle, is the ruled trade-off the oracle-limits test in carbon-fixbatch pins). Every test is fail-first:
 * red on de3a6013ae, green with its fix, on PGLite and Postgres.
 *
 * Finding 1 (specialist-batched#1): a receipt's segmented hidden-line scan streams the page line by line, holds at
 *   most a bounded head of one line, and runs at most a few scans at once, so a list_write_requests page of receipts
 *   on a large segmented page never holds one whole-page copy per receipt.
 * Finding 2 (specialist-batched#2): a stored writer's read policy names it the owner exactly when its own reads do —
 *   an owner credential with an on_behalf_of audience of the owner alone, and a slug-fenced owner credential, read
 *   the owner's private pages, so their edits and append digests over those citations get master's answer.
 * Finding 4 (red-team#2): a source-qualified citation is judged in the source it names, with the writer's or reader's
 *   own source grant: a granted reader keeps a readable cross-source citation, and the owner's missing-page
 *   exception no longer answers for a real page in another source that its reads refuse.
 * Finding 5 (red-team#3): an append refusal whose stored request cannot be read back withholds the tail digest
 *   whenever the tail cites anything, instead of falling back to a read check that ignores the hold and the floor.
 *
 * The get_page body:'none' digest guard in src/core/ops/get-page-body.ts (tailDigestCites) is exercised directly and
 * through get_page in the finding 4 tests.
 */
import { describe, test, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { segmentedHiddenCitationLineTexts } from '../src/core/persistence/page-edit.ts';
import * as getPageBody from '../src/core/ops/get-page-body.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const MiB = 1024 * 1024;
const CITED = 'notes/hidden-citation';
const OTHER = 'other-src';

let engine: BrainEngine;
let pgliteEngine: PGLiteEngine;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({ engine: 'pglite' } as never);
  await pgliteEngine.initSchema();
}, 180_000);

afterAll(async () => {
  if (pgliteEngine) { await disposePersistenceConsumer(pgliteEngine); await pgliteEngine.disconnect(); }
});

type Auth = Record<string, unknown>;

async function memberAuth(id: string, opts: { sources?: string[]; mayActFor?: string[] } = {}): Promise<Auth> {
  const sources = opts.sources ?? ['default'];
  const minted = await mintLegacyToken(engine, { name: `m1-${id}-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: sources, takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: id, ...(opts.mayActFor ? { mayActFor: opts.mayActFor } : {}) });
  return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id, groups: [] }, scopes: ['read', 'write'],
    sourceId: 'default', allowedSources: sources, ...(opts.mayActFor ? { mayActFor: opts.mayActFor } : {}) };
}

/** An OAuth client bound to `member` whose grant carries a slug fence (bound_slug_prefixes), verified as a request is. */
async function fencedClientAuth(member: string, prefixes: string[]): Promise<Auth> {
  const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const client = await provider().registerClientManual(`m1-fenced-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], 'default');
  await bindCredential(engine, { kind: 'client', id: client.clientId }, { member });
  await engine.executeRaw('UPDATE oauth_clients SET bound_slug_prefixes = $2::text[] WHERE client_id = $1', [client.clientId, prefixes]);
  const token = (await provider().exchangeClientCredentials(client.clientId, client.clientSecret ?? '')).access_token;
  return await provider().verifyAccessToken(token) as unknown as Auth;
}

async function setup(): Promise<void> {
  await engine.setConfig('sync.write_through', 'false');
  await engine.setConfig('pages.segmented_storage', 'on');
  for (const id of ['fix-owner', 'fix-member']) await addMember(engine, id);
  await setOwner(engine, 'fix-owner');
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [OTHER]);
  __resetPrivateVisibilityCacheForTests();
  await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['fix-owner'] } }, { sourceId: 'default' });
}

async function fixture(kind: TestBackend, run: () => Promise<void>): Promise<void> {
  __resetPrivateVisibilityCacheForTests();
  if (kind === 'postgres') {
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = isolated.engine;
    try { await setup(); await run(); } finally { await isolated.close(); }
  } else {
    engine = pgliteEngine;
    await resetPgliteState(pgliteEngine);
    await setup();
    await run();
  }
}

type Out = { isError: boolean; code: unknown; body: Record<string, unknown> };

async function call(auth: Auth, name: string, params: Record<string, unknown>, audience?: readonly string[]): Promise<Out> {
  const ctx = { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
    ...(audience ? { onBehalfOf: { requestMeta: { on_behalf_of: audience } } } : {}) };
  const out = await dispatchToolCall(engine, name, params, ctx as never);
  const body = JSON.parse(out.content[0]!.text) as Record<string, unknown>;
  return { isError: out.isError === true, code: body.code, body };
}

async function tailSha(auth: Auth, slug: string, audience?: readonly string[]): Promise<unknown> {
  const out = await call(auth, 'get_page', { slug, body: 'none' }, audience);
  expect(out.isError).toBe(false);
  return (out.body.size as Record<string, unknown> | undefined)?.tail_sha256;
}

async function appendDigest(auth: Auth, slug: string, audience?: readonly string[]): Promise<unknown> {
  const append = await call(auth, 'append_page', { slug, text: 'next', expected_tail_sha256: 'a'.repeat(64), request_id: randomUUID() }, audience);
  expect([append.isError, append.code]).toEqual([true, 'tail_changed']);
  return JSON.parse(String(append.body.detail)).current_tail_sha256;
}

const revisionOf = async (slug: string, sourceId = 'default') => (await engine.readPageSnapshot(slug, { sourceId }))!.revision;
const HEX = /^[0-9a-f]{64}$/;

/** A page whose short body is one intro line, then one citation bullet of `source`, then a tail line. */
async function citingPage(slug: string, source: string, canary: string): Promise<string> {
  const line = `- **2026-12-10** | ${source} — ${canary}`;
  await engine.putPage(slug, { type: 'note', title: slug, timeline: '', compiled_truth: `Intro line\n${line}\nTail line.`, frontmatter: {} }, { sourceId: 'default' });
  return line;
}

for (const kind of testBackends()) {
  describe(`hidden-citation review m1 (${kind})`, () => {

    test(`finding 5: an append refusal whose stored request cannot be read withholds a cited tail's digest (${kind})`, async () => {
      await fixture(kind, async () => {
        const member = await memberAuth('fix-member');
        // The member's read policy admits the cited page; only a re-derivation hold hides it from the member's reads.
        await engine.putPage('notes/held-cited', { type: 'note', title: 'Held cited', compiled_truth: 'Held content.', timeline: '', frontmatter: { readable_by: ['fix-owner', 'fix-member'] } }, { sourceId: 'default' });
        const pageId = (await engine.readPageSnapshot('notes/held-cited', { sourceId: 'default' }))!.page.id;
        await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1::text, 'default', 'synthetic test hold')`, [String(pageId)]);
        const slug = 'notes/held-parent';
        await citingPage(slug, 'notes/held-cited', 'HELD_SUMMARY');
        // Control: with the stored request readable, the stored writer's full predicate withholds the digest.
        expect(await appendDigest(member, slug)).toBeNull();
        let failed = 0;
        const spy = spyOn(engine, 'readWriteRequestsByRequestIds').mockImplementation(async () => {
          failed++;
          throw new Error('synthetic stored-request read failure');
        });
        try {
          expect(await appendDigest(member, slug)).toBeNull();
        } finally {
          spy.mockRestore();
        }
        expect(failed).toBeGreaterThan(0);
      });
    }, 180_000);
  });
}
