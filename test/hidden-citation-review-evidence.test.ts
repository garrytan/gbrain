/** Regression coverage for the evidence filter's hidden-citation checks. */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withoutHiddenCitationHits } from '../src/core/search/evidence.ts';
import { readSegmentedWindows, type ConfirmedSegmentCites } from '../src/core/search/segmented-evidence.ts';
import { publishCitedSegmentedPage } from './helpers/page-body-fixtures.ts';
import type { SearchResult } from '../src/core/types.ts';

const OWNER = 'evidence-owner';
const HIDDEN = 'notes/evidence-private-source';
const VISIBLE = 'notes/evidence-public-source';
const SEGMENTED = 'notes/evidence-segmented-parent';
const SEGMENTED_VISIBLE = 'notes/evidence-segmented-visible-parent';
// A segmented parent whose rows carry the segmenter's citation marks (the hidden source is marked on its row).
const SEGMENTED_MARKED = 'notes/evidence-segmented-marked-parent';
const INLINE = 'notes/evidence-inline-parent';
const NEGATIVE_WITNESS = 'notes/evidence-negative-witness';
const TITLE_ONLY = 'notes/evidence-title-only-parent';
const CROSS = 'notes/evidence-cross-chunk';
const LANGUAGE = 'notes/evidence-language';
const DETAIL_ONLY = 'notes/evidence-detail';
const HANDLE = 'people/evidence-handle';
const SECRET = 'canary-review-hidden-citation';
const DETAIL = 'canary-review-hidden-detail';
const PUBLIC = 'public birch';

type Context = { engine: BrainEngine; remote: boolean; applyRemoteReadPolicy?: boolean };
const remote = (engine: BrainEngine): Context => ({ engine, remote: true, applyRemoteReadPolicy: true });

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({ engine: 'pglite' } as never);
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    await addMember(engine, OWNER);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private source', compiled_truth: 'private source', timeline: '', frontmatter: { readable_by: [OWNER] },
    }, { sourceId: 'default' });
    await engine.putPage(VISIBLE, {
      type: 'note', title: 'Public source', compiled_truth: 'public source', timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    const citation = `- **2026-12-09** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;
    await createSegmentedPage(engine, {
      slug: SEGMENTED,
      truth: `# Segmented parent\n\n${citation}\n\nvisible segmented control`,
      meta: { type: 'note', title: 'Segmented parent', frontmatter: {} },
    });
    await createSegmentedPage(engine, {
      slug: SEGMENTED_VISIBLE,
      truth: `# Segmented visible parent\n\n- **2026-12-09** | ${VISIBLE} — visible citation control`,
      meta: { type: 'note', title: 'Segmented visible parent', frontmatter: {} },
    });
    await publishCitedSegmentedPage(engine, SEGMENTED_MARKED, [
      { text: '# Segmented marked parent\nmarked public control\n', cite: [] },
      { text: `- **2026-12-09** | ${HIDDEN} — ${SECRET}\n`, cite: [HIDDEN] },
    ]);
    await engine.putPage(INLINE, {
      type: 'note', title: 'Inline parent', compiled_truth: `# Inline parent\n\n${PUBLIC}\n\n${citation}`, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, INLINE, [
      { chunk_index: 0, chunk_text: PUBLIC, chunk_source: 'compiled_truth' },
      { chunk_index: 1, chunk_text: `${SECRET} ${DETAIL}`, chunk_source: 'compiled_truth' },
    ]);
    await engine.putPage(NEGATIVE_WITNESS, {
      type: 'note', title: 'Negative witness', compiled_truth: `# Negative witness\n\n${PUBLIC}\n\n${citation}`, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, NEGATIVE_WITNESS, [
      { chunk_index: 0, chunk_text: `${PUBLIC}\n\n${citation}`, chunk_source: 'compiled_truth' },
    ]);
    await engine.putPage(TITLE_ONLY, {
      type: 'note', title: 'visible title-only witness', compiled_truth: `# No body witness\n\n${citation}`, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await engine.putPage(CROSS, { type: 'note', title: CROSS, compiled_truth: `alpha\n\nbeta\n\n${citation}`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, CROSS, [
      { chunk_index: 0, chunk_text: 'alpha', chunk_source: 'compiled_truth' },
      { chunk_index: 1, chunk_text: 'beta', chunk_source: 'compiled_truth' },
      { chunk_index: 2, chunk_text: `${SECRET} alpha beta`, chunk_source: 'compiled_truth' },
    ]);
    await engine.putPage(LANGUAGE, { type: 'note', title: LANGUAGE, compiled_truth: `typescript witness\n\n${citation}`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, LANGUAGE, [
      { chunk_index: 0, chunk_text: 'typescript witness', chunk_source: 'compiled_truth', language: 'python' },
      { chunk_index: 1, chunk_text: `${SECRET} typescript witness`, chunk_source: 'compiled_truth', language: 'typescript' },
    ]);
    await engine.putPage(DETAIL_ONLY, { type: 'note', title: DETAIL_ONLY, compiled_truth: citation, timeline: 'timeline-only witness', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, DETAIL_ONLY, [
      { chunk_index: 0, chunk_text: 'timeline-only witness', chunk_source: 'timeline' },
      { chunk_index: 1, chunk_text: `${SECRET} timeline-only witness`, chunk_source: 'compiled_truth' },
    ]);
    await engine.putPage(HANDLE, { type: 'note', title: HANDLE, compiled_truth: citation, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, HANDLE, [{ chunk_index: 0, chunk_text: SECRET, chunk_source: 'compiled_truth' }]);
  }, 180_000);

  afterAll(async () => { await close(); });

  test(`segmented hidden citations redact remote rows and preserve readable bytes (${kind})`, async () => {
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [SEGMENTED]);
    const rows = [{ slug: SEGMENTED, page_id: page!.id, title: 'Segmented parent', chunk_text: SECRET, score: 1 } as SearchResult];

    const readable = await withoutHiddenCitationHits({ engine, remote: false } as never, { match: 'keyword', query: SECRET }, rows);
    expect(readable).toEqual(rows);
    expect(readable[0]).toBe(rows[0]);

    const denied = await withoutHiddenCitationHits(remote(engine) as never, { match: 'hybrid' }, rows);
    expect({ rows: denied.length, text: denied[0]?.chunk_text, leak: JSON.stringify(denied).includes(SECRET) })
      .toEqual({ rows: 1, text: '', leak: false });

    const [visibleSegmented] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [SEGMENTED_VISIBLE]);
    const allReadable = [{ slug: SEGMENTED_VISIBLE, page_id: visibleSegmented!.id, title: 'Segmented visible parent', chunk_text: 'visible citation control', score: 1 } as SearchResult];
    // A page stored in segments is read only by the brain owner: it is closed to anyone else, whatever it cites.
    const closed = await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: 'visible citation control' }, allReadable);
    expect(closed.map(r => r.chunk_text)).not.toContain('visible citation control');
    const unchanged = await withCallerAccess({ owner: true }, () => withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: 'visible citation control' }, allReadable));
    expect(unchanged).toEqual(allReadable);
    expect(unchanged[0]).toBe(allReadable[0]);
  }, 180_000);

  /**
   * assemble_evidence reads a segmented page's windows under a pin, records the citation sources of the body it
   * confirmed, and the hidden-citation filter judges the delivered rows from that record. A newer generation can land
   * after the pin confirm; the spy stands in for it by answering any unpinned manifest read of the page with a clean
   * page's manifest. The filter must judge the confirmed body, never the newer one.
   */
  async function confirmedThenNewer(slug: string, text: string, owner = false) {
    const [page] = await engine.executeRaw<{ id: number; revision: string }>('SELECT id, knowledge_revision::text AS revision FROM pages WHERE slug=$1', [slug]);
    const [clean] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [SEGMENTED_VISIBLE]);
    const confirmed: ConfirmedSegmentCites = new Map();
    await readSegmentedWindows(engine, { page_id: page!.id, slug, source_id: 'default', type: 'note', revision: page!.revision, sealed: true, segmented: true,
      compiled_truth: '', timeline: '', max_chunk_index: 0, chunks: [], row_limited: false }, [],
      { unit: 'page', radius: 0, includeTimeline: true, confirmedCites: confirmed });
    const readManifest = engine.readManifest.bind(engine);
    const spy = spyOn(engine, 'readManifest').mockImplementation(((pageId: number, opts?: Parameters<BrainEngine['readManifest']>[1]) =>
      readManifest(pageId === page!.id && opts?.generation === undefined ? clean!.id : pageId, opts)) as BrainEngine['readManifest']);
    try {
      const rows = [{ slug, page_id: page!.id, title: slug, chunk_text: text, score: 1 } as SearchResult];
      return await withCallerAccess(owner ? { owner: true } : {}, () => withoutHiddenCitationHits(remote(engine) as never, { match: 'hybrid' }, rows, confirmed));
    } finally {
      spy.mockRestore();
    }
  }

  test(`a confirmed body that cites a hidden source fails closed even when a newer generation is clean (${kind})`, async () => {
    const shown = await confirmedThenNewer(SEGMENTED_MARKED, SECRET);
    expect({ rows: shown.length, text: shown[0]?.chunk_text, leak: JSON.stringify(shown).includes(SECRET) }).toEqual({ rows: 1, text: '', leak: false });
  }, 180_000);

  test(`a confirmed body the manifest cannot judge is scanned at its own generation, not the newer one (${kind})`, async () => {
    const shown = await confirmedThenNewer(SEGMENTED, SECRET);
    expect({ rows: shown.length, text: shown[0]?.chunk_text, leak: JSON.stringify(shown).includes(SECRET) }).toEqual({ rows: 1, text: '', leak: false });
    // Control: a confirmed unjudged body that cites only readable pages keeps its bytes for the owner, and is closed to anyone else.
    const closed = await confirmedThenNewer(SEGMENTED_VISIBLE, 'visible citation control');
    expect(closed.map(r => r.chunk_text)).toEqual(['']);
    const kept = await confirmedThenNewer(SEGMENTED_VISIBLE, 'visible citation control', true);
    expect(kept.map(r => r.chunk_text)).toEqual(['visible citation control']);
  }, 180_000);

  test(`a segmented page is closed to a non-owner without reading any of its body (${kind})`, async () => {
    const segmentedModule = await import('../src/core/page-window/segmented.ts');
    const original = segmentedModule.segmentedReadDocument;
    let projectionReads = 0;
    const projectionSpy = spyOn(segmentedModule, 'segmentedReadDocument').mockImplementation(async (e, body) => { projectionReads++; return original(e, body); });
    const segmentReads: number[] = [];
    const readTexts = engine.readSegmentTexts.bind(engine);
    const textSpy = spyOn(engine, 'readSegmentTexts').mockImplementation(async (sourceId, shas) => { segmentReads.push(shas.length); return readTexts(sourceId, shas); });
    try {
      const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [SEGMENTED]);
      const segments = (await engine.readManifest(page!.id)).length;
      const rows = [
        { slug: SEGMENTED, page_id: page!.id, title: 'Segmented parent', chunk_text: SECRET, score: 1 } as SearchResult,
        { slug: SEGMENTED, page_id: page!.id, title: 'Segmented parent', chunk_text: 'visible segmented control', score: 1 } as SearchResult,
      ];
      const denied = await withoutHiddenCitationHits(remote(engine) as never, { match: 'hybrid' }, rows);
      // The page is stored in segments and the reader is not the brain owner, so every row of it fails closed (no text)
      // with no scan: no segment text is read and no projected document is built.
      expect({ texts: denied.map(r => r.chunk_text), leak: JSON.stringify(denied).includes(SECRET), projectionReads, segmentReads })
        .toEqual({ texts: ['', ''], leak: false, projectionReads: 0, segmentReads: [] });
      expect(segments).toBeGreaterThan(0);
    } finally {
      textSpy.mockRestore();
      projectionSpy.mockRestore();
    }
  }, 180_000);

  test(`keyword recheck preserves visible websearch OR phrases and exclusions, plus CJK OR (${kind})`, async () => {
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [INLINE]);
    const rows = [{ slug: INLINE, page_id: page!.id, title: 'Inline parent', chunk_text: `${SECRET} ${DETAIL}`, score: 1 } as SearchResult];

    const websearch = await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: `"${PUBLIC}" OR nowhere -forbidden` }, rows);
    expect({ rows: websearch.length, text: websearch[0]?.chunk_text, leak: JSON.stringify(websearch).includes(SECRET) })
      .toEqual({ rows: 1, text: '', leak: false });

    const cjkRows = [{ ...rows[0]!, chunk_text: SECRET }];
    await engine.putPage('notes/evidence-cjk-parent', {
      type: 'note', title: 'CJK parent', compiled_truth: `공개 텍스트 또는 사과\n\n- **2026-12-09** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, 'notes/evidence-cjk-parent', [
      { chunk_index: 0, chunk_text: '공개 텍스트 또는 사과', chunk_source: 'compiled_truth' },
      { chunk_index: 1, chunk_text: `${SECRET} ${DETAIL}`, chunk_source: 'compiled_truth' },
    ]);
    const [cjk] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', ['notes/evidence-cjk-parent']);
    cjkRows[0]!.slug = 'notes/evidence-cjk-parent';
    cjkRows[0]!.page_id = cjk!.id;
    const cjkVisible = await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: '없는말 OR 사과' }, cjkRows);
    expect(cjkVisible).toHaveLength(1);
    expect(cjkVisible[0]!.chunk_text).toBe('');
  }, 180_000);

  const selectedHidden = (page: { id: number }, slug: string, title: string) =>
    [{ slug, page_id: page.id, title, chunk_text: `${SECRET} ${DETAIL}`, score: 1 } as SearchResult];

  test(`keyword evidence keeps a page with an alternate visible body witness (${kind})`, async () => {
    const [inline, segmented, titleOnly] = await Promise.all([INLINE, SEGMENTED, TITLE_ONLY].map(async slug =>
      (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [slug]))[0]!));

    const alternateWitness = await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: PUBLIC },
      selectedHidden(inline, INLINE, 'Inline parent'));
    expect({ rows: alternateWitness.length, text: alternateWitness[0]?.chunk_text, leak: JSON.stringify(alternateWitness).includes(SECRET) })
      .toEqual({ rows: 1, text: '', leak: false });
  }, 180_000);

  test(`keyword evidence finds a visible witness when only the hidden citation matches an exclusion (${kind})`, async () => {
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [NEGATIVE_WITNESS]);
    const raw = `${PUBLIC}\n\n- **2026-12-09** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;
    const candidateRows = [{ slug: NEGATIVE_WITNESS, page_id: page!.id, title: 'Negative witness', chunk_text: raw, score: 1 } as SearchResult];
    Object.defineProperty(candidateRows, '__keywordCandidateSuperset', { value: true });
    const visible = await withoutHiddenCitationHits(remote(engine) as never,
      { match: 'keyword', query: `${PUBLIC} -${SECRET}`, __keywordCandidateSuperset: true },
      candidateRows);

    expect({ rows: visible.length, text: visible[0]?.chunk_text, leak: JSON.stringify(visible).includes(SECRET) })
      .toEqual({ rows: 1, text: `${PUBLIC}\n`, leak: false });
  }, 180_000);

  test(`keyword evidence requires a visible matching projected chunk for segmented pages (${kind})`, async () => {
    const [segmented] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [SEGMENTED]);
    const segmentedWitness = await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: 'visible segmented control' },
      selectedHidden(segmented, SEGMENTED, 'Segmented parent'));
    expect(segmentedWitness).toEqual([]);
  }, 180_000);

  test(`keyword evidence does not use a title-only witness (${kind})`, async () => {
    const [titleOnly] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [TITLE_ONLY]);
    const titleWitness = await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: 'visible title-only witness' },
      selectedHidden(titleOnly, TITLE_ONLY, 'visible title-only witness'));
    expect(titleWitness).toEqual([]);
  }, 180_000);

  test(`CJK evidence witness matches strict ILIKE case semantics (${kind})`, async () => {
    const [inline] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [INLINE]);
    const cjkCaseInsensitive = await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: '없는말 OR BIRCH' },
      selectedHidden(inline, INLINE, 'Inline parent'));
    expect({ rows: cjkCaseInsensitive.length, text: cjkCaseInsensitive[0]?.chunk_text, leak: JSON.stringify(cjkCaseInsensitive).includes(SECRET) })
      .toEqual({ rows: 1, text: '', leak: false });
  }, 180_000);

  const exactRow = async (slug: string, text: string) => {
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [slug]);
    return [{ slug, page_id: page!.id, title: slug, chunk_text: text, score: 1 } as SearchResult];
  };

  test(`keyword evidence does not synthesize strict matches across chunks (${kind})`, async () => {
    expect(await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: 'alpha beta' },
      await exactRow(CROSS, `${SECRET} alpha beta`))).toEqual([]);
  }, 180_000);

  test(`keyword evidence preserves the strict language chunk filter (${kind})`, async () => {
    expect(await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: 'typescript witness', __keywordOpts: { language: 'typescript' } },
      await exactRow(LANGUAGE, `${SECRET} typescript witness`))).toEqual([]);
  }, 180_000);

  test(`keyword evidence preserves the strict detail chunk filter (${kind})`, async () => {
    expect(await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: 'timeline-only witness', __keywordOpts: { detail: 'low' } },
      await exactRow(DETAIL_ONLY, `${SECRET} timeline-only witness`))).toEqual([]);
  }, 180_000);

  test(`keyword evidence retains strict slug-handle pages (${kind})`, async () => {
    const handleWitness = await withoutHiddenCitationHits(remote(engine) as never, { match: 'keyword', query: 'evidence-handle' },
      await exactRow(HANDLE, SECRET));
    expect({ rows: handleWitness.length, text: handleWitness[0]?.chunk_text, leak: JSON.stringify(handleWitness).includes(SECRET) })
      .toEqual({ rows: 1, text: '', leak: false });
  }, 180_000);

  test(`saved facts with synthetic page id zero retain their bytes beside real pages (${kind})`, async () => {
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [INLINE]);
    const fact = {
      result_type: 'fact', fact_id: '7', fact_row: { id: 7, valid_from: null, valid_until: null },
      slug: 'facts/7', page_id: 0, title: 'Saved fact', chunk_text: 'Saved fact: byte-identical control', score: 1,
    } as SearchResult;
    const pageRow = { slug: INLINE, page_id: page!.id, title: 'Inline parent', chunk_text: PUBLIC, score: 0.5 } as SearchResult;
    const rows = [fact, pageRow];

    const filtered = await withoutHiddenCitationHits(remote(engine) as never, { match: 'hybrid' }, rows);
    expect(filtered).toEqual(rows);
    expect(filtered[0]).toBe(fact);
  }, 180_000);
}
