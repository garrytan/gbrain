/**
 * C3-5 = A: a chunk cut from inside a hidden citation block (a dated bullet whose cited page this reader cannot read)
 * carries no `- **date** | slug —` header, so the text filter alone passes it. Every chunk surface an untrusted reader
 * has (get_chunks, get_page around_chunk_id, search, query and its fill page, assemble_evidence, recall) locates the
 * chunk in the page (stored span first, only when it still holds the chunk; else a unique text match) and drops it
 * when it lies inside a hidden block, or when it cannot be located on a page that has one (fail closed).
 *
 * Fixture: a public page with an oversized hidden bullet (its continuation chunks hold only hidden words) followed by
 * an oversized public bullet (its continuation chunk sits next to the hidden block and must stay visible). The member
 * cannot read the cited page; the owner member can; the trusted local caller returns before any extra read.
 */
import { afterEach, expect, spyOn } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { ChunkInput } from '../../src/core/types.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { quotePageText } from '../../src/core/search/transcript-quote.ts';
import { citationReads, withoutHiddenCitationChunks } from '../../src/core/search/hidden-citation-chunks.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const PAGE = 'notes/cedar-ledger';
const HIDDEN = 'meetings/cedar-private';
const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
const CONTENT = `---\ntitle: Cedar ledger\ntype: note\nreadable_by: [${ALICE}, ${FIXTURE_OWNER}]\n---\n\nPublic intro zqcedarcontrol.\n\n`
  + `- **2025-06-18** | ${HIDDEN} — ${words('zqsecret', 700)}\n- **2025-06-19** | notes/open — ${words('zqpublic', 700)}\n`;
const SECRET = /zqsecret\d/;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function caller(engine: BrainEngine, member: string, token: string): Promise<Caller> {
  await addMember(engine, member);
  const minted = await mintLegacyToken(engine, { name: token, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return { token: '', clientId: token, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** The page, its cited private page and the two remote callers; the chunk rows in chunk_index order. */
async function seed(engine: BrainEngine) {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Cedar private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, PAGE, CONTENT, { noEmbed: true } as never);
  const member = await caller(engine, ALICE, 'cedar-member-token');
  const owner = await caller(engine, FIXTURE_OWNER, 'cedar-owner-token');
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  const { chunks } = await engine.getChunkPage(PAGE, { sourceId: 'default', fromIndex: 0, limit: 50 });
  const hidden = chunks.filter(c => SECRET.test(c.chunk_text) && !c.chunk_text.includes(`| ${HIDDEN}`));
  const continuation = chunks.find(c => c.chunk_text.startsWith('zqsecret') && !c.chunk_text.includes('zqpublic'));
  const publicTail = chunks.find(c => c.chunk_text.startsWith('zqpublic'));
  // The fixture holds what the cases need: a pure hidden continuation, a public continuation, and stored spans.
  expect({ continuation: !!continuation, publicTail: !!publicTail && !SECRET.test(publicTail.chunk_text),
    spans: chunks.every(c => typeof c.projected_byte_start === 'number') }).toEqual({ continuation: true, publicTail: true, spans: true });
  return { member, owner, chunks, hidden, continuation: continuation!, publicTail: publicTail! };
}

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth?: Caller) {
  const out = await dispatchToolCall(engine, name, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  const text = out.content.map(c => c.text).join('\n');
  // The query string a reply echoes is the caller's own text, not page text.
  const query = typeof params.query === 'string' ? params.query : null;
  return { isError: out.isError === true, text, body: query ? text.split(query).join('') : text };
}

/**
 * Every surface's reply for one caller. On a served Rust arm a remote caller's around_chunk_id (readWindowChunk) and
 * assemble_evidence (resolveFrozenHits) are not remote reads on the served route and answer a typed refusal (no text at
 * all); the harness cannot pin a served-only refusal of a member outside OWNER_IPC_REMOTE_DENY, so those two surfaces
 * are asked only in process there.
 */
async function surfaces(engine: BrainEngine, auth: Caller | undefined, ids: { hidden: number; publicTail: number }) {
  const out: Record<string, Awaited<ReturnType<typeof call>>> = {};
  const servedRemote = auth !== undefined && rustServedRequested();
  out.get_chunks = await call(engine, 'get_chunks', { slug: PAGE }, auth);
  if (!servedRemote) {
    out.around_hidden = await call(engine, 'get_page', { slug: PAGE, around_chunk_id: ids.hidden }, auth);
    out.around_public = await call(engine, 'get_page', { slug: PAGE, around_chunk_id: ids.publicTail }, auth);
  }
  out.search_secret = await call(engine, 'search', { query: 'zqsecret300', match: 'keyword' }, auth);
  out.search_hybrid_secret = await call(engine, 'search', { query: 'zqsecret300' }, auth);
  out.search_public = await call(engine, 'search', { query: 'zqpublic600', match: 'keyword' }, auth);
  out.query_secret = await call(engine, 'query', { query: 'zqsecret300' }, auth);
  out.query_public = await call(engine, 'query', { query: 'zqpublic600' }, auth);
  if (!servedRemote) {
    out.evidence_hidden = await call(engine, 'assemble_evidence', { hits: [{ source_id: 'default', slug: PAGE, chunk_id: ids.hidden }] }, auth);
    out.evidence_public = await call(engine, 'assemble_evidence', { hits: [{ source_id: 'default', slug: PAGE, chunk_id: ids.publicTail }] }, auth);
  }
  out.recall_secret = await call(engine, 'recall', { query: 'zqsecret300' }, auth);
  out.recall_public = await call(engine, 'recall', { query: 'zqpublic600' }, auth);
  return out;
}

const leaks = (out: Record<string, { body: string }>) => Object.entries(out).filter(([, r]) => SECRET.test(r.body)).map(([k]) => k);
const shows = (out: Record<string, { body: string }>, keys: string[], needle: string) => keys.filter(k => k in out && !out[k]!.body.includes(needle));

parityTest('a chunk inside a hidden citation block never reaches an untrusted reader on any chunk surface', {
  methods: ['putPage', 'getChunkPage', 'getChunkWindows'],
}, async engine => {
  const { member, continuation, publicTail } = await seed(engine);
  const out = await surfaces(engine, member, { hidden: continuation.id, publicTail: publicTail.id });
  // No surface carries a hidden word; every public surface still carries the public continuation's words.
  expect({ leaks: leaks(out), missingPublic: shows(out, ['get_chunks', 'around_public', 'search_public', 'query_public', 'evidence_public', 'recall_public'], 'zqpublic601') })
    .toEqual({ leaks: [], missingPublic: [] });
  // A query for hidden words answers like a query for words that are nowhere: the page does not surface.
  expect(shows(out, ['search_secret', 'query_secret', 'recall_secret'], PAGE)).toEqual(['search_secret', 'query_secret', 'recall_secret']);
  return { leaks: leaks(out), around_hidden_error: out.around_hidden?.isError ?? null };
});

parityTest('a hidden continuation chunk with no stored span is still dropped; a public one with a stale span is found by its unique text', {
  methods: ['putPage', 'getChunkPage', 'upsertChunks'],
}, async engine => {
  const { member, chunks, continuation, publicTail } = await seed(engine);
  // A pre-v244 row (no span) for the hidden continuation, a stale span for the public continuation's neighbour.
  const rewrite = (c: typeof chunks[number]): ChunkInput => ({ chunk_index: c.chunk_index, chunk_text: c.chunk_text, chunk_source: c.chunk_source,
    ...(c.id === continuation.id ? {} : c.id === publicTail.id ? { projected_byte_start: 1, projected_byte_end: 9 }
      : { projected_byte_start: c.projected_byte_start ?? undefined, projected_byte_end: c.projected_byte_end ?? undefined }) } as ChunkInput);
  await engine.upsertChunks(PAGE, chunks.map(rewrite), { sourceId: 'default' });
  const out = await surfaces(engine, member, { hidden: continuation.id, publicTail: publicTail.id });
  // The public continuation with a stale span is found by its unique text and stays; the hidden one never shows.
  expect({ leaks: leaks(out), missingPublic: shows(out, ['get_chunks', 'search_public'], 'zqpublic601') }).toEqual({ leaks: [], missingPublic: [] });
  return { leaks: leaks(out) };
});

parityTest('the trusted local caller and a reader of the cited page get every chunk unchanged; the local caller reads nothing extra', {
  methods: ['putPage', 'getChunkPage'],
}, async engine => {
  const { owner, chunks, continuation, publicTail } = await seed(engine);
  const reads = spyOn(citationReads, 'pages');
  try {
    const local = await surfaces(engine, undefined, { hidden: continuation.id, publicTail: publicTail.id });
    const localReads = reads.mock.calls.length;
    const stored = chunks.map(c => c.chunk_text);
    const localChunks = (JSON.parse(local.get_chunks!.text) as Array<{ chunk_text: string }>).map(c => c.chunk_text);
    expect({ localReads, localChunks: localChunks.length === stored.length && localChunks.every((t, i) => t === stored[i]),
      localSecret: shows(local, ['get_chunks', 'search_secret', 'query_secret', 'evidence_hidden'], 'zqsecret301') })
      .toEqual({ localReads: 0, localChunks: true, localSecret: [] });
    const ownerOut = await surfaces(engine, owner, { hidden: continuation.id, publicTail: publicTail.id });
    const ownerChunks = (JSON.parse(ownerOut.get_chunks!.text) as Array<{ chunk_text: string }>).map(c => c.chunk_text);
    // The owner member reads the cited page: its chunks are the stored text byte for byte (quoted for a remote reader).
    expect({ ownerChunks: ownerChunks.length === stored.length && ownerChunks.every((t, i) => t === quotePageText(stored[i]!, PAGE, 'note', false)),
      ownerSecret: shows(ownerOut, ['get_chunks', 'search_secret', 'evidence_hidden'], 'zqsecret301') })
      .toEqual({ ownerChunks: true, ownerSecret: [] });
    // Byte-identical: the owner's every surface answers the same as with the resolver keeping every row (its page read
    // returns the bodies with no citation, so no row can drop).
    reads.mockImplementation(async (e, r, o) => (await e.getChunkWindows(r, o)).map(pg => ({ ...pg, compiled_truth: pg.compiled_truth.replaceAll('|', ' '), timeline: pg.timeline.replaceAll('|', ' ') })));
    const kept = await surfaces(engine, owner, { hidden: continuation.id, publicTail: publicTail.id });
    // A once-per-session notice (quoted_unverified_origin) rides on the first read only; it is not the resolver's.
    const bare = (t: string) => t.replace(/\n\[gbrain notice [\s\S]*$/, '');
    expect(Object.keys(ownerOut).filter(k => bare(kept[k]!.body) !== bare(ownerOut[k]!.body))).toEqual([]);
    return { localReads, chunks: stored.length };
  } finally { reads.mockRestore(); }
});

parityTest('a saved-fact hit (no page row) reaches a remote reader; a page hit whose page is gone still drops', {
  methods: ['getChunkWindows'],
}, async engine => {
  // A query's facts arm hands back rows with page_id 0 (result_type fact, already admitted by the facts arm); they cite
  // no page, so the citation resolver has nothing to locate and must not treat them as a missing page.
  const fact = { result_type: 'fact', page_id: 0, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Saved fact (fact): zqfactkept' };
  const gone = { page_id: 987654321, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'zqpagegone' };
  const kept = await withoutHiddenCitationChunks({ engine, remote: true, sourceId: 'default' } as never, [fact, gone]);
  expect(kept.map(r => r.chunk_text)).toEqual([fact.chunk_text]);
  return { kept: kept.length };
});

const MID = 'notes/cedar-mid';
const MID_CONTENT = `---\ntitle: Cedar mid\ntype: note\n---\n\nPublic opening zqmidpublic words about the ledger.\n- **2025-06-18** | ${HIDDEN} — zqsecret5 mid remark\nPublic closing zqmidtail words about the ledger.\n`;

/** neon MUST 6: a hidden bullet in the middle of a chunk is stripped once; the second pass over the same rows keeps the hit. */
parityTest('a hit whose chunk holds a hidden bullet mid-chunk keeps its visible text on search, hybrid search and query', {
  methods: ['putPage', 'getChunkPage'],
}, async engine => {
  const { member } = await seed(engine);
  await importFromContent(engine, MID, MID_CONTENT, { noEmbed: true } as never);
  const { chunks } = await engine.getChunkPage(MID, { sourceId: 'default', fromIndex: 0, limit: 50 });
  // The fixture's point: one chunk holds public text on both sides of the hidden bullet.
  expect(chunks.some(c => c.chunk_text.includes('zqmidpublic') && SECRET.test(c.chunk_text) && c.chunk_text.includes('zqmidtail'))).toBe(true);
  const out = {
    search: await call(engine, 'search', { query: 'zqmidtail', match: 'keyword' }, member),
    search_hybrid: await call(engine, 'search', { query: 'zqmidtail' }, member),
    query: await call(engine, 'query', { query: 'zqmidtail' }, member),
  };
  const local = await call(engine, 'search', { query: 'zqmidtail', match: 'keyword' });
  const seen = { leaks: leaks(out), missing: shows(out, Object.keys(out), MID), localSecret: SECRET.test(local.body) };
  expect(seen).toEqual({ leaks: [], missing: [], localSecret: true });
  return seen;
});

const ALIAS_ENTITY = 'companies/cedar-example';
const ALIAS_HIT = 'notes/cedar-alias-renewal';

/** neon NOTE 7: match keyword with entity-alias expansion rechecks a filtered hit against every name, not the typed one. */
parityTest('a keyword search for an entity keeps an alias-only hit whose chunk held a hidden bullet', {
  methods: ['putPage', 'getChunkPage'],
}, async engine => {
  const { member } = await seed(engine);
  await importFromContent(engine, ALIAS_ENTITY, `---\ntitle: Cedar-Example\ntype: company\naliases: [cedar works]\n---\n\nA company that builds widgets.\n`, { noEmbed: true } as never);
  await importFromContent(engine, ALIAS_HIT, `---\ntitle: Renewal call\ntype: note\n---\n\nThe cedar works renewal went well.\n- **2025-06-18** | ${HIDDEN} — zqsecret7 alias remark\nMore about the renewal terms.\n`, { noEmbed: true } as never);
  const remote = await call(engine, 'search', { query: 'Cedar-Example', match: 'keyword' }, member);
  const local = await call(engine, 'search', { query: 'Cedar-Example', match: 'keyword' });
  const seen = { remoteHit: remote.body.includes(ALIAS_HIT), remoteSecret: SECRET.test(remote.body), localHit: local.body.includes(ALIAS_HIT), localSecret: SECRET.test(local.body) };
  expect(seen).toEqual({ remoteHit: true, remoteSecret: false, localHit: true, localSecret: true });
  return seen;
});
