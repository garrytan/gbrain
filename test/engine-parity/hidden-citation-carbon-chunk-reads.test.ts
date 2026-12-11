/**
 * carbon 10: the page read behind the hidden-citation resolver (withoutHiddenCitationChunks).
 *  (a) it reads the page under the caller's own read policy (excludePrivate, requireSafeChunks, source scope), so a hit
 *      whose page the caller can no longer read drops instead of passing because the unscoped read still finds it;
 *  (b) the page document it locates in is the one the caller reads (held fact rows hidden for a non-owner caller);
 *  (c) a fenced_code chunk (a synthesized `[Lang] fence.ts:N-M` header, statements re-flowed) and a delivered evidence
 *      block (`[observed DATE]` header, `[…]` omissions between windows) are located in the page by their text, so
 *      public text on a page with a hidden citation is not over-dropped.
 * The member cannot read the cited page; the trusted local caller returns before any read.
 */
import { afterEach, expect, spyOn } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { renderFactsTable, type ParsedFact } from '../../src/core/facts-fence.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { quotePageText } from '../../src/core/search/transcript-quote.ts';
import { citationReads, withoutHiddenCitationChunks } from '../../src/core/search/hidden-citation-chunks.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { NO_SOURCES } from '../../src/core/source-id.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const HIDDEN = 'meetings/cedar-private';
const PAGE = 'notes/cedar-reads';
const SECRET = /zqsecret\d/;
const CODE = Array.from({ length: 12 }, (_, i) => `const zqfence${i} = compute(${i}, 'value number ${i}');`).join('\n');
const CONTENT = `---\ntitle: Cedar reads\ntype: note\n---\n\nPublic intro line zqobsintro words here.\n\n\`\`\`ts\n${CODE}\n\`\`\`\n\n`
  + `- **2025-06-18** | ${HIDDEN} — zqsecret10 first hidden line\n  zqsecret11 indented continuation of the hidden bullet\n\nPublic closing line zqobstail words here.\n`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function caller(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'reads-member-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  return { token: '', clientId: 'reads-member-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function seed(engine: BrainEngine) {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await importFromContent(engine, HIDDEN, `---\ntitle: Cedar private\ntype: meeting\nvisibility: private\nreadable_by: [${FIXTURE_OWNER}]\n---\n\nPrivate words zqprivatepage here.\n`, { noEmbed: true } as never);
  await importFromContent(engine, PAGE, CONTENT, { noEmbed: true } as never);
  const member = await caller(engine);
  const ctx = { engine, remote: true, sourceId: 'default', auth: member } as never;
  const id = (await engine.getPage(PAGE, { sourceId: 'default' }))!.id;
  const { chunks } = await engine.getChunkPage(PAGE, { sourceId: 'default', fromIndex: 0, limit: 50 });
  return { member, ctx, id, chunks };
}

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth?: Caller) {
  const out = await dispatchToolCall(engine, name, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n');
}

parityTest('(a) the resolver reads the page under the caller policy: a hit on a page the caller cannot read drops', {
  methods: ['putPage', 'getChunkWindows', 'getChunkPage'],
}, async engine => {
  const { ctx, id } = await seed(engine);
  const privateId = (await engine.getPage(HIDDEN, { sourceId: 'default' }))!.id;
  const reads = spyOn(citationReads, 'pages');
  try {
    const rows = [
      { page_id: id, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Public intro line zqobsintro words here.' },
      { page_id: privateId, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Private words zqprivatepage here.' },
    ];
    const kept = await withoutHiddenCitationChunks(ctx, rows);
    const opts = reads.mock.calls[0]![2];
    const seen = { kept: kept.map(r => r.page_id === id), policy: { excludePrivate: opts.excludePrivate === true, requireSafeChunks: opts.requireSafeChunks === true, sourceIds: opts.sourceIds ?? null } };
    // The private page is absent from the scoped read, so its hit drops; the public page's hit stays.
    expect(seen).toEqual({ kept: [true], policy: { excludePrivate: true, requireSafeChunks: true, sourceIds: ['default'] } });
    return seen;
  } finally { reads.mockRestore(); }
});

parityTest('(a) a caller with no readable source gets no hit through the resolver (fail closed)', {
  methods: ['putPage', 'getChunkWindows'],
}, async engine => {
  const { member, id } = await seed(engine);
  const none = { engine, remote: true, sourceId: 'default', auth: { ...member, allowedSources: [], sourceId: NO_SOURCES } } as never;
  const kept = await withoutHiddenCitationChunks(none, [{ page_id: id, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Public intro line zqobsintro words here.' }]);
  // The scope throws (no readable source); the resolver drops every row rather than read the page unscoped.
  expect(kept.length).toBe(0);
  return { kept: kept.length };
});

parityTest('(b) the page document is read for the caller: held fact rows are hidden when the caller reads world-only facts', {
  methods: ['putPage', 'getChunkWindows', 'readFenceOverlayRows'],
}, async engine => {
  const { ctx, id } = await seed(engine);
  const fact: ParsedFact = { rowNum: 1, claim: 'Alice Example runs acme-example', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', validFrom: '2024-01-01', source: 'user', active: true };
  await importFromContent(engine, 'notes/cedar-facts', `---\ntitle: Cedar facts\ntype: note\n---\nAlice Example runs acme-example.\n\n## Facts\n\n${renderFactsTable([fact])}\n\n- **2025-06-18** | ${HIDDEN} — zqsecret12 fact page bullet\n`, { noEmbed: true } as never);
  const factsId = (await engine.getPage('notes/cedar-facts', { sourceId: 'default' }))!.id;
  const read = engine.readFenceOverlayRows;
  const asked: boolean[] = [];
  engine.readFenceOverlayRows = async (page, incoming, opts) => { asked.push(opts.hideHeld); return read.call(engine, page, incoming, opts); };
  try {
    await withoutHiddenCitationChunks(ctx, [{ page_id: factsId, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Alice Example runs acme-example.' }]);
    // The member is not the owner, so the document the resolver locates in hides the rows held from it.
    expect({ asked: asked.length > 0, allHidingHeld: asked.every(h => h === true) }).toEqual({ asked: true, allHidingHeld: true });
    return { asked: asked.length > 0 };
  } finally { engine.readFenceOverlayRows = read; void id; }
});

parityTest('(c) a fenced_code chunk on an inline page with a hidden citation reaches the member; the hidden bullet does not', {
  methods: ['putPage', 'getChunkPage', 'getChunkWindows'],
}, async engine => {
  const { member, chunks } = await seed(engine);
  const fenced = chunks.filter(c => c.chunk_source === 'fenced_code');
  expect(fenced.length).toBeGreaterThan(1);
  const sources = async (auth?: Caller) => (JSON.parse(await call(engine, 'get_chunks', { slug: PAGE }, auth)) as Array<{ chunk_source: string; chunk_text: string }>);
  const remote = await sources(member);
  const local = await sources(undefined);
  const count = (rows: Array<{ chunk_source: string }>) => rows.filter(r => r.chunk_source === 'fenced_code').length;
  const seen = { remoteFenced: count(remote), localFenced: count(local), remoteSecret: remote.some(r => SECRET.test(r.chunk_text)), localSecret: local.some(r => SECRET.test(r.chunk_text)) };
  expect(seen).toEqual({ remoteFenced: fenced.length, localFenced: fenced.length, remoteSecret: false, localSecret: true });
  return seen;
});

parityTest('(c) a delivered evidence block (observed header, omission between windows) is located; one holding hidden text still drops', {
  methods: ['putPage', 'getChunkWindows'],
}, async engine => {
  const { ctx, id } = await seed(engine);
  const intro = 'Public intro line zqobsintro words here.';
  const tail = 'Public closing line zqobstail words here.';
  const hiddenLine = 'zqsecret11 indented continuation of the hidden bullet';
  const block = (...parts: string[]) => quotePageText(`[observed 2025-06-19]\n${parts.join('\n\n[…]\n\n')}`, PAGE, 'note', false);
  const row = (text: string) => ({ page_id: id, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: text });
  const kept = await withoutHiddenCitationChunks(ctx, [row(block(intro, tail)), row(block(intro)), row(block(intro, hiddenLine)), row(block(hiddenLine))]);
  const seen = kept.map(r => [intro, tail].every(p => String(r.chunk_text).includes(p)) ? 'both' : 'one');
  expect({ n: kept.length, seen, secret: kept.some(r => SECRET.test(String(r.chunk_text))) }).toEqual({ n: 2, seen: ['both', 'one'], secret: false });
  return { n: kept.length };
});
