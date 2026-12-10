/**
 * Fail-first (Capy finding, search-exact.ts:110): a page whose snapshot read returns
 * null between the scan and the citation recheck must count as hidden, not visible.
 * Before the fix, `hasHidden: !!snap?.page && ...` turned a missing snapshot into
 * hasHidden=false, so the match came back with its original, unfiltered snippets —
 * a remote caller could receive text quoted from a citation block it cannot read
 * (the trigger is a concurrent soft delete or archive inside one request).
 * A stubbed null snapshot stands in for that race; the remote caller must get
 * neither the row nor the citation bytes.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'exact-null-owner', READER = 'exact-null-reader', UNLISTED = 'exact-null-unlisted';
const HIDDEN = 'notes/exact-null-private';
const CITING = 'people/exact-null-citing';
const SECRET = 'canary-exact-null-secret';
const PHRASE = 'witness-phrase-exact-null';
const WITNESS = `public exact-null ${PHRASE} witness`;

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let unlisted: Auth;
  let restore: (() => void) | null = null;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const t = await mintLegacyToken(engine, { name: 'exact-null-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
    unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private source', compiled_truth: 'private body', timeline: '',
      frontmatter: { readable_by: [OWNER, READER] },
    }, { sourceId: 'default' });
    const citingBody = `${WITNESS}\n\n- **2026-12-01** | ${HIDDEN} — ${SECRET}\n`;
    await engine.putPage(CITING, { type: 'person', title: 'Exact null citing', compiled_truth: citingBody, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, CITING, [
      { chunk_index: 0, chunk_text: WITNESS, chunk_source: 'compiled_truth', token_count: 20 },
      { chunk_index: 1, chunk_text: `- **2026-12-01** | ${HIDDEN} — ${SECRET}`, chunk_source: 'compiled_truth', token_count: 20 },
    ]);
    // The race under test: the snapshot read returns null for the citing page after the scan matched it.
    const bound = engine.readPageSnapshot.bind(engine);
    engine.readPageSnapshot = (async (slug: string, opts: Parameters<typeof bound>[1]) =>
      slug === CITING ? null : bound(slug, opts)) as typeof engine.readPageSnapshot;
    restore = () => { engine.readPageSnapshot = bound; };
  }, 240_000);
  afterAll(async () => { restore?.(); await close(); }, 120_000);

  test(`a null snapshot fails closed: the denied caller gets neither the row nor the citation bytes (${kind})`, async () => {
    const out = await dispatchToolCall(engine, 'search_exact', { phrase: PHRASE }, { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    const text = out.content.map(x => x.text).join('\n');
    const rowKept = text.includes(CITING);
    const leaked = text.includes(SECRET) || text.includes(HIDDEN);
    console.log(`PROBE exact-null ${kind}: error=${out.isError === true} rowKept=${rowKept} leak=${leaked}`);
    expect(rowKept).toBe(false);
    expect(leaked).toBe(false);
  }, 180_000);
}
