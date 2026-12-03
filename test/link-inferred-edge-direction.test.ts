/**
 * Regression fixture for inferred link edge direction and type when a person
 * works at a fund that invested in a third company.
 *
 * Verifies:
 *   - DB markdown/wikilink extraction (extractPageLinks / inferLinkType / traceLinkType)
 *   - Filesystem markdown/wikilink extraction (extractLinksFromFile)
 *   - End-to-end PGLite extraction (extract links --source db + extractNerLinks)
 *
 * Neither `fund --invested_in-> person` nor `person --invested_in-> fund` may
 * be emitted for "works at / partner at a fund that invested in X", and passive
 * funding mentions on the portfolio company page must not invert `invested_in`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { extractPageLinks, inferLinkType, type SlugResolver } from '../src/core/link-extraction.ts';
import { extractNerLinks } from '../src/core/extract-ner.ts';
import { extractLinksFromFile, runExtract } from '../src/commands/extract.ts';
import { setCliOptions } from '../src/core/cli-options.ts';

const ALICE = 'people/alice-example';
const FUND = 'companies/fund-a';
const ACME = 'companies/acme-example';
const ALL_SLUGS = new Set([ALICE, FUND, ACME]);

const targetType = (slug: string): string | undefined =>
  slug.startsWith('people/') ? 'person' : slug.startsWith('companies/') ? 'company' : undefined;

const pageTypes = new Map<string, string>([
  [ALICE, 'person'],
  [FUND, 'company'],
  [ACME, 'company'],
]);

const resolver: SlugResolver = {
  resolve: async (name: string) => {
    const cleaned = name.replace(/^\[\[|\]\]$/g, '').trim().toLowerCase().replace(/\s+/g, '-');
    for (const s of ALL_SLUGS) {
      if (s === cleaned || s.endsWith('/' + cleaned)) return s;
    }
    return null;
  },
  resolveBasenameMatches: async (name: string) => {
    const cleaned = name.trim().toLowerCase().replace(/\s+/g, '-');
    return [...ALL_SLUGS].filter(s => s.endsWith('/' + cleaned));
  },
};

async function extractEdges(slug: string, pageType: 'person' | 'company', content: string, frontmatter: Record<string, unknown> = {}) {
  const { candidates } = await extractPageLinks(slug, content, frontmatter, pageType, resolver, {
    targetType,
    globalBasename: true,
    skipFrontmatter: Object.keys(frontmatter).length === 0,
  });
  return candidates.map(c => `${c.fromSlug ?? slug} --${c.linkType}-> ${c.targetSlug}`);
}

describe('inferred link edge direction and type — person works at fund that invested in company', () => {
  describe('person page (extractPageLinks)', () => {
    test.each([
      ['relative which clause', `Alice Example works at [[${FUND}]], which invested in [[${ACME}]].`],
      ['appositive fund that clause', `Alice Example works at [[${FUND}]], a fund that invested in [[${ACME}]].`],
      ['venture capital fund that clause', `Alice Example works at [[${FUND}]], a venture capital fund that invested in [[${ACME}]].`],
      ['led seed round clause', `Alice Example works at [[${FUND}]], which led the seed round for [[${ACME}]].`],
      ['invested in seed round of clause', `Alice Example works at [[${FUND}]], which invested in the seed round of [[${ACME}]].`],
      ['partner at fund with relative clause', `Alice Example is a partner at [[${FUND}]], which invested in [[${ACME}]].`],
      ['general partner markdown links', `Alice Example is a general partner at [Fund A](../${FUND}.md), which led the Series A for [Acme Example](../${ACME}.md).`],
      ['appositive early investor clause', `Alice Example works at [[${FUND}]], an early investor in [[${ACME}]].`],
    ])('%s emits works_at to fund and never invested_in to fund or third company', async (_label, body) => {
      const edges = await extractEdges(ALICE, 'person', body);
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
      expect(edges).toContain(`${ALICE} --mentions-> ${ACME}`);
    });

    test('unlinked third company in relative clause still types fund link as works_at, not invested_in', async () => {
      const edges = await extractEdges(ALICE, 'person', `Alice Example works at [[${FUND}]], the fund that invested in Acme Example.`);
      expect(edges).toEqual([`${ALICE} --works_at-> ${FUND}`]);
    });

    test('separate sentence investment by fund does not bleed into person->fund edge', async () => {
      const edges = await extractEdges(ALICE, 'person', `Alice Example works at [[${FUND}]]. Fund A invested in Acme Example.`);
      expect(edges).toEqual([`${ALICE} --works_at-> ${FUND}`]);
    });

    test('reduced participle relative clause emits works_at to fund and never invested_in', async () => {
      const edges = await extractEdges(ALICE, 'person', `Alice Example works at [[${FUND}]], a fund investing in [[${ACME}]].`);
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
    });

    test('parenthetical relative clause emits works_at to fund and never invested_in', async () => {
      const edges = await extractEdges(ALICE, 'person', `Alice Example works at [[${FUND}]] (a fund that invested in [[${ACME}]]).`);
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
    });

    test('separate-sentence company-link subject does not attribute fund investment to person', async () => {
      const edges = await extractEdges(ALICE, 'person', `Alice Example works at [[${FUND}]]. [[${FUND}]] invested in [[${ACME}]].`);
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
    });

    test('bare mixed-case wikilink locates the link by anchor instead of falling back to window precedence', async () => {
      const edges = await extractEdges(ALICE, 'person', 'Alice Example works at [[Fund A]], which invested in [[Acme Example]].');
      expect(edges).not.toContain(`${ALICE} --invested_in-> fund-a`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      expect(edges).toContain(`${ALICE} --works_at-> fund-a`);
    });
  });

  describe('fund page (extractPageLinks)', () => {
    test.each([
      ['fund that invested in linked company', `[[${ALICE}]] works at Fund A, a fund that invested in [[${ACME}]].`],
      ['led seed round for linked company', `[[${ALICE}]] works at Fund A, which led the seed round for [[${ACME}]].`],
      ['separate sentences', `Fund A is a venture firm where [[${ALICE}]] works. Fund A invested in [[${ACME}]].`],
    ])('%s emits fund --invested_in-> third company and never fund --invested_in-> person', async (_label, body) => {
      const edges = await extractEdges(FUND, 'company', body);
      expect(edges).toContain(`${FUND} --invested_in-> ${ACME}`);
      expect(edges).toContain(`${FUND} --mentions-> ${ALICE}`);
      expect(edges).not.toContain(`${FUND} --invested_in-> ${ALICE}`);
      expect(edges).not.toContain(`${FUND} --works_at-> ${ALICE}`);
    });

    test.each([
      ['unlinked third company in trailing relative clause', `[[${ALICE}]] works at Fund A, the fund that invested in Acme Example.`],
      ['unlinked third company in earlier sentence', `Fund A invested in Acme Example. [[${ALICE}]] works at Fund A.`],
      ['same-sentence investment and hire', `Fund A, which invested in Acme Example, hired [[${ALICE}]].`],
    ])('%s never emits fund --invested_in-> person', async (_label, body) => {
      const edges = await extractEdges(FUND, 'company', body);
      expect(edges).toEqual([`${FUND} --mentions-> ${ALICE}`]);
    });
  });

  describe('third company page (extractPageLinks)', () => {
    test.each([
      ['raised funding from fund', `Acme Example raised seed funding from [[${FUND}]].`],
      ['backed by fund', `Acme Example is backed by [[${FUND}]].`],
      ['funded by fund', `Acme Example is funded by [[${FUND}]].`],
      ['active subject before verb', `[[${FUND}]] invested in Acme Example.`],
    ])('%s never emits inverted company --invested_in-> fund', async (_label, body) => {
      const edges = await extractEdges(ACME, 'company', body);
      expect(edges).toEqual([`${ACME} --mentions-> ${FUND}`]);
    });

    test('company page mentioning person working at investing fund emits mentions only', async () => {
      const edges = await extractEdges(ACME, 'company', `[[${ALICE}]] works at [[${FUND}]], which invested in Acme Example.`);
      expect(edges).not.toContain(`${ACME} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${ACME} --works_at-> ${FUND}`);
      expect(edges).not.toContain(`${ACME} --invested_in-> ${ALICE}`);
      expect(edges).toEqual([`${ACME} --mentions-> ${ALICE}`, `${ACME} --mentions-> ${FUND}`]);
    });
  });

  describe('positive controls — valid invested_in and works_at preserved', () => {
    test('direct person investment still emits person --invested_in-> company', async () => {
      const edges = await extractEdges(ALICE, 'person', `Alice Example invested in [[${ACME}]] in 2024.`);
      expect(edges).toEqual([`${ALICE} --invested_in-> ${ACME}`]);
    });

    test('partner working at fund who directly invested in third company gets both edges right', async () => {
      const body = `Alice Example is a partner at [[${FUND}]]. She invested in [[${ACME}]].`;
      const edges = await extractEdges(ALICE, 'person', body);
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).toContain(`${ALICE} --invested_in-> ${ACME}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
    });

    test('coordinated verbs with person subject keep works_at for fund and invested_in for company', async () => {
      const body = `Alice Example is a partner at [[${FUND}]] and invested in [[${ACME}]].`;
      const edges = await extractEdges(ALICE, 'person', body);
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).toContain(`${ALICE} --invested_in-> ${ACME}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
    });

    test('passive backed-by on investor page and object-relative clause still emit invested_in', async () => {
      expect(await extractEdges(ALICE, 'person', `[[${ACME}]] is backed by Alice Example.`))
        .toEqual([`${ALICE} --invested_in-> ${ACME}`]);
      expect(await extractEdges(ALICE, 'person', `[[${ACME}]], which Alice invested in.`))
        .toEqual([`${ALICE} --invested_in-> ${ACME}`]);
    });

    test('company page window fallback still rejects company --invested_in-> person', () => {
      expect(inferLinkType('company', 'Fund A invested in startups.', undefined, ALICE, 'person')).toBe('mentions');
    });
  });

  describe('filesystem extraction (extractLinksFromFile)', () => {
    test('person, fund, and company files emit right direction and type without spurious invested_in', async () => {
      const personLinks = await extractLinksFromFile(
        `---\ntype: person\n---\nAlice Example is a partner at [[${FUND}]], which led the seed round for [[${ACME}]].\n`,
        `${ALICE}.md`,
        ALL_SLUGS,
        { pageTypes },
      );
      const personEdges = personLinks.map(l => `${l.from_slug} --${l.link_type}-> ${l.to_slug}`);
      expect(personEdges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(personEdges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      expect(personEdges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);

      const fundLinks = await extractLinksFromFile(
        `---\ntype: company\n---\n[[${ALICE}]] works at Fund A, which led the seed round for [[${ACME}]].\n`,
        `${FUND}.md`,
        ALL_SLUGS,
        { pageTypes },
      );
      const fundEdges = fundLinks.map(l => `${l.from_slug} --${l.link_type}-> ${l.to_slug}`);
      expect(fundEdges).toContain(`${FUND} --invested_in-> ${ACME}`);
      expect(fundEdges).toContain(`${FUND} --mentions-> ${ALICE}`);
      expect(fundEdges).not.toContain(`${FUND} --invested_in-> ${ALICE}`);

      const siblingLinks = await extractLinksFromFile(
        '---\ntype: company\n---\n[Alice Example](../people/alice-example.md) works at Fund A, which invested in [Acme Example](acme-example.md).\n',
        `${FUND}.md`,
        ALL_SLUGS,
        { pageTypes },
      );
      const siblingEdges = siblingLinks.map(l => `${l.from_slug} --${l.link_type}-> ${l.to_slug}`);
      expect(siblingEdges).toContain(`${FUND} --invested_in-> ${ACME}`);
      expect(siblingEdges).toContain(`${FUND} --mentions-> ${ALICE}`);
      expect(siblingEdges).not.toContain(`${FUND} --invested_in-> ${ALICE}`);
    });
  });

  describe('end-to-end PGLite brain (DB link extraction + typed NER)', () => {
    let engine: PGLiteEngine;

    beforeAll(async () => {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      setCliOptions({ quiet: true, progressJson: false, progressInterval: 1000, explain: false, timeoutMs: null, brain: null });
    }, 60_000);

    afterAll(async () => {
      await engine.disconnect();
    });

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM links');
      await engine.executeRaw('DELETE FROM pages');
    });

    async function allEdges(): Promise<string[]> {
      const rows = await engine.executeRaw<{ from_slug: string; link_type: string; to_slug: string }>(
        `SELECT fp.slug AS from_slug, l.link_type, tp.slug AS to_slug
         FROM links l
         JOIN pages fp ON fp.id = l.from_page_id
         JOIN pages tp ON tp.id = l.to_page_id
         ORDER BY fp.slug, l.link_type, tp.slug`,
      );
      return rows.map(r => `${r.from_slug} --${r.link_type}-> ${r.to_slug}`);
    }

    test('wikilink + frontmatter DB extract and typed NER produce works_at (person->fund) and invested_in (fund->company) with zero fund<->person invested_in', async () => {
      await engine.putPage(ALICE, {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: `Alice Example is a partner at [[${FUND}]], a venture fund that invested in [[${ACME}]].`,
        timeline: '',
        frontmatter: { company: `[[${FUND}]]` },
      });
      await engine.putPage(FUND, {
        type: 'company',
        title: 'Fund A',
        compiled_truth: `Fund A is a venture firm where [[${ALICE}]] works. Fund A invested in [[${ACME}]].`,
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage(ACME, {
        type: 'company',
        title: 'Acme Example',
        compiled_truth: `Acme Example raised seed funding from [[${FUND}]].`,
        timeline: '',
        frontmatter: { investors: [`[[${FUND}]]`] },
      });

      await runExtract(engine, ['links', '--source', 'db', '--include-frontmatter']);
      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).toContain(`${FUND} --invested_in-> ${ACME}`);
      expect(edges).not.toContain(`${FUND} --invested_in-> ${ALICE}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${FUND} --works_at-> ${ALICE}`);
      expect(edges).not.toContain(`${ACME} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
    });

    test('plain-prose typed NER emits works_at (person->fund) and invested_in (fund->company) without cross-clause bleed', async () => {
      await engine.putPage(ALICE, {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: 'Alice Example works at Fund A, a fund that invested in Acme Example.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage(FUND, {
        type: 'company',
        title: 'Fund A',
        compiled_truth: 'Alice Example works at Fund A, a fund that invested in Acme Example.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage(ACME, {
        type: 'company',
        title: 'Acme Example',
        compiled_truth: 'Acme Example is backed by Fund A.',
        timeline: '',
        frontmatter: {},
      });

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).toContain(`${FUND} --invested_in-> ${ACME}`);
      expect(edges).not.toContain(`${FUND} --invested_in-> ${ALICE}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${FUND} --works_at-> ${ALICE}`);
      expect(edges).not.toContain(`${ACME} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
      expect(edges).not.toContain(`${ALICE} --works_at-> ${ACME}`);
    });

    test('plain-prose typed NER handles repeated org subject in second sentence without person->company invested_in', async () => {
      await engine.putPage(ALICE, {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: 'Alice Example works at Fund A. Fund A invested in Acme Example.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage(FUND, {
        type: 'company',
        title: 'Fund A',
        compiled_truth: 'Fund A employs Alice Example. Fund A invested in Acme Example.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage(ACME, {
        type: 'company',
        title: 'Acme Example',
        compiled_truth: 'Acme Example is backed by Fund A.',
        timeline: '',
        frontmatter: {},
      });

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).toContain(`${FUND} --invested_in-> ${ACME}`);
      expect(edges).not.toContain(`${FUND} --invested_in-> ${ALICE}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${FUND} --works_at-> ${ALICE}`);
      expect(edges).not.toContain(`${ACME} --invested_in-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
    });
  });
});
