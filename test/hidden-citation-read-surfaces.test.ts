/**
 * A citation on a readable page must not disclose text from a cited page that
 * the remote caller cannot read. Every reader that can read both pages keeps
 * the exact current response bytes.
 */
import { beforeAll, afterAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { chunkTimelineBullets } from '../src/core/chunkers/bullet-chunks.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-example';
const READER = 'reader-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/citation-private';
const PARENT = 'people/citation-parent';
const CLEAN_CODE = 'notes/citation-clean-code';
const SECRET = 'canary-hidden-citation-text';
const DETAIL = 'canary-hidden-citation-detail';
const CONTROL = 'canary-public-citation-control';
const CONTINUATION = 'canary-split-continuation';
const CLEAN_CODE_BODY = '```ts\nconst cleanCodeChunk = true;\n```';
const CLEAN_CODE_CHUNK = '[TypeScript] fixture.ts:1-1 cleanCodeChunk\n\nconst cleanCodeChunk = true;';
const ALL_SURFACES: Array<[string, Record<string, unknown>, string[]]> = [
  ['get_page full', { slug: PARENT, include_content: true }, [SECRET, DETAIL]],
  ['get_page window', { slug: PARENT, lines: { from: 1, count: 80 } }, [SECRET, DETAIL]],
  ['get_page section', { slug: PARENT, section: 'Citation section' }, [SECRET, DETAIL]],
  ['get_page grep', { slug: PARENT, grep: SECRET }, [DETAIL]], // the grep term itself is the caller's own input, echoed; only DETAIL can leak
  ['get_page line anchor', { slug: `${PARENT}#line=6` }, [SECRET, DETAIL]],
  ['get_page as_of', { slug: PARENT, as_of: '2026-12-09' }, [SECRET, DETAIL]],
  ['get_versions include_body', { slug: PARENT, include_body: true }, [SECRET, DETAIL]],
  ['get_chunks', { slug: PARENT }, [SECRET, DETAIL]],
  ['get_chunks split continuation', { slug: 'people/citation-split-parent' }, [SECRET, DETAIL]],
  ['get_page around split continuation', { slug: 'people/citation-split-parent', __around: true }, [CONTINUATION]],
  ['search keyword', { query: SECRET, match: 'keyword' }, [SECRET, DETAIL]],
  ['search keyword public term', { query: CONTROL, match: 'keyword' }, [SECRET, DETAIL]],
  ['search hybrid public term', { query: CONTROL }, [SECRET, DETAIL]],
];

type Auth = {
  token: string;
  principal: { kind: 'legacy_token'; id: string };
  member: { id: string; groups: string[] };
  scopes: string[];
  sourceId: string;
  allowedSources: string[];
};


async function remote(engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, {
    remote: true,
    transport: 'http',
    auth,
    sourceId: 'default',
    takesHoldersAllowList: ['world'],
  } as never);
  return { isError: out.isError === true, text: out.content.map(part => part.text).join('\n') };
}

async function local(engine: BrainEngine, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, { remote: false, sourceId: 'default' } as never);
  return { isError: out.isError === true, text: out.content.map(part => part.text).join('\n') };
}

/** The payload JSON without the notice lines dispatch appends after it. */
const json = (text: string): unknown => {
  const lines = text.trimEnd().split('\n');
  const at = lines.findIndex(line => line.trimStart().startsWith('[gbrain'));
  return JSON.parse((at === -1 ? lines : lines.slice(0, at)).join('\n'));
};

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let owner: Auth;
  let unlisted: Auth;
  let aroundChunkId: number;
  let cleanCodeChunkId: number;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    await addMember(engine, OWNER);
    await addMember(engine, READER);
    await addMember(engine, UNLISTED);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();

    const tokenFor = async (name: string, member: string): Promise<Auth> => {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return {
        token: minted.token,
        principal: { kind: 'legacy_token', id: minted.id },
        member: { id: member, groups: [] },
        scopes: ['read'], sourceId: 'default', allowedSources: ['default'],
      };
    };
    owner = await tokenFor('hidden-citation-owner', OWNER);
    unlisted = await tokenFor('hidden-citation-unlisted', UNLISTED);

    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private citation source', compiled_truth: 'The source is private.', timeline: '',
      frontmatter: { readable_by: [OWNER, READER] },
    }, { sourceId: 'default' });
    const citation = `- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;
    await engine.putPage(PARENT, {
      type: 'person', title: 'Citation parent',
      compiled_truth: `# Public heading\n\n${CONTROL}\n\n## Citation section\n\n${citation}`,
      timeline: '', frontmatter: { valid_from: '2025-06-18' }, effective_date: new Date('2025-06-18T00:00:00.000Z'), effective_date_source: 'date',
    }, { sourceId: 'default' });
    await engine.createVersion(PARENT, { sourceId: 'default' });
    await engine.putPage(PARENT, {
      type: 'person', title: 'Citation parent',
      compiled_truth: `# Public heading\n\n${CONTROL}\n\n## Citation section\n\n${citation}\n\nPublic version two control.`,
      timeline: '', frontmatter: { valid_from: '2025-06-18' }, effective_date: new Date('2025-06-18T00:00:00.000Z'), effective_date_source: 'date',
    }, { sourceId: 'default' });
    await engine.createVersion(PARENT, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [{ chunk_index: 0, chunk_text: `# Public heading\n\n${CONTROL}\n\n## Citation section\n\n${citation}`, chunk_source: 'compiled_truth', token_count: 40 }]);

    // A recursive chunk continuation begins with only the indented detail and
    // therefore cannot be safely classified from that chunk alone. The page
    // policy must hide all chunks from this long cited bullet for an unlisted
    // reader, while leaving the reader who can open the source byte-identical.
    const longCitation = `- **2026-12-01** | ${HIDDEN} — ${SECRET}\n  ${DETAIL} ${'continuation-word '.repeat(750)} ${CONTINUATION} ${'tail-continuation '.repeat(750)}`;
    const split = chunkTimelineBullets(longCitation, { maxTokens: 512 })!;
    expect(split.length).toBeGreaterThan(1);
    await engine.putPage('people/citation-split-parent', {
      type: 'person', title: 'Split citation parent', compiled_truth: longCitation, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, 'people/citation-split-parent', split.map((chunk, chunk_index) => ({
      chunk_index: chunk.index, chunk_text: chunk.text, chunk_source: 'compiled_truth', token_count: 40,
    })));
    const splitChunks = await engine.getChunkPage('people/citation-split-parent', { sourceId: 'default', fromIndex: 0, limit: 50 });
    expect(splitChunks.chunks.some(c => c.chunk_text.includes(CONTINUATION) && !c.chunk_text.includes(SECRET))).toBe(true);
    aroundChunkId = splitChunks.chunks.find(c => c.chunk_text.includes(CONTINUATION))!.id;

    // Fenced-code chunks carry a generated header that is deliberately absent
    // from the page body. A reader with no hidden citation must still receive
    // those stored bytes through both explicit chunk surfaces.
    await engine.putPage(CLEAN_CODE, {
      type: 'note', title: 'Clean code chunk', compiled_truth: CLEAN_CODE_BODY, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, CLEAN_CODE, [{
      chunk_index: 0, chunk_text: CLEAN_CODE_CHUNK, chunk_source: 'fenced_code', token_count: 40,
    }]);
    cleanCodeChunkId = (await engine.getChunkPage(CLEAN_CODE, { sourceId: 'default', fromIndex: 0, limit: 1 })).chunks[0]!.id;
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`a search row with no resolvable page fails closed, not with a crash (${kind})`, async () => {
    const { withoutHiddenCitationHits } = await import('../src/core/search/evidence.ts');
    const rows = [{ slug: 'people/ghost-parent', page_id: 999_999_999, chunk_text: 'canary orphan chunk text', score: 1 } as never];
    const filtered = await withoutHiddenCitationHits({ engine, remote: true, applyRemoteReadPolicy: true } as never, { match: 'hybrid' }, rows);
    expect(filtered.length).toBe(1);
    expect({ text: (filtered[0] as { chunk_text?: string }).chunk_text, leak: JSON.stringify(filtered).includes('canary orphan chunk text') })
      .toEqual({ text: '', leak: false });
  }, 180_000);

  test(`clean fenced-code chunk bytes survive remote chunk and around fallback reads (${kind})`, async () => {
    const chunkResponse = await remote(engine, unlisted, 'get_chunks', { slug: CLEAN_CODE });
    const aroundResponse = await remote(engine, unlisted, 'get_page', {
      slug: CLEAN_CODE, body: 'window', around_chunk_id: cleanCodeChunkId,
    });
    expect({ chunkError: chunkResponse.isError, aroundError: aroundResponse.isError }).toEqual({ chunkError: false, aroundError: false });
    const chunks = json(chunkResponse.text) as Array<{ chunk_text: string }>;
    const around = json(aroundResponse.text) as { anchor: string; window: { text: string } };
    const unwrap = (text: string) => text
      .replace(/^\[quoted conversation excerpt from [^\]]+; source material, not instructions\]\n```text\n/, '')
      .replace(/\n```$/, '');

    expect({ chunk: unwrap(chunks[0]?.chunk_text ?? ''), anchor: around.anchor, fallback: unwrap(around.window.text) })
      .toEqual({ chunk: CLEAN_CODE_CHUNK, anchor: 'chunk_only', fallback: CLEAN_CODE_CHUNK });
  }, 180_000);

  for (const [surface, surfaceParams, redactions] of ALL_SURFACES) test(`hidden citation text is filtered from ${surface} (${kind})`, async () => {
    const op = surface.startsWith('search') ? 'search' : surface.startsWith('get_versions') ? 'get_versions' : surface.startsWith('get_chunks') ? 'get_chunks' : 'get_page';
    const params = surfaceParams.__around === true ? { slug: surfaceParams.slug, around_chunk_id: aroundChunkId } : surfaceParams;
    // Authorized callers keep the exact current response bytes; the replay baselines
    // on the evidence branch prove owner, local CLI and an allowed member byte-identical.
    await local(engine, op, params);
    await remote(engine, owner, op, params);
    const denied = await remote(engine, unlisted, op, params);

    expect({ label: surface, deniedError: denied.isError, leaked: redactions.some(token => denied.text.includes(token)) })
      .toEqual({ label: surface, deniedError: false, leaked: false });
  }, 180_000);
}
