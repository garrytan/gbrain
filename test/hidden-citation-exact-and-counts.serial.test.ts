/**
 * Carbon round-3 read surfaces: `search_exact` snippets, the entity-card and
 * reflex-pointer synopses, the proactive brief's edit narrative, the `query`
 * image-similarity branch and the keyword match count must not disclose (or
 * confirm) text from a cited page a remote caller cannot read. Every caller
 * who can read both pages keeps the exact current bytes.
 */
import { beforeAll, afterAll, expect, mock, test } from 'bun:test';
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

const OWNER = 'owner-example';
const READER = 'reader-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/citation-private';
const PARENT = 'people/citation-parent';
const BRIEF_PARENT = 'people/citation-brief-parent';
const REFLEX_PARENT = 'people/citation-reflex-parent';
const IMAGE_PARENT = 'photos/citation-image';
const SECRET = 'canary-hidden-citation-text';
const DETAIL = 'canary-hidden-citation-detail';
const SECRET_BRIEF = 'canary-hidden-brief-text';
const CONTROL = 'canary-public-control';
const PHRASE = 'phraseword';

const CITATION = `- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL} ${PHRASE} in citation`;
const PARENT_BODY = `# Public heading\n\n${CITATION}\n\npublic lead line with ${PHRASE} here. ${CONTROL}`;

type Auth = {
  token: string;
  principal: { kind: 'legacy_token'; id: string };
  member: { id: string; groups: string[] };
  scopes: string[];
  sourceId: string;
  allowedSources: string[];
};

type Call = { isError: boolean; text: string; meta: Record<string, unknown> };
type ExactResponse = { slug: string; matching_chunks: number; snippets: Array<{ text: string }> };

async function call(engine: BrainEngine, auth: Auth | null, name: string, params: Record<string, unknown>): Promise<Call> {
  const out = await dispatchToolCall(engine, name, params, (auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as never);
  return { isError: out.isError === true, text: out.content.map(part => part.text).join('\n'), meta: (out as { _meta?: Record<string, unknown> })._meta ?? {} };
}

const remote = (engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) => call(engine, auth, name, params);
const local = (engine: BrainEngine, name: string, params: Record<string, unknown>) => call(engine, null, name, params);

/** The payload JSON without the notice lines dispatch appends after it. */
const json = (text: string): unknown => {
  const lines = text.trimEnd().split('\n');
  const at = lines.findIndex(l => l.trimStart().startsWith('[gbrain'));
  return JSON.parse((at === -1 ? lines : lines.slice(0, at)).join('\n'));
};

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let owner: Auth;
  let unlisted: Auth;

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
    owner = await tokenFor('citation-exact-owner', OWNER);
    unlisted = await tokenFor('citation-exact-unlisted', UNLISTED);

    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private citation source', compiled_truth: 'The source is private.', timeline: '',
      frontmatter: { readable_by: [OWNER, READER] },
    }, { sourceId: 'default' });
    await engine.putPage(PARENT, {
      type: 'person', title: 'Citation parent', compiled_truth: PARENT_BODY, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [
      { chunk_index: 0, chunk_text: `# Public heading\n\n${CITATION}`, chunk_source: 'compiled_truth', token_count: 40 },
      { chunk_index: 1, chunk_text: `public lead line with ${PHRASE} here. ${CONTROL}`, chunk_source: 'compiled_truth', token_count: 40 },
    ]);

    // The brief's edit arm reports the narrative lines a newest revision added: a revision that adds the
    // citation bullet is the leak, so this page gains it in its second version.
    await engine.putPage(BRIEF_PARENT, {
      type: 'person', title: 'Brief citation parent', compiled_truth: '# Brief page\n\npublic brief lead.', timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await engine.createVersion(BRIEF_PARENT, { sourceId: 'default' });
    await engine.putPage(BRIEF_PARENT, {
      type: 'person', title: 'Brief citation parent', compiled_truth: `# Brief page\n\npublic brief lead.\n\nA fresh public line for round three.\n\n## Citation section\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET_BRIEF}\n  ${DETAIL} brief`, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });

    // The reflex resolver's arms and activation reads answer from plain page rows (retrieval-reflex-row-order
    // seeds the same way), so the pointer fixture is a direct row.
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES
        ('default', '${REFLEX_PARENT}', 'person', 'Citation Parent', $1)`, [`${CITATION}\n\npublic reflex lead line.`]);

    // The image-similarity branch reads the page's chunks directly, citation text included.
    const vec = new Float32Array(1024).map((_, i) => (i + 500) / 1024);
    await engine.putPage(IMAGE_PARENT, {
      type: 'image', page_kind: 'image', title: 'Citation image', compiled_truth: PARENT_BODY, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, IMAGE_PARENT, [
      { chunk_index: 0, chunk_text: PARENT_BODY, chunk_source: 'image_asset', embedding_image: vec, modality: 'image', token_count: 40 },
    ]);

    mock.module('../src/core/ai/gateway.ts', () => ({
      embedMultimodal: async () => [new Float32Array(1024).map((_, i) => (i + 499) / 1024)],
    }));
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`search_exact keeps a snippet's hidden citation text from a remote caller (${kind})`, async () => {
    const allowed = await local(engine, 'search_exact', { phrase: PHRASE });
    const ownerRemote = await remote(engine, owner, 'search_exact', { phrase: PHRASE });
    const allowedMatch = (json(allowed.text) as { matches: ExactResponse[] }).matches.find(m => m.slug === PARENT)!;
    const ownerMatch = (json(ownerRemote.text) as { matches: ExactResponse[] }).matches.find(m => m.slug === PARENT)!;
    // Callers who can read every citation keep the exact current bytes: both snippets, both chunk counts
    // (a remote row also carries the transcript quote fence, so local and owner-remote shapes differ by design).
    expect(allowedMatch.matching_chunks).toEqual(2);
    expect(allowedMatch.snippets.some(sn => sn.text.includes(SECRET))).toBe(true);
    expect(ownerMatch.matching_chunks).toEqual(2);
    expect(ownerMatch.snippets.some(sn => sn.text.includes(SECRET))).toBe(true);

    const denied = await remote(engine, unlisted, 'search_exact', { phrase: PHRASE });
    expect(denied.isError).toBe(false);
    const match = (json(denied.text) as { matches: ExactResponse[] }).matches.find(m => m.slug === PARENT)!;
    expect(match.matching_chunks).toEqual(ownerMatch.matching_chunks - 1);
    expect(denied.text).not.toContain(SECRET);
    expect(denied.text).not.toContain(DETAIL);
  }, 180_000);

  test(`search_exact hides a page whose phrase matches only hidden citation text (${kind})`, async () => {
    const ownerRemote = await remote(engine, owner, 'search_exact', { phrase: SECRET });
    expect((json(ownerRemote.text) as { matches: ExactResponse[] }).matches.some(m => m.slug === PARENT)).toBe(true);
    const denied = await remote(engine, unlisted, 'search_exact', { phrase: SECRET });
    expect(denied.isError).toBe(false);
    expect(denied.text).not.toContain(DETAIL); // DETAIL only exists inside the hidden citation; the phrase itself is the caller's echoed input
    expect((json(denied.text) as { matches: ExactResponse[] }).matches.some(m => m.slug === PARENT)).toBe(false);
  }, 180_000);

  test(`keyword-mode search count does not count a hidden-only match for a remote caller (${kind})`, async () => {
    const allowed = await local(engine, 'search', { query: SECRET, match: 'keyword' });
    const denied = await remote(engine, unlisted, 'search', { query: SECRET, match: 'keyword' });
    expect(denied.isError).toBe(false);
    expect(denied.text).not.toContain(PARENT);
    expect(denied.text).not.toContain(SECRET);
    expect((json(allowed.text) as Array<{ slug: string }>).some(r => r.slug === PARENT)).toBe(true);
    const meta = ((denied.meta.retrieval ?? denied.meta) as { total?: number; keyword_total?: number });
    expect([meta.total, meta.keyword_total]).toContain(0);
  }, 180_000);

  test(`image search keeps hidden citation text from a remote caller (${kind})`, async () => {
    const image = Buffer.from('not a real image').toString('base64');
    const allowed = await local(engine, 'query', { image, image_mime: 'image/png' });
    const ownerRemote = await remote(engine, owner, 'query', { image, image_mime: 'image/png' });
    expect(allowed.isError).toBe(false);
    const allowedRow = (json(allowed.text) as Array<{ slug: string; chunk_text?: string }>).find(r => r.slug === IMAGE_PARENT)!;
    const ownerRow = (json(ownerRemote.text) as Array<{ slug: string; chunk_text?: string }>).find(r => r.slug === IMAGE_PARENT)!;
    expect(allowedRow.chunk_text).toContain(SECRET);
    const unwrap = (t?: string) => t
      ?.replace(/^\[quoted conversation excerpt from [^\]]+; source material, not instructions\]\n```text\n/, '')
      .replace(/\n```$/, '');
    expect(unwrap(ownerRow.chunk_text)).toEqual(unwrap(allowedRow.chunk_text));

    const denied = await remote(engine, unlisted, 'query', { image, image_mime: 'image/png' });
    expect(denied.isError).toBe(false);
    expect(denied.text).not.toContain(SECRET);
    expect(denied.text).not.toContain(DETAIL);
  }, 180_000);

  test(`entity card summary keeps hidden citation text from a remote caller (${kind})`, async () => {
    const allowed = await local(engine, 'entity', { name: PARENT });
    const ownerRemote = await remote(engine, owner, 'entity', { name: PARENT });
    const summaryOf = (call: Call) => ((json(call.text) as { card: { summary: string } }).card.summary);
    expect(summaryOf(ownerRemote)).toEqual(summaryOf(allowed));
    expect(summaryOf(allowed).includes(SECRET)).toBe(true);

    const denied = await remote(engine, unlisted, 'entity', { name: PARENT });
    expect(denied.isError).toBe(false);
    expect(denied.text).not.toContain(SECRET);
    expect(denied.text).not.toContain(DETAIL);
  }, 180_000);

  test(`reflex pointer synopsis keeps hidden citation text from a remote caller (${kind})`, async () => {
    const { resolveEntitiesToPointers } = await import('../src/core/context/retrieval-reflex.ts');
    const candidates = [{ display: 'Citation Parent', query: 'Citation Parent' }];
    const localBlock = await resolveEntitiesToPointers(engine, 'default', candidates, { excludePrivate: true });
    expect(localBlock?.pointers.some(p => p.synopsis.includes(SECRET))).toBe(true);
    const remoteBlock = await resolveEntitiesToPointers(engine, 'default', candidates, { excludePrivate: true, forCaller: true });
    expect(remoteBlock?.pointers.length).toBe(1);
    expect(remoteBlock!.pointers[0]!.synopsis.includes(SECRET)).toBe(false);
    expect(remoteBlock!.pointers[0]!.synopsis.includes(DETAIL)).toBe(false);
  }, 180_000);

  test(`proactive brief edit narrative keeps hidden citation text from a remote caller (${kind})`, async () => {
    const { assembleBrief } = await import('../src/core/context/proactive-brief.ts');
    const counterparties = [{ slug: BRIEF_PARENT, source_id: 'default', display: 'Brief Citation Parent', confidence: 1 }];
    const localBrief = await assembleBrief(engine, { trigger: 'lexicon', counterparties, local: true, clock: { now: Date.now(), stopAt: Date.now() + 10_000 } });
    expect(localBrief?.text.includes(SECRET_BRIEF)).toBe(true);
    // The remote brief keeps the edit item's visible lines and loses the citation lines whole.
    const remoteBrief = await assembleBrief(engine, { trigger: 'lexicon', counterparties, local: false, clock: { now: Date.now(), stopAt: Date.now() + 10_000 } });
    expect(remoteBrief?.text.includes('fresh public line')).toBe(true);
    expect(remoteBrief!.text.includes(SECRET_BRIEF)).toBe(false);
    expect(remoteBrief!.text.includes(DETAIL)).toBe(false);
  }, 180_000);
}
