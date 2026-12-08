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
import { extractPageLinks, inferLinkType, traceLinkType, type SlugResolver } from '../src/core/link-extraction.ts';
import { withPageSlug } from '../src/core/link-target-roles.ts';
import { extractNerLinks } from '../src/core/extract-ner.ts';
import { extractLinksFromFile, runExtract } from '../src/commands/extract.ts';
import { _resetCliOptionsForTest, setCliOptions } from '../src/core/cli-options.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';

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

    test('comma-separated and parenthetical person bio clauses keep founded, works_at, advises, and invested_in', async () => {
      expect(await extractEdges(ALICE, 'person', `After leaving [[${FUND}]], founded [[${ACME}]].`))
        .toContain(`${ALICE} --founded-> ${ACME}`);
      expect(await extractEdges(ALICE, 'person', `Previously at [[${FUND}]], now CEO of [[${ACME}]].`))
        .toContain(`${ALICE} --works_at-> ${ACME}`);
      expect(await extractEdges(ALICE, 'person', `Co-founded [[${FUND}]], advises [[${ACME}]].`))
        .toContain(`${ALICE} --advises-> ${ACME}`);
      expect(await extractEdges(ALICE, 'person', `Worked at [Fund A](${FUND}.md), invested in [Acme](${ACME}.md).`))
        .toContain(`${ALICE} --invested_in-> ${ACME}`);
      expect(await extractEdges(ALICE, 'person', `Partner at [[${FUND}]] (previously worked at [[${ACME}]]).`))
        .toContain(`${ALICE} --works_at-> ${ACME}`);
      expect(await extractEdges(ALICE, 'person', `Introduced by [[people/bob-example]], invested in [[${ACME}]].`))
        .toContain(`${ALICE} --invested_in-> ${ACME}`);
    });

    test('unlinked org in delegated relative clause does not leak outer works_at or founded onto portfolio company', async () => {
      expect(await extractEdges(ALICE, 'person', `Alice Example is a partner at Other Fund, which invested in [[${ACME}]].`))
        .toEqual([`${ALICE} --mentions-> ${ACME}`]);
      expect(await extractEdges(ALICE, 'person', `Alice Example works at a venture firm that invested in [[${ACME}]].`))
        .toEqual([`${ALICE} --mentions-> ${ACME}`]);
      expect(await extractEdges(ALICE, 'person', `Alice Example works at Fund A, whose portfolio includes [[${ACME}]].`))
        .toEqual([`${ALICE} --mentions-> ${ACME}`]);
      expect(await extractEdges(ALICE, 'person', `Alice Example founded a fund that invested in [[${ACME}]].`))
        .toEqual([`${ALICE} --mentions-> ${ACME}`]);
    });

    test('fund-employment titles near investor wording keep works_at instead of falling through to invested_in', async () => {
      for (const line of [
        `Alice Example is an investing partner at [[${FUND}]].`,
        `Alice Example is an investor and partner at [[${FUND}]].`,
        `Alice Example is an angel investor and partner at [[${FUND}]].`,
        `Alice Example is a venture investor and partner at [[${FUND}]].`,
        `Alice Example is an investing principal at [[${FUND}]].`,
      ]) {
        const edges = await extractEdges(ALICE, 'person', line);
        expect(edges).toEqual([`${ALICE} --works_at-> ${FUND}`]);
      }
    });

    test('aliased wikilinks and heading or bullet prefixes still suppress company-subject investments on person page', async () => {
      for (const body of [
        `Alice Example is a partner at [[${FUND}|Fund A]]. [[${FUND}|Fund A]] invested in [[${ACME}|Acme Example]].`,
        `## Notes\n[[${FUND}]] invested in [[${ACME}]].`,
        `## Investments\n- [[${FUND}]] invested in [[${ACME}]].`,
        `Alice Example works at [[${FUND}]].\n- [[${FUND}]] invested in [[${ACME}]].`,
      ]) {
        const edges = await extractEdges(ALICE, 'person', body);
        expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
        expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
      }
    });

    test('post-link first check, into, portfolio company of other fund, and passive backed-by-other-fund do not emit invested_in', async () => {
      expect(await extractEdges(ALICE, 'person', `Alice Example is a partner at [[${FUND}]], which wrote the first check into [[${ACME}]].`))
        .toEqual(expect.arrayContaining([`${ALICE} --works_at-> ${FUND}`, `${ALICE} --mentions-> ${ACME}`]));
      expect(await extractEdges(ALICE, 'person', `Alice Example works at [[${ACME}]], a portfolio company of Other Fund.`))
        .toEqual([`${ALICE} --works_at-> ${ACME}`]);
      expect(await extractEdges(ALICE, 'person', `Met with [[${ACME}]], which is backed by Other Fund.`))
        .toEqual([`${ALICE} --mentions-> ${ACME}`]);
      expect(await extractEdges('companies/fund-b', 'company', `[[${ACME}]] is backed by Other Fund.`))
        .toEqual([`companies/fund-b --mentions-> ${ACME}`]);
      expect(await extractEdges('companies/fund-b', 'company', `[[${ACME}]] raised from Other Fund.`))
        .toEqual([`companies/fund-b --mentions-> ${ACME}`]);
    });

    test('org page relative-clause delegation distinguishes self-link vs other-org link and blocks org->person founded/advises', async () => {
      expect(await extractEdges(FUND, 'company', `[[companies/other-fund]], which invested in [[${ACME}]].`))
        .toEqual(expect.arrayContaining([`${FUND} --mentions-> ${ACME}`]));
      expect(await extractEdges(FUND, 'company', `[[companies/other-fund]], which invested in [[${ACME}]].`))
        .not.toContain(`${FUND} --invested_in-> ${ACME}`);
      expect(await extractEdges(FUND, 'company', `[[${FUND}]], which invested in [[${ACME}]].`))
        .toContain(`${FUND} --invested_in-> ${ACME}`);
      expect(await extractEdges(FUND, 'company', `[[${ALICE}]] founded Fund A.`))
        .toEqual([`${FUND} --mentions-> ${ALICE}`]);
      expect(await extractEdges(FUND, 'company', `Advised by [[${ALICE}]].`))
        .toEqual([`${FUND} --mentions-> ${ALICE}`]);
      expect(await extractEdges(FUND, 'company', `[[${ALICE}]] (board advisor).`))
        .toEqual([`${FUND} --mentions-> ${ALICE}`]);
      const fsSelfLinks = await extractLinksFromFile(
        `# Fund A\n\n[[${FUND}]], which invested in [[${ACME}]].\n`,
        `${FUND}.md`,
        ALL_SLUGS,
        { pageTypes },
      );
      expect(fsSelfLinks.map(l => `${l.from_slug} --${l.link_type}-> ${l.to_slug}`)).toContain(`${FUND} --invested_in-> ${ACME}`);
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

  describe('GST-4896 review blockers (extractPageLinks / traceLinkType)', () => {
    const BETA = 'companies/beta-example';
    const BOB = 'people/bob-example';
    const trace = (pageSlug: string, pageType: 'person' | 'company', prose: string, target: string, anchor?: number) =>
      withPageSlug(pageSlug, () => traceLinkType(pageType, prose, undefined, target, targetType(target) ?? null, anchor));

    test('blocker 1: a verb match that spans the link still runs the direction guards', async () => {
      const subject = await extractEdges(ALICE, 'person', `[Fund A](${FUND}.md) led [Acme](companies/acme.md)'s Series A.`);
      expect(subject).toContain(`${ALICE} --mentions-> ${FUND}`);
      expect(subject).toContain(`${ALICE} --mentions-> companies/acme`);
      expect(subject.filter(e => e.includes('--invested_in->'))).toEqual([]);

      for (const body of [
        `Alice is a partner at [Fund A](${FUND}.md), which led [Acme](companies/acme.md)'s Series A.`,
        `Alice is a partner at [[${FUND}]], which led [[companies/acme]]'s seed.`,
      ]) {
        const edges = await extractEdges(ALICE, 'person', body);
        expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
        expect(edges).toContain(`${ALICE} --mentions-> companies/acme`);
        expect(edges.filter(e => e.includes('--invested_in->'))).toEqual([]);
      }

      expect(await extractEdges(ALICE, 'person', `[[${FUND}]] led Acme's Series A.`)).toEqual([`${ALICE} --mentions-> ${FUND}`]);
    });

    test('blocker 1: a spanning match still types the page subject\'s own round', async () => {
      expect(await extractEdges(ALICE, 'person', "Alice led [Acme](companies/acme.md)'s Series A."))
        .toEqual([`${ALICE} --invested_in-> companies/acme`]);
      expect(await extractEdges(FUND, 'company', `Fund A led [[${ACME}]]'s seed.`))
        .toEqual([`${FUND} --invested_in-> ${ACME}`]);
    });

    test('blocker 1: a link cut off by the excerpt is still located, so preceding-clause guards run', () => {
      const cut = `Alice Example works at [[${FUND}]], which invested in [[companies/acme-exa`;
      const traced = trace(ALICE, 'person', cut, ACME, cut.lastIndexOf('[['));
      expect(traced.attachment).not.toBe('window');
      expect(traced.type).toBe('mentions');
      const cutMarkdown = `Alice Example works at [[${FUND}]], which invested in [Acme Example](../companies/acme-exa`;
      expect(trace(ALICE, 'person', cutMarkdown, ACME, cutMarkdown.lastIndexOf('[Acme')).type).toBe('mentions');
    });

    test.each([
      ['led the Series A', `- [[${ACME}]] — led the Series A.`, ACME],
      ['led the seed round', `- [[${BETA}]] — led the seed round.`, BETA],
      ['participated in the Series A', '- [[companies/gamma-example]] — participated in the Series A.', 'companies/gamma-example'],
      ['participated in the seed round', '- [[companies/delta-example]] — participated in the seed round.', 'companies/delta-example'],
    ])('blocker 2: fund portfolio list entry "%s" keeps invested_in', async (_label, body, target) => {
      expect(await extractEdges('funds/fund-a', 'company', body)).toEqual([`funds/fund-a --invested_in-> ${target}`]);
      expect(await extractEdges(FUND, 'company', body)).toEqual([`${FUND} --invested_in-> ${target}`]);
    });

    test.each([
      ['bare year after invested in', `[[${ACME}]]: invested in 2021, board seat.`, 'invested_in'],
      ['founded with a co-founder', `[[${ACME}]] is a company Alice founded with Bob.`, 'founded'],
      ['backed by her', `[[${ACME}]] was backed by her in 2022.`, 'invested_in'],
      ['founded by her', `[[${ACME}]] was founded by her in 2020.`, 'founded'],
      ['advised by him', `[[${ACME}]] is advised by him.`, 'advises'],
    ])('blocker 2: person page "%s" keeps the subject\'s own edge', async (_label, body, type) => {
      expect(await extractEdges(ALICE, 'person', body)).toEqual([`${ALICE} --${type}-> ${ACME}`]);
    });

    test('blocker 2: the passive agent is the page only when its name matches', () => {
      expect(trace('funds/alpha-capital', 'company', `[[${ACME}]] was backed by Alpha in 2021.`, ACME).type).toBe('invested_in');
      expect(trace('funds/alpha-capital', 'company', `[[${ACME}]] was backed by Alpha Capital in 2021.`, ACME).type).toBe('invested_in');
      expect(trace('funds/alpha-capital', 'company', `[[${ACME}]] was backed by Other Fund in 2021.`, ACME).type).toBe('mentions');
      expect(trace(BOB, 'person', `[[${ACME}]] is backed by Bob and Carol.`, ACME).type).toBe('invested_in');
      expect(trace(BOB, 'person', `[[${ACME}]] is backed by Bob Example and Carol.`, ACME).type).toBe('invested_in');
      expect(trace(BOB, 'person', `[[${ACME}]] is backed by Bob Jones and Carol.`, ACME).type).toBe('mentions');
      expect(trace('funds/a', 'company', `[[${ACME}]] is backed by a consortium.`, ACME).type).toBe('mentions');
      expect(trace(FUND, 'company', `[[${ACME}]] was backed by her in 2022.`, ACME).type).toBe('mentions');
    });

    test.each([
      ['angel investor advising', `Alice is an angel investor advising [[${ACME}]].`, ACME, 'advises'],
      ['early-stage investor currently at', `Alice is an early-stage investor currently at [[${FUND}]].`, FUND, 'works_at'],
      ['seed investor previously at', `Alice is a seed investor previously at [[${BETA}]].`, BETA, 'works_at'],
      ['angel investor working at', `Alice is an angel investor working at [[${ACME}]].`, ACME, 'works_at'],
      ['founded a company that became', `Alice founded a company that became [[${ACME}]].`, ACME, 'founded'],
    ])('blocker 3: ordinary person bio "%s" keeps its own verb', async (_label, body, target, type) => {
      expect(await extractEdges(ALICE, 'person', body)).toEqual([`${ALICE} --${type}-> ${target}`]);
    });

    test('blocker 3: delegated org clauses on a person page still type the portfolio company as mentions', async () => {
      for (const body of [
        `Alice works at a venture capital fund that invested in [[${ACME}]].`,
        `Alice works at a fund, an early investor in [[${ACME}]].`,
        `Alice joined an investor that backs [[${ACME}]] and invested in [[${BETA}]].`,
        `Alice founded a company that invested in [[${ACME}]].`,
      ]) {
        expect((await extractEdges(ALICE, 'person', body)).filter(e => !e.includes('--mentions->'))).toEqual([]);
      }
    });

    test('blocker 5: passive by-agents with a date or place between verb and agent stay mentions', () => {
      expect(trace(ALICE, 'person', `Acme Example was founded in 2020 by [[${BOB}]].`, BOB).type).toBe('mentions');
      expect(trace(ALICE, 'person', `Acme Example was advised in 2020 by [[${BETA}]].`, BETA).type).toBe('mentions');
      expect(trace(ALICE, 'person', `Alice Example founded [[${ACME}]] in 2020.`, ACME).type).toBe('founded');
    });

    test('blocker 5: qualified advisor titles and a parenthesised portfolio list belong to the other entity', async () => {
      expect(trace(ALICE, 'person', `[[${FUND}]] is a strategic advisor to Beta Example.`, FUND).type).toBe('mentions');
      expect(trace(ALICE, 'person', `Alice Example is a strategic advisor to [[${ACME}]].`, ACME).type).toBe('advises');
      const edges = await extractEdges(ALICE, 'person', `Alice Example is a partner at [[${FUND}]] (portfolio company: [[${ACME}]]).`);
      expect(edges).toContain(`${ALICE} --works_at-> ${FUND}`);
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${FUND}`);
    });

    test('blocker 5: a ./-relative self link on an org page is the page itself, not another org', async () => {
      expect(await extractEdges(FUND, 'company', `[Fund A](./fund-a.md), which invested in [[${ACME}]].`))
        .toContain(`${FUND} --invested_in-> ${ACME}`);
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
      _resetCliOptionsForTest();
      _resetPackCacheForTests();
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

    test('typed NER handles aliases with shorter surface spans, unlinked org relative clauses, and shared-offset siblings', async () => {
      await engine.putPage(FUND, {
        type: 'company',
        title: 'Fund A Capital Management Partners',
        compiled_truth: 'A venture firm.',
        timeline: '',
        frontmatter: {},
      });
      await engine.setPageAliases(FUND, 'default', ['Fund A']);
      await engine.putPage(ACME, {
        type: 'company',
        title: 'Acme Example',
        compiled_truth: 'A startup.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage(ALICE, {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: 'Alice met with Fund A, which invested in Acme Example. Fund A invested in Acme Example.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage('people/bob-example', {
        type: 'person',
        title: 'Bob Example',
        compiled_truth: 'Bob works at Fund A and invested in Acme Example.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage('people/dana-example', {
        type: 'person',
        title: 'Dana Example',
        compiled_truth: 'Dana works at Unlisted Ventures, which invested in Acme Example.',
        timeline: '',
        frontmatter: {},
      });

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
      expect(edges).toContain(`people/bob-example --works_at-> ${FUND}`);
      expect(edges).toContain(`people/bob-example --invested_in-> ${ACME}`);
      expect(edges).not.toContain(`people/dana-example --works_at-> ${ACME}`);
      expect(edges).not.toContain(`people/dana-example --invested_in-> ${ACME}`);
    });

    test('passive advised by and founded by do not emit inverted advises or founded edges', () => {
      expect(traceLinkType('person', 'Alice Example is advised by [[people/bob-example]].', undefined, 'people/bob-example', 'person').type).toBe('mentions');
      expect(traceLinkType('person', 'Alice Example is advised by [[companies/beta-example]].', undefined, 'companies/beta-example', 'company').type).toBe('mentions');
      expect(traceLinkType('company', 'Acme Example is advised by [[companies/beta-example]].', undefined, 'companies/beta-example', 'company').type).toBe('mentions');
      expect(traceLinkType('person', '[[companies/acme-example]] is advised by Bob Example.', undefined, ACME, 'company').type).toBe('mentions');
      expect(traceLinkType('person', '[[companies/acme-example]] was founded by Bob Example.', undefined, ACME, 'company').type).toBe('mentions');
      expect(withPageSlug(ALICE, () => traceLinkType('person', '[[companies/acme-example]] is advised by Alice Example.', undefined, ACME, 'company').type)).toBe('advises');
      expect(withPageSlug(ALICE, () => traceLinkType('person', '[[companies/acme-example]] was founded by Alice Example.', undefined, ACME, 'company').type)).toBe('founded');
    });

    test('U3 board invariant stays intact for partner bios with board roles on portfolio companies', () => {
      const cases = [
        'Alice Example is a partner at Fund A and board observer at [[companies/acme-example]].',
        'Alice Example is a general partner at Fund A and independent director of [[companies/acme-example]].',
        'Alice Example is a principal at Fund A and sits on the board of [[companies/acme-example]].',
        'Alice Example is a board partner at [[companies/acme-example]].',
      ];
      for (const prose of cases) {
        expect(withPageSlug(ALICE, () => traceLinkType('person', prose, undefined, ACME, 'company').type)).toBe('mentions');
      }
    });

    test('valid portfolio company descriptions and first check investments stay invested_in', () => {
      const fundSlug = 'companies/fund-a';
      const cases = [
        '[[companies/acme-example]] is a portfolio company building AI tools.',
        '[[companies/acme-example]] is a portfolio company based in San Francisco.',
        '[[companies/acme-example]] is a portfolio company of Fund A.',
        '[[companies/acme-example]] is a portfolio company from Fund II.',
        '[[companies/acme-example]] is a portfolio company with $10M ARR.',
        '[[companies/acme-example]] was a first check investment for Fund A.',
      ];
      for (const prose of cases) {
        expect(withPageSlug(fundSlug, () => traceLinkType('company', prose, undefined, ACME, 'company').type)).toBe('invested_in');
      }
    });

    test('partner bio prior does not resurrect invested_in after third-party passive or copula investor clauses', () => {
      const bio = 'Alice Example is a partner at Fund A.';
      expect(withPageSlug(ALICE, () => traceLinkType('person', '[[companies/acme-example]] was backed by Other Fund.', bio, ACME, 'company').type)).toBe('mentions');
      expect(withPageSlug(ALICE, () => traceLinkType('person', '[[companies/acme-example]] was backed by [[companies/fund-b]].', bio, ACME, 'company').type)).toBe('mentions');
      expect(withPageSlug(ALICE, () => traceLinkType('person', '[[companies/fund-b]] was an early investor in [[companies/acme-example]].', bio, 'companies/fund-b', 'company').type)).toBe('mentions');
      expect(withPageSlug(ALICE, () => traceLinkType('person', '[[companies/fund-b]] was an early investor in [[companies/acme-example]].', bio, ACME, 'company').type)).toBe('mentions');
    });

    test('closed relative and parenthetical clauses do not suppress subsequent main-clause verbs', () => {
      expect(withPageSlug(ALICE, () => traceLinkType('person', 'Alice Example founded [[companies/fund-a]], which was acquired by Orbit Example, and later founded [[companies/acme-example]].', undefined, ACME, 'company').type)).toBe('founded');
      expect(withPageSlug(ALICE, () => traceLinkType('person', 'Alice Example, whose company was acquired in 2020, works at [[companies/acme-example]].', undefined, ACME, 'company').type)).toBe('works_at');
      expect(withPageSlug(ALICE, () => traceLinkType('person', 'Alice Example (whose background is in ML) advises [[companies/acme-example]].', undefined, ACME, 'company').type)).toBe('advises');
      expect(withPageSlug(ALICE, () => traceLinkType('person', 'Alice Example built a team that ships fast and is now CEO of [[companies/acme-example]].', undefined, ACME, 'company').type)).toBe('works_at');
    });

    test('typed NER handles immediate org subjects, markdown org links, and later alias mentions without leaking invested_in', async () => {
      await engine.putPage(FUND, {
        type: 'company',
        title: 'Fund A Ventures',
        compiled_truth: 'A venture firm.',
        timeline: '',
        frontmatter: {},
      });
      await engine.setPageAliases(FUND, 'default', ['Fund A']);
      await engine.putPage(ACME, { type: 'company', title: 'Acme Example', compiled_truth: 'A startup.', timeline: '', frontmatter: {} });
      await engine.putPage('companies/beta-example', { type: 'company', title: 'Beta Example', compiled_truth: 'A startup.', timeline: '', frontmatter: {} });
      await engine.putPage('companies/delta-example', { type: 'company', title: 'Delta Example', compiled_truth: 'A startup.', timeline: '', frontmatter: {} });
      await engine.putPage(ALICE, {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: 'Fund A Ventures invested in Acme Example.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage('people/bob-example', {
        type: 'person',
        title: 'Bob Example',
        compiled_truth: 'Bob works at Fund A Ventures. Later, Fund A invested in Beta Example.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage('people/carol-example', {
        type: 'person',
        title: 'Carol Example',
        compiled_truth: '[Fund A Ventures](companies/fund-a.md) invested in Delta Example.',
        timeline: '',
        frontmatter: {},
      });

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(edges).not.toContain(`${ALICE} --invested_in-> ${ACME}`);
      expect(edges).not.toContain('people/bob-example --invested_in-> companies/beta-example');
      expect(edges).not.toContain('people/carol-example --invested_in-> companies/delta-example');
      expect(edges).toContain(`people/bob-example --works_at-> ${FUND}`);
    });

    test('typed NER preserves clause across shared-offset sibling alias mentions', async () => {
      await engine.putPage('companies/fund-one', { type: 'company', title: 'Fund One Capital', compiled_truth: 'A fund.', timeline: '', frontmatter: {} });
      await engine.putPage('companies/fund-two', { type: 'company', title: 'Fund Two Ventures', compiled_truth: 'Another fund.', timeline: '', frontmatter: {} });
      await engine.putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice works at Shared Fund.', timeline: '', frontmatter: {} });

      const sharedGazetteer = new Map([['shared', [
        { slug: 'companies/fund-one', source_id: 'default', title: 'Fund One Capital', tokens: ['shared', 'fund'], matchText: 'Shared Fund', shared: true as const },
        { slug: 'companies/fund-two', source_id: 'default', title: 'Fund Two Ventures', tokens: ['shared', 'fund'], matchText: 'Shared Fund', shared: true as const },
      ]]]);
      await extractNerLinks(engine, { gazetteer: sharedGazetteer });

      const edges = await allEdges();
      expect(edges).toContain(`${ALICE} --works_at-> companies/fund-one`);
      expect(edges).toContain(`${ALICE} --works_at-> companies/fund-two`);
    });

    test('typed NER skips non-regex rules on gbrain-base and enforces page_type + target_type on company-brain', async () => {
      await engine.setConfig('schema_pack', 'gbrain-base');
      _resetPackCacheForTests();
      try {
        await engine.putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'Engineer.', timeline: '', frontmatter: {} });
        await engine.putPage(ACME, { type: 'company', title: 'Acme Example', compiled_truth: 'Startup.', timeline: '', frontmatter: {} });
        await engine.putPage('meetings/q1-sync-example', {
          type: 'meeting',
          title: 'Q1 Sync Example',
          compiled_truth: 'Note: Alice Example could not attend; we discussed Acme Example.',
          timeline: '',
          frontmatter: {},
        });
        await engine.putPage('images/board-example', {
          type: 'image',
          title: 'Board Example',
          compiled_truth: 'Photo from Acme Example with Alice Example.',
          timeline: '',
          frontmatter: {},
        });
        const baseRes = await extractNerLinks(engine);
        expect(baseRes.pack_unavailable).toBe(false);
        const baseEdges = await allEdges();
        expect(baseEdges).not.toContain(`meetings/q1-sync-example --attended-> ${ACME}`);
        expect(baseEdges).not.toContain(`meetings/q1-sync-example --attended-> ${ALICE}`);
        expect(baseEdges).not.toContain(`images/board-example --image_of-> ${ACME}`);
        expect(baseEdges).not.toContain(`images/board-example --image_of-> ${ALICE}`);

        await engine.setConfig('schema_pack', 'company-brain');
        _resetPackCacheForTests();
        await engine.putPage('competitors/rival-example', {
          type: 'competitor',
          title: 'Rival Example',
          compiled_truth: 'Rival Example competes with Acme Example.',
          timeline: '',
          frontmatter: {},
        });
        await engine.putPage(ALICE, {
          type: 'person',
          title: 'Alice Example',
          compiled_truth: 'Alice competes with Acme Example.',
          timeline: '',
          frontmatter: {},
        });
        const cbRes = await extractNerLinks(engine);
        expect(cbRes.pack_unavailable).toBe(false);
        const cbEdges = await allEdges();
        expect(cbEdges).toContain(`competitors/rival-example --competes_with-> ${ACME}`);
        expect(cbEdges).not.toContain(`${ALICE} --competes_with-> ${ACME}`);
        expect(cbEdges).not.toContain(`meetings/q1-sync-example --attended-> ${ALICE}`);
      } finally {
        await engine.setConfig('schema_pack', 'gbrain-base-v2');
        _resetPackCacheForTests();
      }
    });

    const BETA = 'companies/beta-example';
    const GAMMA = 'companies/gamma-example';
    const DELTA = 'companies/delta-example';
    const ORBIT = 'companies/orbit-example';
    const BOB = 'people/bob-example';
    const CAROL = 'people/carol-example';
    const DANA = 'people/dana-example';
    const putCompany = (slug: string, title: string, body = 'A company.') =>
      engine.putPage(slug, { type: 'company', title, compiled_truth: body, timeline: '', frontmatter: {} });
    const putPerson = (slug: string, title: string, body: string) =>
      engine.putPage(slug, { type: 'person', title, compiled_truth: body, timeline: '', frontmatter: {} });
    const typedFrom = (edges: string[], slug: string) => edges.filter(e => e.startsWith(`${slug} --`));

    test('blocker 3: typed NER keeps an investor\'s own advising, employment and founding verbs', async () => {
      await putCompany(FUND, 'Fund A');
      await putCompany(ACME, 'Acme Example');
      await putPerson(BOB, 'Bob Example', 'Bob is an angel investor advising Acme Example.');
      await putPerson(DANA, 'Dana Example', 'Dana is a seed investor employed by Fund A.');
      await putPerson(CAROL, 'Carol Example', 'Carol founded a company that became Acme Example.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(edges).toContain(`${BOB} --advises-> ${ACME}`);
      expect(edges).toContain(`${DANA} --works_at-> ${FUND}`);
      expect(edges).toContain(`${CAROL} --founded-> ${ACME}`);
    });

    test('blocker 4: typed NER carries a verb across a coordinated object list', async () => {
      await putCompany(FUND, 'Fund A', 'Fund A invested in Acme Example and Beta Example.');
      await putCompany(ACME, 'Acme Example');
      await putCompany(BETA, 'Beta Example');
      await putCompany(GAMMA, 'Gamma Example');
      await putPerson(ALICE, 'Alice Example', 'Alice Example invested in Acme Example, Beta Example and Gamma Example.');
      await putPerson(BOB, 'Bob Example', 'Fund A invested in Acme Example and Beta Example.');
      await putPerson(CAROL, 'Carol Example', 'Carol works at Fund A, which invested in Acme Example and Beta Example.');
      await putPerson(DANA, 'Dana Example', 'Dana invested in Acme Example and Fund A invested in Beta Example.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(typedFrom(edges, ALICE)).toEqual([ACME, BETA, GAMMA].map(t => `${ALICE} --invested_in-> ${t}`));
      expect(typedFrom(edges, FUND)).toEqual([ACME, BETA].map(t => `${FUND} --invested_in-> ${t}`));
      expect(typedFrom(edges, BOB)).toEqual([]);
      expect(typedFrom(edges, CAROL)).toEqual([`${CAROL} --works_at-> ${FUND}`]);
      expect(typedFrom(edges, DANA)).toEqual([`${DANA} --invested_in-> ${ACME}`]);
    });

    test('blocker 4: typed NER reads company-brain pack rules written after the mention', async () => {
      await engine.setConfig('schema_pack', 'company-brain');
      _resetPackCacheForTests();
      try {
        await putPerson(ALICE, 'Alice Example', 'Engineer.');
        await putCompany(ACME, 'Acme Example', 'Startup.');
        await engine.putPage('customers/orbit-example', {
          type: 'customer', title: 'Orbit Example', compiled_truth: 'Alice Example is our champion and main contact.', timeline: '', frontmatter: {},
        });
        await engine.putPage('competitors/rival-example', {
          type: 'competitor', title: 'Rival Example', compiled_truth: 'Acme Example is a direct competitor to our product.', timeline: '', frontmatter: {},
        });

        const res = await extractNerLinks(engine);
        expect(res.pack_unavailable).toBe(false);

        const edges = await allEdges();
        expect(edges).toContain(`customers/orbit-example --champion-> ${ALICE}`);
        expect(edges).toContain(`competitors/rival-example --competes_with-> ${ACME}`);
      } finally {
        await engine.setConfig('schema_pack', 'gbrain-base-v2');
        _resetPackCacheForTests();
      }
    });

    test('blocker 4: a post-mention role verb types the edge only when the mention is not its subject', async () => {
      await putCompany(FUND, 'Fund A');
      await putCompany(ACME, 'Acme Example');
      await putPerson(ALICE, 'Alice Example', 'Acme Example: invested in 2021, board seat.');
      await putPerson(BOB, 'Bob Example', 'Fund A backed Acme Example.');
      await putPerson(CAROL, 'Carol Example', 'Fund A, which funded Acme Example, is hiring.');
      await putPerson(DANA, 'Dana Example', 'Fund A was founded in 2019. Acme Example was backed by Other Fund.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(typedFrom(edges, ALICE)).toEqual([`${ALICE} --invested_in-> ${ACME}`]);
      expect(typedFrom(edges, BOB)).toEqual([]);
      expect(typedFrom(edges, CAROL)).toEqual([]);
      expect(typedFrom(edges, DANA)).toEqual([]);
    });

    test('blocker 5: typed NER never inverts a passive founded-by', async () => {
      await putCompany(ORBIT, 'Orbit Example', 'Orbit Example was founded by Beta Example.');
      await putCompany(BETA, 'Beta Example');
      await putCompany(ACME, 'Acme Example', 'Acme Example was founded in 2020 by Gamma Example.');
      await putCompany(GAMMA, 'Gamma Example');
      await putPerson(BOB, 'Bob Example', 'Engineer.');
      await putPerson(ALICE, 'Alice Example', 'Alice likes the lab founded by Bob Example.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(edges.filter(e => e.includes('--founded->'))).toEqual([]);
    });

    test('blocker 5: typed NER keeps a delegated clause open across several verbs', async () => {
      await putCompany(FUND, 'Fund A');
      await putCompany(ACME, 'Acme Example');
      await putCompany(BETA, 'Beta Example');
      await putCompany(ORBIT, 'Orbit Example');
      await putPerson(ALICE, 'Alice Example', 'Alice works at Fund A, which backed Beta Example and invested in Acme Example.');
      await putPerson(BOB, 'Bob Example', 'Bob works at Fund A, a venture firm that invested in Beta Example and funded Acme Example.');
      await putPerson(CAROL, 'Carol Example', 'Carol works at Fund A and invested in Acme Example.');
      await putPerson(DANA, 'Dana Example', 'Dana founded Beta Example, which was acquired by Orbit Example, and later founded Acme Example.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(typedFrom(edges, ALICE)).toEqual([`${ALICE} --works_at-> ${FUND}`]);
      expect(typedFrom(edges, BOB)).toEqual([`${BOB} --works_at-> ${FUND}`]);
      expect(typedFrom(edges, CAROL)).toEqual([`${CAROL} --invested_in-> ${ACME}`, `${CAROL} --works_at-> ${FUND}`]);
      expect(typedFrom(edges, DANA)).toEqual([`${DANA} --founded-> ${ACME}`, `${DANA} --founded-> ${BETA}`]);
    });

    test('blocker 5: typed NER sees a repeated org subject on org pages and through link, appositive and possessive wrappers', async () => {
      await putCompany(FUND, 'Fund A', 'A venture firm.');
      await putCompany(ACME, 'Acme Example');
      await putCompany(GAMMA, 'Gamma Example');
      await putCompany(DELTA, 'Delta Example');
      await putCompany(BETA, 'Beta Example', 'Beta Example partnered with Fund A. Fund A invested in Acme Example.');
      await putPerson(BOB, 'Bob Example', "Bob works at Fund A. Fund A's fund backed Acme Example.");
      await putPerson(CAROL, 'Carol Example', 'Carol works at Fund A. Later, [Fund A](companies/fund-a.md) invested in Delta Example.');
      await putPerson(DANA, 'Dana Example', 'Dana works at Fund A. Fund A, an early-stage fund, invested in Gamma Example.');
      await putPerson(ALICE, 'Alice Example', '[the firm](companies/fund-a.md) invested in Acme Example.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(typedFrom(edges, BETA)).toEqual([]);
      expect(typedFrom(edges, BOB)).toEqual([`${BOB} --works_at-> ${FUND}`]);
      expect(typedFrom(edges, CAROL)).toEqual([`${CAROL} --works_at-> ${FUND}`]);
      expect(typedFrom(edges, DANA)).toEqual([`${DANA} --works_at-> ${FUND}`]);
      expect(typedFrom(edges, ALICE)).toEqual([]);
    });

    test('typed NER preserves coordinated object followed by a trailing adverb', async () => {
      await putCompany(ACME, 'Acme Example');
      await putCompany(BETA, 'Beta Example');
      await putPerson(ALICE, 'Alice Example', 'Alice invested in Acme Example and Beta Example together.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(typedFrom(edges, ALICE)).toEqual([`${ALICE} --invested_in-> ${ACME}`, `${ALICE} --invested_in-> ${BETA}`]);
    });

    test('typed NER suppresses comma-dated passive started-by on org page', async () => {
      await putCompany(BETA, 'Beta Example');
      await putCompany(ORBIT, 'Orbit Example', 'Orbit Example was started on March 12, 2020 by Beta Example.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(typedFrom(edges, ORBIT)).toEqual([]);
    });

    test('typed NER keeps delegated clause open across an inline markdown link', async () => {
      await putCompany(FUND, 'Fund A', 'A venture firm.');
      await putCompany(ACME, 'Acme Example');
      await putCompany(BETA, 'Beta Example');
      await putPerson(DANA, 'Dana Example', 'Dana works at Fund A, which backed [Beta Example](companies/beta-example.md) and invested in Acme Example.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(typedFrom(edges, DANA)).toEqual([`${DANA} --works_at-> ${FUND}`]);
    });

    test('typed NER sees a repeated org subject through a descriptive markdown link label', async () => {
      await putCompany(FUND, 'Fund A', 'A venture firm.');
      await putCompany(ACME, 'Acme Example');
      await putPerson(BOB, 'Bob Example', 'Bob works at Fund A. Later, [the firm](companies/fund-a.md) invested in Acme Example.');

      await extractNerLinks(engine);

      const edges = await allEdges();
      expect(typedFrom(edges, BOB)).toEqual([`${BOB} --works_at-> ${FUND}`]);
    });

    test('joined relative markdown link as CTO emits works_at without bleeding onto the next timeline entry', async () => {
      const slugs = new Set([ACME, BETA]);
      const localResolver: SlugResolver = {
        resolve: async (name: string) => {
          const cleaned = name.replace(/^\[\[|\]\]$/g, '').trim().toLowerCase().replace(/\s+/g, '-');
          for (const s of slugs) if (s === cleaned || s.endsWith('/' + cleaned)) return s;
          return null;
        },
        resolveBasenameMatches: async () => [],
      };
      const content = [
        'Alice is CTO of Beta Example.',
        '',
        '## Timeline',
        '',
        '- **2019-02-01** | linkedin — Joined [Acme](../companies/acme-example) as CTO',
        '- **2024-06-01** | note — Met [Beta](../companies/beta-example) at a conference',
      ].join('\n');
      const { candidates } = await extractPageLinks(ALICE, content, {}, 'person', localResolver, { targetType, skipFrontmatter: true });
      expect(candidates.map(c => `${c.targetSlug}:${c.linkType}`).sort()).toEqual([
        `${ACME}:works_at`,
        `${BETA}:mentions`,
      ]);
    });
  });
});
