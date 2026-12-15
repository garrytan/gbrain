/**
 * A segmented page's per-segment citation metadata (entry_state.cite, derived by the segmenter) must name an inline
 * citation in the prose right after a fenced code block that holds a blank line. The blank line used to split the
 * paragraph group, so the closing fence read as an opener and the prose after it as code: the segment recorded no
 * source, the read guard trusted that, and a remote partial read delivered the hidden citation's text. The read is now
 * refused (segmented_page_owner_only).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { segmentString } from '../src/core/page-body/segmenter.ts';
import { initialEntryState } from '../src/core/page-body/entry-state.ts';
import { scanCitations, unitSources } from '../src/core/timeline-source-blocks.ts';
import { importSegmented, pageContent } from './helpers/segmented-privacy-fixture.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';

const OWNER = 'fencecite-owner';
const HIDDEN = 'notes/fencecite-private-source';
const SECRET = 'canary-fencecite-after-fence';
const FENCED = 'notes/fencecite-fenced-seg';
const CONTROL = 'notes/fencecite-plain-seg';
const NBSP_FENCED = 'notes/fencecite-nbsp-seg';
const BOM_FENCED = 'notes/fencecite-bom-seg';
const NEL_FENCED = 'notes/fencecite-nel-seg';
const NEL_INLINE = 'notes/fencecite-nel-inline';
const NBSP_SECRET = 'canary-fencecite-after-nbsp-closer';
const BOM_SECRET = 'canary-fencecite-after-bom-closer';
const NEL_SECRET = 'canary-fencecite-after-nel-closer';
const getPage = operations.find(o => o.name === 'get_page')!;

// The segment metadata must name every source the inline-page scan (CitationScan) names, for any mix of fences and prose.
test('segment citation metadata covers what the page-wide citation scan finds, over generated fence layouts', () => {
  const pool = ['```', '~~~', '````', '```js', '~~~ x', '``` a`b', ' ```', '    ```', '', '', 'prose', 'P [Source: notes/a, 2026-01-01]',
    'Q [Source: notes/b, 2026-01-02]', '> quote [Source: notes/c, 2026-01-03]', '- 2026-01-01: bullet [Source: notes/d, 2026-01-04]'];
  let seed = 12345;
  const next = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const missing: string[] = [];
  for (let i = 0; i < 1500; i++) {
    const text = Array.from({ length: 3 + Math.floor(next() * 10) }, () => pool[Math.floor(next() * pool.length)]!).join('\n') + '\n';
    const segments = segmentString(text, initialEntryState({ region: 'truth' }), { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' });
    if (segments.some(segment => segment.cite === null)) continue; // unjudgeable: the read falls back to the stream scan
    const named = new Set(segments.flatMap(segment => segment.cite!));
    const lost = [...unitSources(scanCitations(text).units)].filter(source => !named.has(source));
    if (lost.length) missing.push(`${JSON.stringify(text)} lost ${lost.join(',')}`);
  }
  expect(missing).toEqual([]);
});

// A closing fence followed by whitespace the page-wide scan trims (a non-breaking space, a BOM) closes it there, though the
// CommonMark walk the region scan carries still reads code: the segment record must follow the scan.
test('segment citation metadata covers the page-wide scan when a closing fence line ends in other whitespace', () => {
  const closers = ['``` ', '``` ', '```\u0085', '```﻿', '~~~ ', '~~~ ', '```\t', '```  ', '```` ', '~~~﻿', ' ``` ', '``` '];
  const pool = ['```', '~~~', '````', '```js', '~~~ x', ' ```', '', '', 'prose', 'code line', ...closers, ...closers,
    'P [Source: notes/a, 2026-01-01]', 'Q [Source: notes/b, 2026-01-02]', '> quote [Source: notes/c, 2026-01-03]', '- 2026-01-01: bullet [Source: notes/d, 2026-01-04]'];
  let seed = 987654321;
  const next = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const missing: string[] = [];
  let judged = 0;
  for (let i = 0; i < 1500; i++) {
    const text = Array.from({ length: 4 + Math.floor(next() * 10) }, () => pool[Math.floor(next() * pool.length)]!).join('\n') + '\n';
    const segments = segmentString(text, initialEntryState({ region: 'truth' }), { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' });
    if (segments.some(segment => segment.cite === null)) continue;
    judged++;
    const named = new Set(segments.flatMap(segment => segment.cite!));
    const lost = [...unitSources(scanCitations(text).units)].filter(source => !named.has(source));
    if (lost.length) missing.push(`${JSON.stringify(text)} lost ${lost.join(',')}`);
  }
  expect(judged).toBeGreaterThan(1000);
  expect(missing).toEqual([]);
});

test('segment citation metadata covers the page-wide scan across LF and CRLF line endings and whitespace closers', () => {
  const closers = ['``` ', '``` ', '```﻿', '~~~ ', '```\t'];
  const pool = ['```', '~~~', '', 'prose', 'code line', ...closers, 'P [Source: notes/a, 2026-01-01]', 'Q [Source: notes/b, 2026-01-02]'];
  const terms = ['\n', '\n', '\r\n'];
  let seed = 424242;
  const next = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const missing: string[] = [];
  for (let i = 0; i < 1500; i++) {
    const count = 4 + Math.floor(next() * 10);
    let text = '';
    for (let j = 0; j < count; j++) text += pool[Math.floor(next() * pool.length)]! + terms[Math.floor(next() * terms.length)]!;
    const segments = segmentString(text, initialEntryState({ region: 'truth' }), { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' });
    if (segments.some(segment => segment.cite === null)) continue;
    const named = new Set(segments.flatMap(segment => segment.cite!));
    const lost = [...unitSources(scanCitations(text).units)].filter(source => !named.has(source));
    if (lost.length) missing.push(`${JSON.stringify(text)} lost ${lost.join(',')}`);
  }
  expect(missing).toEqual([]);
});

// U+0085 (next line) is not whitespace to JavaScript's trim() nor to CommonMark, so a fence line ending in it closes no
// fence under either rule: the prose after it stays code, its [Source:] is not a citation, and the record must still
// agree with the page-wide scan.
test('a fence line ending in U+0085 closes no fence, and the segment record agrees with the page-wide scan', () => {
  const text = ['Intro.', '', '```', 'code', '```\u0085', 'Prose [Source: notes/hidden, 2026-01-01]', '', 'tail', ''].join('\n');
  const cites = (t: string) => segmentString(t, initialEntryState({ region: 'truth' }), { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' }).map(segment => segment.cite);
  expect('```\u0085'.trim()).toBe('```\u0085');
  expect([...unitSources(scanCitations(text).units)]).toEqual([]);
  expect(cites(text)).toEqual([[]]);
  const closed = text.replace('```\u0085', '```\u00a0');
  expect([...unitSources(scanCitations(closed).units)]).toEqual(['notes/hidden']);
  expect(cites(closed)).toEqual([['notes/hidden']]);
});

// The scan's fence state crosses segment cuts too: forced cuts at a long line, and a long line that may itself be a fence line.
test('segment citation metadata covers the page-wide scan across forced cuts and long lines', () => {
  const long = 'x'.repeat(1024 * 1024 + 10);
  const pool = ['```', '``` ', '~~~ ', '', 'prose', 'P [Source: notes/a, 2026-01-01]', 'Q [Source: notes/b, 2026-01-02]', '```' + long, long, '~~~' + long + '`'];
  let seed = 31337;
  const next = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const missing: string[] = [];
  for (let i = 0; i < 120; i++) {
    const text = Array.from({ length: 4 + Math.floor(next() * 7) }, () => pool[Math.floor(next() * pool.length)]!).join('\n') + '\n';
    const segments = segmentString(text, initialEntryState({ region: 'truth' }), { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' });
    // A segment with no record is unjudgeable and falls back to the stream scan; every other segment must name each source
    // the scan finds in a unit that lies wholly inside it.
    for (const unit of scanCitations(text).units) {
      const home = segments.find(segment => segment.lineStart <= unit.start && unit.end <= segment.lineStart + segment.lineCount);
      if (!home || home.cite === null) continue;
      const lost = unit.sources.filter(source => !home.cite!.includes(source));
      if (lost.length) missing.push(`${JSON.stringify(text.replaceAll(long, '<long>'))} lost ${lost.join(',')} at line ${unit.start}`);
    }
  }
  expect(missing).toEqual([]);
});

// The scan's fence state crosses segment cuts: a cut can fall where the scan holds a fence open and the CommonMark walk does not.
test('segment citation metadata covers the page-wide scan across segment cuts', () => {
  const filler = 'Filler paragraph of ordinary prose.\n\n'.repeat(11_000).slice(0, -2);
  const pool = ['```', '```\u00a0', '```\ufeff', '~~~ ', '', 'prose', 'P [Source: notes/a, 2026-01-01]', 'Q [Source: notes/b, 2026-01-02]', filler, filler];
  let seed = 2718281;
  const next = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const missing: string[] = [];
  let laterJudged = 0;
  const resumedDiffers: string[] = [];
  for (let i = 0; i < 100; i++) {
    const text = Array.from({ length: 5 + Math.floor(next() * 8) }, () => pool[Math.floor(next() * pool.length)]!).join('\n') + '\n';
    const segments = segmentString(text, initialEntryState({ region: 'truth' }), { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' });
    // Resuming at a stored segment (an append reads its entry state) must record what the whole run did.
    const stored = Buffer.from(text);
    segments.forEach((segment, at) => {
      if (at === 0) return;
      const again = segmentString(stored.subarray(segment.byteStart).toString(), JSON.parse(JSON.stringify(segment.entryState)),
        { byteStart: segment.byteStart, lineStart: segment.lineStart, fenceTrust: 'trusted', end: 'eof' });
      if (JSON.stringify(again.map(x => x.cite)) !== JSON.stringify(segments.slice(at).map(x => x.cite))) resumedDiffers.push(`${JSON.stringify(text.replaceAll(filler, '<filler>'))} from segment ${at}`);
    });
    for (const unit of scanCitations(text).units) {
      const home = segments.find(segment => segment.lineStart <= unit.start && unit.end <= segment.lineStart + segment.lineCount);
      if (!home || home.cite === null) continue;
      if (home.lineStart > 0) laterJudged++;
      const lost = unit.sources.filter(source => !home.cite!.includes(source));
      if (lost.length) missing.push(`${JSON.stringify(text.replaceAll(filler, '<filler>'))} lost ${lost.join(',')} at line ${unit.start}`);
    }
  }
  expect(resumedDiffers).toEqual([]);
  expect(laterJudged).toBeGreaterThan(20); // units after a cut were really judged, so the carried fence state is exercised
  expect(missing).toEqual([]);
});

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    await addMember(engine, OWNER);
    await setOwner(engine, OWNER);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Fencecite private', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    const prose = ('Segmented filler prose line. '.repeat(40) + '\n\n').repeat(1400);
    const fenced = ['Intro text.', '', '```', 'code line', '', 'more code', '```', `Prose ${SECRET} was reported. [Source: ${HIDDEN}, 2026-01-01]`, '', 'public tail', '', prose].join('\n');
    await importSegmented(engine, FENCED, pageContent(fenced));
    // Control: same citation without the fence before it.
    const plain = ['Intro text.', '', `Prose ${SECRET} was reported. [Source: ${HIDDEN}, 2026-01-01]`, '', 'public tail', '', prose].join('\n');
    await importSegmented(engine, CONTROL, pageContent(plain));
    // A closing fence line ending in a non-breaking space (or a BOM) closes the fence for the page-wide citation scan, and no blank line is inside it.
    const closedBy = (closer: string, secret: string): string => ['Intro text.', '', '```', 'code line', closer, `Prose ${secret} was reported. [Source: ${HIDDEN}, 2026-01-01]`, '', 'public tail', '', prose].join('\n');
    await importSegmented(engine, NBSP_FENCED, pageContent(closedBy('``` ', NBSP_SECRET)));
    await importSegmented(engine, BOM_FENCED, pageContent(closedBy('```﻿', BOM_SECRET)));
    // U+0085 closes no fence (see the pure test above); the same text as a small inline page is the parity reference.
    await importSegmented(engine, NEL_FENCED, pageContent(closedBy('```\u0085', NEL_SECRET)));
    await engine.putPage(NEL_INLINE, { type: 'note', title: 'Fencecite NEL inline', compiled_truth: closedBy('```\u0085', NEL_SECRET).replace(prose, ''), timeline: '' }, { sourceId: 'default' });
  }, 300_000);

  afterAll(async () => { await close?.(); });

  const remote = (): OperationContext => ({ engine, config: {} as GBrainConfig, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true,
    transport: 'http', sourceId: 'default', auth: { token: 'fixture', clientId: 'fencecite', principal: { kind: 'oauth_client', id: 'fencecite' }, scopes: ['read'],
      sourceId: 'default', allowedSources: ['default'] } } as unknown as OperationContext);
  const read = async (slug: string, asOwner = false): Promise<{ code: string; text: string }> => {
    const run = () => getPage.handler(remote(), { slug, body: 'window', bytes: { offset: 0, length: 40_000 } });
    try { return { code: '', text: JSON.stringify(await (asOwner ? withCallerAccess({ owner: true }, run) : run())) }; }
    catch (error) { return { code: (error as { code?: string }).code ?? 'thrown', text: String(error) }; }
  };
  const manifestCites = async (slug: string): Promise<unknown[]> => (await engine.executeRaw<{ cite: unknown }>(
    `SELECT m.entry_state->'cite' AS cite FROM page_body_manifest m JOIN pages p ON p.id = m.page_id
     WHERE p.slug = $1 AND m.staging_id IS NULL AND m.gen_to IS NULL ORDER BY m.seq`, [slug]))
    .map(r => (typeof r.cite === 'string' ? JSON.parse(r.cite) : r.cite));

  test(`control: a segmented page citing a hidden page without a fence before it is refused remotely (${kind})`, async () => {
    expect((await manifestCites(CONTROL))[0]).toEqual([HIDDEN]);
    expect((await read(CONTROL)).code).toBe('segmented_page_owner_only');
  });

  test(`the first segment records the citation after a fenced block holding a blank line (or is unjudgeable) (${kind})`, async () => {
    const cites = await manifestCites(FENCED);
    expect(cites.length).toBeGreaterThan(1);
    expect(cites[0] === null ? [HIDDEN] : cites[0]).toContain(HIDDEN);
  });

  test(`a remote partial read of the segmented page never delivers the citation after the fence (${kind})`, async () => {
    const out = await read(FENCED);
    expect(out.text.includes(SECRET)).toBe(false);
    expect(out.code).toBe('segmented_page_owner_only');
  });

  test(`the first segment names the citation after a fence closed by a non-breaking space (${kind})`, async () => {
    const cites = await manifestCites(NBSP_FENCED);
    expect(cites.length).toBeGreaterThan(1);
    expect(cites[0] === null ? [HIDDEN] : cites[0]).toContain(HIDDEN);
  });

  test(`a remote partial read never delivers the citation after a fence closed by a non-breaking space (${kind})`, async () => {
    const out = await read(NBSP_FENCED);
    expect(out.text.includes(NBSP_SECRET)).toBe(false);
    expect(out.code).toBe('segmented_page_owner_only');
  });

  test(`a remote partial read never delivers the citation after a fence closed by a byte order mark (${kind})`, async () => {
    expect((await manifestCites(BOM_FENCED))[0]).toEqual([HIDDEN]);
    const out = await read(BOM_FENCED);
    expect(out.text.includes(BOM_SECRET)).toBe(false);
    expect(out.code).toBe('segmented_page_owner_only');
  });

  test(`a large page whose fence line ends in U+0085 reads remotely the same as an inline page with that text (${kind})`, async () => {
    // U+0085 closes no fence, so the [Source:] after it is code for the scan, the segment record and the inline filter alike.
    expect((await manifestCites(NEL_FENCED))[0]).toEqual([]);
    // The brain owner reads the segmented page; every other caller is refused it alike (segmented_page_owner_only).
    const segmented = await read(NEL_FENCED, true);
    const inline = await read(NEL_INLINE);
    expect(inline.code).toBe('');
    expect(segmented.code).toBe('');
    expect((await read(NEL_FENCED)).code).toBe('segmented_page_owner_only');
    expect(segmented.text.includes(NEL_SECRET)).toBe(inline.text.includes(NEL_SECRET));
  });
}
