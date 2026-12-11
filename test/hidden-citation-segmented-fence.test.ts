/**
 * A segmented page's per-segment citation metadata (entry_state.cite, derived by the segmenter) must name an inline
 * citation in the prose right after a fenced code block that holds a blank line. The blank line used to split the
 * paragraph group, so the closing fence read as an opener and the prose after it as code: the segment recorded no
 * source, the read guard trusted that, and a remote partial read delivered the hidden citation's text. The read is now
 * refused (body_hidden_citation).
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

const OWNER = 'fencecite-owner';
const HIDDEN = 'notes/fencecite-private-source';
const SECRET = 'canary-fencecite-after-fence';
const FENCED = 'notes/fencecite-fenced-seg';
const CONTROL = 'notes/fencecite-plain-seg';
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
  }, 300_000);

  afterAll(async () => { await close?.(); });

  const remote = (): OperationContext => ({ engine, config: {} as GBrainConfig, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true,
    transport: 'http', sourceId: 'default', auth: { token: 'fixture', clientId: 'fencecite', principal: { kind: 'oauth_client', id: 'fencecite' }, scopes: ['read'],
      sourceId: 'default', allowedSources: ['default'] } } as unknown as OperationContext);
  const read = async (slug: string): Promise<{ code: string; text: string }> => {
    try { return { code: '', text: JSON.stringify(await getPage.handler(remote(), { slug, body: 'window', bytes: { offset: 0, length: 40_000 } })) }; }
    catch (error) { return { code: (error as { code?: string }).code ?? 'thrown', text: String(error) }; }
  };
  const manifestCites = async (slug: string): Promise<unknown[]> => (await engine.executeRaw<{ cite: unknown }>(
    `SELECT m.entry_state->'cite' AS cite FROM page_body_manifest m JOIN pages p ON p.id = m.page_id
     WHERE p.slug = $1 AND m.staging_id IS NULL AND m.gen_to IS NULL ORDER BY m.seq`, [slug]))
    .map(r => (typeof r.cite === 'string' ? JSON.parse(r.cite) : r.cite));

  test(`control: a segmented page citing a hidden page without a fence before it is refused remotely (${kind})`, async () => {
    expect((await manifestCites(CONTROL))[0]).toEqual([HIDDEN]);
    expect((await read(CONTROL)).code).toBe('body_hidden_citation');
  });

  test(`the first segment records the citation after a fenced block holding a blank line (or is unjudgeable) (${kind})`, async () => {
    const cites = await manifestCites(FENCED);
    expect(cites.length).toBeGreaterThan(1);
    expect(cites[0] === null ? [HIDDEN] : cites[0]).toContain(HIDDEN);
  });

  test(`a remote partial read of the segmented page never delivers the citation after the fence (${kind})`, async () => {
    const out = await read(FENCED);
    expect(out.text.includes(SECRET)).toBe(false);
    expect(out.code).toBe('body_hidden_citation');
  });
}
