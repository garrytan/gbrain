/**
 * #14749: naming a page is not saying something about the subject. Link targets and link text that only repeats the
 * target's title set no role prior and are no verb; `portfolio` alone is no investor statement; "[person] is a
 * co-founder" makes that person no one's foundation.
 *
 * 1. Protects: "who invested in X" from edges the text never states, inline, segmented and on a brain whose stored
 *    edges an older extractor wrote; and true partner pages, which keep `invested_in`.
 * 2. Fails when: the priors or the verb rules read link targets or titles, bare `portfolio` sets the prior, or the
 *    extractor version is not raised with the rules.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { extractPageLinks, makeResolver, type SlugResolver } from '../src/core/link-extraction.ts';
import { extractSegmentedPageLinks, openSegmentedLinkSession, segmentedRoleText } from '../src/core/page-body/segment-links.ts';
import { SEGMENT_MAX_BYTES } from '../src/core/page-body/limits.ts';
import { runExtract } from '../src/commands/extract.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const resolver: SlugResolver = { resolve: async () => null } as never;
const TYPES: Record<string, string> = { people: 'person', companies: 'company', finance: 'concept', funds: 'fund' };
const typeOf = (slug: string) => TYPES[slug.split('/')[0]!];
const targetType = (slug: string) => typeOf(slug);

const cafe = '- Alice likes the pasta at [[companies/acme-cafe]].\n';
const INDEX = 'finance/portfolio-company-thesis-index';
/** name, page, text, target, expected type. The first seven rows are the issue's table. */
const cases: Array<[string, string, string, string, string]> = [
  ['0 a plain mention', 'people/alice-example', cafe, 'companies/acme-cafe', 'mentions'],
  ['1 a link address under another heading', 'people/alice-example', `${cafe}\n## Holdings\n\n- One thesis page per holding. See [[${INDEX}]].\n`, 'companies/acme-cafe', 'mentions'],
  ['1 the same page linked by its title', 'people/alice-example', `${cafe}\n## Holdings\n\n- See [Portfolio Companies](../finance/portfolio-companies.md) and [[Portfolio Companies]].\n`, 'companies/acme-cafe', 'mentions'],
  ['2 a page title as link text', 'companies/widget-co', `- Referenced in [Portfolio Company Thesis Index](../${INDEX}.md)\n`, INDEX, 'mentions'],
  ['3a someone else\'s portfolio', 'people/bob-example', '- Bob\'s picks overlap with Alice\'s portfolio.\n- Bob writes about [[companies/widget-co]].\n', 'companies/widget-co', 'mentions'],
  ['3b a topic', 'people/bob-example', 'Bob publishes portfolio commentary.\n\n- Bob writes about [[companies/widget-co]].\n', 'companies/widget-co', 'mentions'],
  ['4 a linked co-founder', 'people/carol-example', 'Widget Co cross-reference: [[people/dan-example]] is a co-founder who left to start Fund A.\n', 'people/dan-example', 'mentions'],
  ['someone else\'s portfolio companies', 'people/bob-example', 'Bob interviews Alice\'s portfolio companies.\n\n- Bob writes about [[companies/widget-co]].\n', 'companies/widget-co', 'mentions'],
  ['the writer\'s portfolio companies', 'people/bob-example', 'Bob met two of our portfolio companies.\n\n- Bob writes about [[companies/widget-co]].\n', 'companies/widget-co', 'mentions'],
  ['a title beside another link', 'people/bob-example', `- Bob had lunch at [[companies/widget-co]], see [Portfolio Company Thesis Index](../${INDEX}.md).\n`, 'companies/widget-co', 'mentions'],
  ['a title the window cuts', 'people/bob-example', `- Bob had lunch at [[companies/widget-co]] ${'and talked on '.repeat(5)}[Portfolio Company Thesis Index](../${INDEX}.md).\n`, 'companies/widget-co', 'mentions'],
  ['a founding title', 'people/bob-example', '- Bob likes [Companies Founded in Ohio](../finance/companies-founded-in-ohio.md) and [[companies/widget-co]].\n', 'companies/widget-co', 'mentions'],
  ['her portfolio includes', 'people/alice-example', `${cafe}\nHer portfolio includes many young companies.\n`, 'companies/acme-cafe', 'invested_in'],
  ['her portfolio, listed', 'people/alice-example', 'Her current board seats reflect her portfolio: [Acme](companies/acme-example).\n\nShe also met [[companies/widget-co]].\n', 'companies/widget-co', 'invested_in'],
  ['portfolio companies', 'people/alice-example', `She helps portfolio companies hire.\n\n${cafe}`, 'companies/acme-cafe', 'invested_in'],
  ['a partner whose fund is linked', 'people/alice-example', `Alice is a partner at [Fund A](funds/fund-a).\n\n${cafe}`, 'companies/acme-cafe', 'invested_in'],
  ['a verb as link text', 'people/alice-example', 'Alice [invested in](companies/acme-example) early.\n', 'companies/acme-example', 'invested_in'],
  ['a verb before a titled link', 'people/alice-example', 'Alice invested in [Acme Example](companies/acme-example).\n', 'companies/acme-example', 'invested_in'],
  ['a founder', 'people/dan-example', 'Dan is a co-founder of [[companies/widget-co]].\n', 'companies/widget-co', 'founded'],
];
const typesOf = (candidates: Array<{ targetSlug: string; linkType: string }>, target: string) =>
  [...new Set(candidates.filter(c => c.targetSlug === target).map(c => c.linkType))].join(',');

describe('#14749 a named page is not a statement (inline)', () => {
  for (const [name, slug, body, target, expected] of cases) {
    test(`${name}: ${expected}`, async () => {
      const r = await extractPageLinks(slug, body, {}, typeOf(slug) as never, resolver, { targetType });
      expect(typesOf(r.candidates, target)).toBe(expected);
    });
  }
});

describe('#14749 on a brain', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await resetPgliteState(engine); });

  const filler = Array.from({ length: Math.ceil(SEGMENT_MAX_BYTES / 36) }, (_, i) => `- row ${i} about weekly routines and so on\n`).join('');
  for (const [name, slug, body, target, expected] of cases) {
    test(`segmented, ${name}: ${expected}`, async () => {
      const truth = `${body}\n## Notes\n\n${filler}`;
      const { id } = await createSegmentedPage(engine, { slug, truth, meta: { type: typeOf(slug) as never } });
      const page = { id, slug, source_id: 'default', type: typeOf(slug) as never, frontmatter: {} };
      const live = makeResolver(engine, { mode: 'live', sourceId: 'default' });
      const roleText = await segmentedRoleText(engine, page);
      expect(typesOf((await extractSegmentedPageLinks(engine, page, live, { targetType, roleText })).candidates, target)).toBe(expected);
      const session = (await openSegmentedLinkSession(engine, page, live, {}))!;
      await session.targets({});
      expect(typesOf((await session.finish({ temporal: true, targetType } as never)).candidates, target)).toBe(expected);
    });
  }

  test('an upgraded brain drops the wrong edges and keeps the true one on the first stale pass', async () => {
    const put = (slug: string, body: string) => engine.putPage(slug, { type: typeOf(slug) as never, title: slug, compiled_truth: body, timeline: '', frontmatter: {} });
    await put('companies/acme-cafe', 'A restaurant.');
    await put('companies/acme-example', 'A startup.');
    await put(INDEX, 'One line per holding.');
    await put('people/alice-example', cases[1]![2]);
    await put('people/erin-example', 'Erin invested in [[companies/acme-example]].\n');
    const edges = async () => (await engine.executeRaw<{ e: string }>(
      `SELECT f.slug || ' ' || l.link_type || ' ' || t.slug AS e FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id ORDER BY 1`)).map(r => r.e);
    await engine.addLink('people/alice-example', 'companies/acme-cafe', '- Alice likes the pasta at', 'invested_in', 'markdown');
    await engine.addLink('people/erin-example', 'companies/acme-example', 'Erin invested in', 'invested_in', 'markdown');
    // The older extractor finished every page after its own version and before this one's.
    await engine.executeRaw(`UPDATE pages SET updated_at = '2026-12-19T00:00:00Z', links_extracted_at = '2026-12-20T00:00:00Z'`);
    expect(await edges()).toContain('people/alice-example invested_in companies/acme-cafe');

    await runExtract(engine, ['--stale', '--json']);

    expect(await edges()).toEqual([
      'people/alice-example mentions companies/acme-cafe',
      `people/alice-example mentions ${INDEX}`,
      'people/erin-example invested_in companies/acme-example',
    ]);
  });
});
