/**
 * A stored chunk (or a lead) whose end falls inside a hidden citation block (a dated bullet whose cited page the caller
 * cannot read, with its indented detail lines) is handed back by withoutHiddenCitationChunks as a trimmed copy: the text
 * before the block. Every caller of that resolver must treat the copy as a row the filter changed, not as one it kept:
 *  - a keyword hit for a word only the hidden bullet holds is rechecked against the visible text, so the public page
 *    does not surface (search, hybrid search, query);
 *  - search_exact holds the lines past the cut and still finds the public words before it;
 *  - get_page around_chunk_id answers from the trimmed text, never from the stored chunk that holds a cut header.
 *
 * Fixture: a public page whose first chunk holds a public sentence, then the start of an oversized hidden bullet (the
 * chunk ends inside the block). The member cannot read the cited page; the trusted local caller keeps every byte.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const PAGE = 'notes/trimmed-ledger';
const HIDDEN = 'meetings/trimmed-private';
const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
const CONTENT = `---\ntitle: Trimmed ledger\ntype: note\n---\n\nPublic intro zqtrimcontrol.\n\n`
  + `- **2025-06-18** | ${HIDDEN} — ${words('zqtrimsecret', 700)}\n`;
const SECRET = /zqtrimsecret\d/;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function caller(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'trimmed-member-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  return { token: '', clientId: 'trimmed-member-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function seed(engine: BrainEngine, content = CONTENT) {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Trimmed private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, PAGE, content, { noEmbed: true } as never);
  const member = await caller(engine);
  const { chunks } = await engine.getChunkPage(PAGE, { sourceId: 'default', fromIndex: 0, limit: 50 });
  return { member, chunks };
}

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth?: Caller) {
  const out = await dispatchToolCall(engine, name, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  const text = out.content.map(c => c.text).join('\n');
  // The query string a reply echoes is the caller's own text, not page text.
  const query = typeof params.query === 'string' ? params.query : typeof params.phrase === 'string' ? params.phrase : null;
  return { isError: out.isError === true, text, body: query ? text.split(query).join('') : text };
}

/** The fixture's point: the first chunk holds the public sentence and the start of the hidden block, and ends inside it. */
function expectCutChunk(chunks: Array<{ chunk_text: string }>) {
  expect({ holdsPublic: chunks[0]!.chunk_text.includes('zqtrimcontrol'), holdsSecret: chunks[0]!.chunk_text.includes('zqtrimsecret3 zqtrimsecret4'),
    several: chunks.length > 1 }).toEqual({ holdsPublic: true, holdsSecret: true, several: true });
}

parityTest('a keyword hit for a word only a hidden bullet holds, in a chunk cut inside it, answers like an absent word', {
  methods: ['putPage', 'getChunkPage'],
}, async engine => {
  const { member, chunks } = await seed(engine);
  expectCutChunk(chunks);
  const word = 'zqtrimsecret3';
  const out = {
    search: await call(engine, 'search', { query: word, match: 'keyword' }, member),
    search_hybrid: await call(engine, 'search', { query: word }, member),
    query: await call(engine, 'query', { query: word }, member),
  };
  const absent = await call(engine, 'search', { query: 'zqtrimnowhereatall', match: 'keyword' }, member);
  const control = await call(engine, 'search', { query: 'zqtrimcontrol', match: 'keyword' }, member);
  const local = await call(engine, 'search', { query: word, match: 'keyword' });
  const seen = { surfaced: Object.entries(out).filter(([, r]) => r.body.includes(PAGE)).map(([k]) => k), absent: absent.body.includes(PAGE),
    leaks: Object.entries(out).filter(([, r]) => SECRET.test(r.body)).map(([k]) => k), control: control.body.includes(PAGE), local: local.body.includes(PAGE) };
  expect(seen).toEqual({ surfaced: [], absent: false, leaks: [], control: true, local: true });
  return seen;
});

parityTest('search_exact keeps the public words before a hidden block cut a chunk and answers a hidden-only phrase like an absent one', {
  methods: ['putPage', 'getChunkPage'],
}, async engine => {
  const { member, chunks } = await seed(engine);
  expectCutChunk(chunks);
  const shape = (r: { body: string; text: string }) => {
    const j = JSON.parse(r.text.split('\n[gbrain ')[0]!) as { matches?: unknown[]; complete?: boolean; incomplete_reasons?: unknown };
    return { matches: j.matches?.length ?? null, complete: j.complete ?? null, reasons: j.incomplete_reasons ?? null };
  };
  const publicWord = await call(engine, 'search_exact', { phrase: 'zqtrimcontrol' }, member);
  const hidden = await call(engine, 'search_exact', { phrase: 'zqtrimsecret3 zqtrimsecret4' }, member);
  const absent = await call(engine, 'search_exact', { phrase: 'zqtrimnowhere atall' }, member);
  const local = await call(engine, 'search_exact', { phrase: 'zqtrimcontrol' });
  const seen = { publicWord: shape(publicWord).matches, localPublic: shape(local).matches, hiddenLeak: SECRET.test(hidden.body), hiddenLikeAbsent: JSON.stringify(shape(hidden)) === JSON.stringify(shape(absent)) };
  expect(seen).toEqual({ publicWord: 1, localPublic: 1, hiddenLeak: false, hiddenLikeAbsent: true });
  return seen;
});

const HEADER = `- **2025-06-18** | ${HIDDEN}`;
// A long public paragraph of 20-character words: the chunker's 6000-character cap cuts the first chunk 36 characters into
// the hidden bullet's header, before its ' — ' delimiter, so the stored chunk holds the date and part of the slug.
const LEAD = 'Public intro zqtrimcontrol.';
const PAD = (() => {
  let pad = LEAD;
  for (let i = 0; pad.length < 5964; i++) pad += ` ${'x'.repeat(19)}${i % 10}`;
  return pad.slice(0, 5964);
})();
const CUT_CONTENT = `---\ntitle: Trimmed ledger\ntype: note\n---\n\n${PAD}\n${HEADER} — zqtrimsecret9 a hidden remark\n\nPublic closing zqtrimtail words.\n`;
const HEADER_LEAK = /2025-06-18|\| meetings|trimmed-private|zqtrimsecret9/;

parityTest('around_chunk_id of a stored chunk cut inside a hidden bullet header answers from the text before it', {
  methods: ['putPage', 'getChunkPage'],
}, async engine => {
  const { member, chunks } = await seed(engine, CUT_CONTENT);
  // The fixture's point: the first stored chunk ends inside the hidden header, so it holds the date and a slug prefix and no delimiter.
  expect({ cutInHeader: HEADER_LEAK.test(chunks[0]!.chunk_text) && !chunks[0]!.chunk_text.includes(' — '), holdsPublic: chunks[0]!.chunk_text.includes('zqtrimcontrol') })
    .toEqual({ cutInHeader: true, holdsPublic: true });
  const cutId = chunks[0]!.id;
  // A served remote reader's around_chunk_id is not a remote read there: only the in-process arms ask it.
  if (rustServedRequested()) return { skipped: true };
  const remote = await call(engine, 'get_page', { slug: PAGE, around_chunk_id: cutId }, member);
  const local = await call(engine, 'get_page', { slug: PAGE, around_chunk_id: cutId });
  const seen = { remoteError: remote.isError, remoteLeak: HEADER_LEAK.test(remote.body), remotePublic: remote.body.includes('zqtrimcontrol'), localHeader: local.body.includes('| meetings/trimmed') };
  expect(seen).toEqual({ remoteError: false, remoteLeak: false, remotePublic: true, localHeader: true });
  return seen;
});
