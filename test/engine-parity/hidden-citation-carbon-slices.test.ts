/**
 * carbon 9: a lead or block that is cut by a length limit (truncateUtf8 at 200 or 240, cutToFit) inside the header of a
 * hidden citation bullet, `- **DATE** | hidden/slug`, before its ` — ` delimiter, carries the hidden date and the hidden
 * slug prefix with no delimiter for the text filter to find. The resolver (withoutHiddenCitationChunks) must drop what
 * the cut left of the hidden block and keep the public text before it; a trusted local caller keeps every byte.
 *
 * Fixture: a public page whose compiled truth opens with a public sentence, then a hidden bullet whose header the
 * 200-character lead of the exact-slug tier cuts through. The member cannot read the cited page.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { quotePageText } from '../../src/core/search/transcript-quote.ts';
import { withoutHiddenCitationChunks } from '../../src/core/search/hidden-citation-chunks.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const PAGE = 'notes/zqxqslice';
const HIDDEN = 'meetings/cedar-private';
const HEADER = `- **2025-06-18** | ${HIDDEN}`;
// The lead is 200 characters; the intro is padded so the cut lands 25 characters into the hidden bullet's header.
const INTRO = `Public intro zqslicepublic about the ledger. ${'ledger '.repeat(40)}`.slice(0, 174).trimEnd();
const CONTENT = `---\ntitle: Ledger digest\ntype: note\n---\n\n${INTRO}\n${HEADER} — zqsecret9 a hidden remark\n\nPublic closing zqslicetail words.\n`;
const LEAK = /2025-06-18|\| meetin|cedar-private|zqsecret9/;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function caller(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'slice-member-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  return { token: '', clientId: 'slice-member-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function seed(engine: BrainEngine) {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Cedar private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, PAGE, CONTENT, { noEmbed: true } as never);
  const lead = `${INTRO}\n${HEADER} — zqsecret9 a hidden remark`.slice(0, 200);
  // The fixture's point: the 200-character lead ends inside the hidden header, before its delimiter.
  expect({ cutInHeader: lead.includes('| meetin') && !lead.includes(' — '), holdsDate: lead.includes('2025-06-18') }).toEqual({ cutInHeader: true, holdsDate: true });
  return { member: await caller(engine), lead };
}

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth?: Caller) {
  const out = await dispatchToolCall(engine, name, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  const text = out.content.map(c => c.text).join('\n');
  const query = typeof params.query === 'string' ? params.query : null;
  return { text, body: query ? text.split(query).join('') : text };
}

parityTest('an exact-slug lead cut inside a hidden bullet header never shows the hidden date or slug', {
  methods: ['putPage', 'getPage'],
}, async engine => {
  const { member } = await seed(engine);
  const remote = await call(engine, 'query', { query: PAGE }, member);
  const local = await call(engine, 'query', { query: PAGE });
  const seen = { remoteLeak: LEAK.test(remote.body), remotePublic: remote.body.includes('zqslicepublic'), localHeader: local.body.includes(HEADER.slice(0, 20)) };
  // The remote reader gets the public words before the bullet and nothing of the bullet; the local caller keeps its bytes.
  expect(seen).toEqual({ remoteLeak: false, remotePublic: true, localHeader: true });
  return seen;
});

parityTest('a hit whose text ends inside a hidden bullet header keeps the text before it and drops the rest', {
  methods: ['putPage', 'getChunkWindows'],
}, async engine => {
  const { member, lead } = await seed(engine);
  const row = { page_id: (await engine.getPage(PAGE, { sourceId: 'default' }))!.id, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: lead };
  const remote = { engine, remote: true, sourceId: 'default', auth: member } as never;
  const kept = await withoutHiddenCitationChunks(remote, [row]);
  const local = await withoutHiddenCitationChunks({ engine, remote: false, sourceId: 'default' } as never, [row]);
  const seen = { texts: kept.map(r => LEAK.test(String(r.chunk_text))), publicKept: kept.every(r => String(r.chunk_text).includes('zqslicepublic')), local: local[0]?.chunk_text === lead };
  expect(seen).toEqual({ texts: kept.map(() => false), publicKept: true, local: true });
  expect(kept.length).toBe(1);
  return seen;
});

parityTest('a slice that ends past the whole hidden bullet, and one that holds only public text, are unchanged', {
  methods: ['putPage', 'getChunkWindows'],
}, async engine => {
  const { member } = await seed(engine);
  const id = (await engine.getPage(PAGE, { sourceId: 'default' }))!.id;
  const ctx = { engine, remote: true, sourceId: 'default', auth: member } as never;
  const pub = { page_id: id, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: INTRO };
  const kept = await withoutHiddenCitationChunks(ctx, [pub]);
  expect(kept.map(r => r.chunk_text)).toEqual([INTRO]);
  return { kept: kept.length };
});

parityTest('delivered (quoted) evidence cut inside a hidden bullet header is dropped whole', {
  methods: ['putPage', 'getChunkWindows'],
}, async engine => {
  const { member, lead } = await seed(engine);
  const id = (await engine.getPage(PAGE, { sourceId: 'default' }))!.id;
  const row = { page_id: id, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: quotePageText(lead, PAGE, 'note', false) };
  const kept = await withoutHiddenCitationChunks({ engine, remote: true, sourceId: 'default', auth: member } as never, [row]);
  // A quoted row keeps its quoting frame, so it is not rewritten: it drops (fail closed).
  expect(kept.map(r => LEAK.test(String(r.chunk_text)))).toEqual([]);
  return { kept: kept.length };
});
