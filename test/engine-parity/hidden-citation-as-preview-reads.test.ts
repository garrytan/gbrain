/**
 * A dated bullet `- **DATE** | <slug> — text` whose cited page the reader cannot read stays out of every page read and
 * chunk read for a remote member AND for the operator's local `--as <member>` preview (src/cli/as-preview.ts, run here
 * in process the way src/cli/main.ts runs it: the context carries applyRemoteReadPolicy and the handler runs under the
 * member's caller access, so a Rust arm sees the same preview).
 *   fetch: an inline page (the bullet drops) and a segmented page (a hidden bullet refuses with hidden_source_blocks);
 *   get_page: a segmented window refuses the same way, a chunk window gives no hidden text;
 *   search and query: a hidden continuation chunk (cut inside the bullet, no header) never surfaces.
 * Controls on every row: the remote member already gets this (green before the fix); the trusted local caller still
 * reads the bullet; the public bullet, and a segmented page that cites only readable pages, still answer.
 */
import { afterAll, afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPageBodyPolicy } from '../../src/core/page-body/limits.ts';
import { importStreamedMarkdownFile } from '../../src/core/page-body/streamed-import.ts';
import { conversationBody } from '../helpers/conversation-page.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { withoutHiddenCitationChunks } from '../../src/core/search/hidden-citation-chunks.ts';
import { renderFactsTable, type ParsedFact } from '../../src/core/facts-fence.ts';
import { parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const READER = 'alice-example';
const PRIVATE = 'meetings/asr-private';
const OPEN = 'meetings/asr-open';
const INLINE = 'notes/asr-inline';
const SEGMENTED = 'notes/asr-segmented';
const SEGMENTED_OPEN = 'notes/asr-segmented-open';
const CHUNKS = 'notes/asr-chunks';
const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
const bullet = (date: string, slug: string, text: string) => `- **${date}** | ${slug} — ${text}\n`;
const page = (body: string) => `---\ntitle: Ledger\ntype: note\n---\n\n${body}`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

const dir = mkdtempSync(join(tmpdir(), 'gbrain-parity-as-preview-reads-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => resetGateway());

async function memberCaller(engine: BrainEngine): Promise<Caller> {
  const minted = await mintLegacyToken(engine, { name: 'asr-member-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'asr-member-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** A segmented page (a body over the inline threshold goes through the streamed import): `head` first, then conversation text. */
async function publish(engine: BrainEngine, slug: string, head: string, seedNo: number) {
  const file = join(dir, `${seedNo}-${slug.replaceAll('/', '-')}.md`);
  writeFileSync(file, page(`${head}\n${conversationBody(640 * 1024, { seed: seedNo })}\n`));
  const result = await importStreamedMarkdownFile(engine, file, `${slug}.md`, { noEmbed: true }, statSync(file), await readPageBodyPolicy(engine));
  expect(result.status).toBe('imported');
}

async function seed(engine: BrainEngine) {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  for (const m of [READER, MEMBER]) await addMember(engine, m);
  const seedPage = (slug: string, content: string) => importFromContent(engine, slug, content, { noEmbed: true } as never);
  await engine.putPage(PRIVATE, { type: 'meeting', title: 'Private Sync', compiled_truth: 'A private meeting about zqprivatemeeting.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [READER, FIXTURE_OWNER] } } as never);
  await seedPage(OPEN, '---\ntype: meeting\ntitle: Open Standup\n---\nAn open meeting about zqopenmeeting.');
  await seedPage(INLINE, page(`Intro line.\n\n${bullet('2027-07-02', PRIVATE, 'zqinlinesecret was discussed')}${bullet('2027-07-01', OPEN, 'zqinlineopen was presented')}`));
  await seedPage(CHUNKS, page(`Public intro zqcedarcontrol.\n\n${bullet('2025-06-18', PRIVATE, words('zqsecret', 700))}${bullet('2025-06-19', OPEN, words('zqpublic', 700))}`));
  await engine.setConfig('pages.segmented_storage', 'on');
  await publish(engine, SEGMENTED, `${bullet('2027-07-02', PRIVATE, 'zqsegsecret was discussed')}${bullet('2027-07-01', OPEN, 'zqsegopen was presented')}`, 11);
  await publish(engine, SEGMENTED_OPEN, bullet('2027-07-01', OPEN, 'zqsegopen was presented'), 12);
  const { chunks } = await engine.getChunkPage(CHUNKS, { sourceId: 'default', fromIndex: 0, limit: 50 });
  const continuation = chunks.find(c => c.chunk_text.startsWith('zqsecret') && !c.chunk_text.includes('zqpublic'));
  const publicTail = chunks.find(c => c.chunk_text.startsWith('zqpublic'));
  const inline = (await engine.getChunkPage(INLINE, { sourceId: 'default', fromIndex: 0, limit: 5 })).chunks[0];
  expect({ continuation: !!continuation, publicTail: !!publicTail, inline: !!inline }).toEqual({ continuation: true, publicTail: true, inline: true });
  return { member: await memberCaller(engine), ids: { continuation: continuation!.id, publicTail: publicTail!.id, inline: inline!.id } };
}

type Reply = { isError: boolean; text: string };
type Who = 'as' | 'remote' | 'local';

async function ask(engine: BrainEngine, who: Who, member: Caller, tool: string, params: Record<string, unknown>): Promise<Reply> {
  let out: Awaited<ReturnType<typeof dispatchToolCall>>;
  if (who === 'remote') out = await dispatchToolCall(engine, tool, { ...params }, { remote: true, transport: 'http', auth: member, sourceId: 'default', takesHoldersAllowList: ['world'] });
  else if (who === 'local') out = await dispatchToolCall(engine, tool, { ...params }, { remote: false, sourceId: 'default' });
  else {
    const preview = await openAsPreview(engine, MEMBER, tool, true);
    out = await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never));
  }
  return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
}

const WHO: Who[] = ['as', 'remote', 'local'];
// A served Rust arm does not read a remote member's segmented page or chunk window: the remote way is asked only in process there.
const REMOTE_READS: Who[] = rustServedRequested() ? ['as', 'local'] : WHO;
const keep = <T extends Record<string, unknown>>(want: T, who: Who[]) => Object.fromEntries(Object.entries(want).filter(([k]) => who.includes(k as Who))) as Partial<T>;
const hasAny = (r: Reply, ...needles: string[]) => needles.map(n => r.text.includes(n));
const refused = (r: Reply) => r.isError && r.text.includes('hidden_source_blocks');
const secrets = (r: Reply) => /zqsecret\d/.test(r.text);

/** The same question for the preview, the remote member and the trusted local caller. */
async function threeWays(engine: BrainEngine, member: Caller, tool: string, params: Record<string, unknown>, who_: Who[] = WHO): Promise<Record<Who, Reply>> {
  const out = {} as Record<Who, Reply>;
  for (const who of who_) out[who] = await ask(engine, who, member, tool, params);
  return out;
}

parityTest('fetch of an inline page drops the hidden bullet under --as as it does for a remote member, and keeps the public bullet', {
  methods: ['putPage', 'readPageSnapshot'],
}, async engine => {
  const { member } = await seed(engine);
  const got = await threeWays(engine, member, 'fetch', { id: INLINE });
  const seen = Object.fromEntries(WHO.map(w => [w, hasAny(got[w], 'zqinlinesecret', 'zqinlineopen')]));
  expect(seen).toEqual({ as: [false, true], remote: [false, true], local: [true, true] });
  return seen;
});

parityTest('fetch of a segmented page refuses under --as while it holds a hidden bullet, as a remote member is refused; a page with only public bullets answers', {
  methods: ['readPageSnapshot', 'readAnyPageHiddenFromCaller'],
  timeout: 600_000,
}, async engine => {
  const { member } = await seed(engine);
  const hidden = await threeWays(engine, member, 'fetch', { id: SEGMENTED }, REMOTE_READS);
  const open = await threeWays(engine, member, 'fetch', { id: SEGMENTED_OPEN }, REMOTE_READS);
  const seen = {
    hidden: Object.fromEntries(REMOTE_READS.map(w => [w, { secret: hasAny(hidden[w], 'zqsegsecret')[0], refused: refused(hidden[w]) }])),
    open: Object.fromEntries(REMOTE_READS.map(w => [w, { isError: open[w].isError, open: hasAny(open[w], 'zqsegopen')[0] }])),
  };
  expect(seen).toEqual({
    hidden: keep({ as: { secret: false, refused: true }, remote: { secret: false, refused: true }, local: { secret: true, refused: false } }, REMOTE_READS),
    open: keep({ as: { isError: false, open: true }, remote: { isError: false, open: true }, local: { isError: false, open: true } }, REMOTE_READS),
  });
  return seen;
});

parityTest('get_page window of a segmented page refuses under --as while it holds a hidden bullet, as a remote member is refused; a page with only public bullets answers', {
  methods: ['readPageSnapshot', 'readAnyPageHiddenFromCaller', 'readSegmentTexts'],
  timeout: 600_000,
}, async engine => {
  const { member } = await seed(engine);
  const params = { body: 'window', lines: { from: 1, count: 12 } };
  const hidden = await threeWays(engine, member, 'get_page', { slug: SEGMENTED, ...params }, REMOTE_READS);
  const open = await threeWays(engine, member, 'get_page', { slug: SEGMENTED_OPEN, ...params }, REMOTE_READS);
  const seen = {
    hidden: Object.fromEntries(REMOTE_READS.map(w => [w, { secret: hasAny(hidden[w], 'zqsegsecret')[0], refused: refused(hidden[w]) }])),
    open: Object.fromEntries(REMOTE_READS.map(w => [w, { isError: open[w].isError, open: hasAny(open[w], 'zqsegopen')[0] }])),
  };
  expect(seen).toEqual({
    hidden: keep({ as: { secret: false, refused: true }, remote: { secret: false, refused: true }, local: { secret: true, refused: false } }, REMOTE_READS),
    open: keep({ as: { isError: false, open: true }, remote: { isError: false, open: true }, local: { isError: false, open: true } }, REMOTE_READS),
  });
  return seen;
});

parityTest('get_page around a chunk gives no hidden bullet text under --as, as for a remote member; the operator reads the chunk', {
  methods: ['readWindowChunk', 'getChunkWindows'],
}, async engine => {
  const { member, ids } = await seed(engine);
  const around = (id: number) => ({ body: 'window', around_chunk_id: id });
  const inline = await threeWays(engine, member, 'get_page', { slug: INLINE, ...around(ids.inline) }, REMOTE_READS);
  const continuation = await threeWays(engine, member, 'get_page', { slug: CHUNKS, ...around(ids.continuation) }, REMOTE_READS);
  const tail = await threeWays(engine, member, 'get_page', { slug: CHUNKS, ...around(ids.publicTail) }, REMOTE_READS);
  // A served Rust arm does not read a remote member's chunk window (readWindowChunk is not a remote read there).
  const seen = {
    inline: Object.fromEntries(REMOTE_READS.map(w => [w, hasAny(inline[w], 'zqinlinesecret', 'zqinlineopen')])),
    continuation: Object.fromEntries(REMOTE_READS.map(w => [w, secrets(continuation[w])])),
    tail: Object.fromEntries(REMOTE_READS.map(w => [w, [secrets(tail[w]), tail[w].text.includes('zqpublic601')]])),
  };
  const want = {
    inline: { as: [false, true], remote: [false, true], local: [true, true] },
    continuation: { as: false, remote: false, local: true },
    tail: { as: [false, true], remote: [false, true], local: [true, true] },
  };
  expect(seen).toEqual({ inline: keep(want.inline, REMOTE_READS), continuation: keep(want.continuation, REMOTE_READS), tail: keep(want.tail, REMOTE_READS) });
  return seen;
});

parityTest('search and query give no hidden continuation chunk under --as, as for a remote member; the public continuation chunk and the operator still show', {
  methods: ['getChunkWindows', 'searchKeyword'],
}, async engine => {
  const { member } = await seed(engine);
  const seen: Record<string, unknown> = {};
  for (const tool of ['search', 'query']) {
    const secret = await threeWays(engine, member, tool, { query: 'zqsecret300', limit: 10 });
    const open = await threeWays(engine, member, tool, { query: 'zqpublic600', limit: 10 });
    seen[tool] = {
      secret: Object.fromEntries(WHO.map(w => [w, secrets({ ...secret[w], text: secret[w].text.split('zqsecret300').join('') })])),
      open: Object.fromEntries(WHO.map(w => [w, [secrets(open[w]), open[w].text.includes('zqpublic601')]])),
    };
  }
  const want = { secret: { as: false, remote: false, local: true }, open: { as: [false, true], remote: [false, true], local: [false, true] } };
  expect(seen).toEqual({ search: want, query: want });
  return seen;
});

parityTest('the page the chunk resolver locates a chunk in hides the fact rows held from the member, under --as as for a remote member; the operator sees them', {
  methods: ['putPage', 'getChunkWindows', 'readFenceOverlayRows'],
}, async engine => {
  const { member } = await seed(engine);
  const fact: ParsedFact = { rowNum: 1, claim: 'Alice Example runs acme-example', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', validFrom: '2024-01-01', source: 'user', active: true };
  await importFromContent(engine, 'notes/asr-facts', `---\ntitle: Facts\ntype: note\n---\nAlice Example runs acme-example.\n\n## Facts\n\n${renderFactsTable([fact])}\n`, { noEmbed: true } as never);
  const id = (await engine.getPage('notes/asr-facts', { sourceId: 'default' }))!.id;
  const rows = () => [{ page_id: id, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Alice Example runs acme-example.' }];
  const read = engine.readFenceOverlayRows;
  const own = Object.prototype.hasOwnProperty.call(engine, 'readFenceOverlayRows');
  const asked: Record<Who, boolean[]> = { as: [], remote: [], local: [] };
  let who: Who = 'as';
  engine.readFenceOverlayRows = async (pg, incoming, opts) => { asked[who].push(opts.hideHeld); return read.call(engine, pg, incoming, opts); };
  try {
    const preview = await openAsPreview(engine, MEMBER, 'search', true);
    who = 'as';
    await preview.run(() => withoutHiddenCitationChunks({ ...preview.context({ remote: false, sourceId: 'default' }), engine } as never, rows()));
    who = 'remote';
    await withoutHiddenCitationChunks({ engine, remote: true, sourceId: 'default', auth: member } as never, rows());
    who = 'local';
    await withoutHiddenCitationChunks({ engine, remote: false, sourceId: 'default' } as never, rows());
  } finally { if (own) engine.readFenceOverlayRows = read; else delete (engine as { readFenceOverlayRows?: unknown }).readFenceOverlayRows; }
  const seen = Object.fromEntries(WHO.map(w => [w, { asked: asked[w].length > 0, allHidingHeld: asked[w].every(h => h === true) }]));
  // The trusted local caller returns before any read: nothing is asked for it.
  expect(seen).toEqual({ as: { asked: true, allHidingHeld: true }, remote: { asked: true, allHidingHeld: true }, local: { asked: false, allHidingHeld: true } });
  return seen;
});
