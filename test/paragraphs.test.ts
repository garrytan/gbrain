/**
 * Paragraph ids and value-substitution claims (src/core/paragraphs.ts, GST-4444). Pure functions, no engine.
 *
 * Protects: a paragraph id is a content hash that survives edits elsewhere on the page and ignores headings,
 * frontmatter, comments and gbrain-managed blocks (the facts fence), so a facts rewrite never moves a citation;
 * text claims find "<entity> <attribute> <Value>" only in sentences that name the entity, so two notes that give one
 * attribute different values disagree while unrelated sentences, other entities and dates yield nothing.
 */
import { describe, expect, test } from 'bun:test';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';
import { entityNames, hasCompetingSubject, mentionsValue, pageParagraphs, paragraphAnchor, paragraphId, textClaims } from '../src/core/paragraphs.ts';

const BODY = '# Acme example\n\nAcme example builds widgets in Lisbon.\n\nThe flagship product of Acme example is the Vexo Mark 3.\n';

describe('pageParagraphs', () => {
  test('ids are content hashes with line spans; headings are not paragraphs', () => {
    const ps = pageParagraphs(BODY);
    expect(ps.map(p => p.text)).toEqual(['Acme example builds widgets in Lisbon.', 'The flagship product of Acme example is the Vexo Mark 3.']);
    expect(ps[0]).toMatchObject({ ordinal: 1, line_start: 3, line_end: 3, id: paragraphId('Acme example builds widgets in Lisbon.') });
    expect(ps[0]!.id).toMatch(/^p-[0-9a-f]{12}$/);
    expect(paragraphAnchor('companies/acme-example', ps[0]!.id)).toBe(`companies/acme-example#${ps[0]!.id}`);
  });

  test('an edit to one paragraph leaves the other ids unchanged; whitespace does not matter', () => {
    const before = pageParagraphs(BODY).map(p => p.id);
    const after = pageParagraphs(BODY.replace('Lisbon', 'Porto') + '\nA new   closing\nline.\n').map(p => p.id);
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toBe(paragraphId('A new closing line.'));
  });

  test('frontmatter, comments and the facts fence never become paragraphs; code blocks stay whole', () => {
    const body = '---\ntitle: x\n---\nKept one.\n\n<!-- a note -->\n\n<!--- gbrain:facts:begin -->\n| fact |\n\n| row |\n<!--- gbrain:facts:end -->\n\n```\na\n\nb\n```\n';
    expect(pageParagraphs(body).map(p => p.text)).toEqual(['Kept one.', '``` a b ```']);
  });

  test('two facts begin markers before an end hide the rest of the page, as remote reads do', () => {
    const body = `Kept one.\n\n${FACTS_FENCE_BEGIN}\n| a |\n${FACTS_FENCE_BEGIN}\n| b |\n${FACTS_FENCE_END}\n\nAcme example builds widgets in Braga.\n`;
    expect(pageParagraphs(body).map(p => p.text)).toEqual(['Kept one.']);
  });

  test('unclosed comments and managed openers parse in linear time', () => {
    for (const opener of ['<!-- ', '<!--- gbrain:x:begin -->\n']) {
      const started = performance.now();
      pageParagraphs(`Kept one.\n\n${'x\n'.repeat(10)}${opener.repeat(40_000)}`);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });

  test('an unclosed managed block hides everything after its opening marker', () => {
    const body = 'Kept one.\n\n<!--- gbrain:facts:begin -->\n| Acme example private row |\n\nAcme example builds widgets in Braga.\n';
    expect(pageParagraphs(body).map(p => p.text)).toEqual(['Kept one.']);
  });
});

describe('textClaims', () => {
  const names = entityNames('companies/acme-example', 'Acme example');

  test('finds the attribute and value of a sentence that names the entity', () => {
    expect(textClaims('Acme example builds widgets in Lisbon.', names)).toMatchObject([{ attribute: 'builds widgets in', value: 'lisbon', display: 'Lisbon', change_cue: false }]);
    expect(textClaims('A note says [Acme example](../x.md) moved all production of its widgets to Porto, and Acme example builds widgets in Porto from this month.', names)
      .map(c => [c.attribute, c.value, c.change_cue])).toEqual([['its widgets to', 'porto', true], ['builds widgets in', 'porto', true]]);
  });

  test('numbers take the next word into the attribute; the entity reads as @', () => {
    expect(textClaims('Acme example employs 120 people.', names).map(c => [c.attribute, c.value])).toEqual([['@ employs _ people', '120']]);
    expect(textClaims('acme-example has 40 employees.', names).map(c => [c.attribute, c.value])).toEqual([['@ has _ employees', '40']]);
  });

  test('no claim without the entity, a value, an attribute word, or for a date word', () => {
    expect(textClaims('Globex example builds widgets in Porto.', names)).toEqual([]);
    expect(textClaims('Acme example has an office dog.', names)).toEqual([]);
    expect(textClaims('Acme example is in Porto.', names)).toEqual([]);
    expect(textClaims('Acme example ships widgets in March.', names)).toEqual([]);
  });

  test('entityNames and mentionsValue', () => {
    expect(entityNames('people/alice-example', 'Alice Example', ['Al Ex'])).toEqual(['Alice Example', 'alice-example', 'alice example', 'Al Ex']);
    expect(mentionsValue('It builds widgets in Porto now.', 'Porto')).toBe(true);
    expect(mentionsValue('It builds widgets in Portogruaro.', 'Porto')).toBe(false);
  });

  test('a paragraph of unclosed brackets parses in linear time', () => {
    const started = performance.now();
    textClaims(`Acme example builds widgets in Lisbon. ${'['.repeat(200_000)}`, ['Acme example']);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('a value ends at a comma or bracket, and digit groups join', () => {
    const names = ['Acme example'];
    const value = (t: string) => textClaims(t, names).map(c => c.value);
    expect(value('Acme example builds widgets in Lisbon, Portugal.')).toEqual(['lisbon']);
    expect(value('Acme example builds widgets in Lisbon (Portugal).')).toEqual(['lisbon']);
    expect(value('Acme example builds widgets in New York.')).toEqual(['new york']);
    expect(value('The flagship product of Acme example is the Vexo Mark 3 Pro.')).toEqual(['vexo mark 3 pro']);
    expect(value('Acme example employs 1,200 people.')).toEqual(['1200']);
    expect(mentionsValue('It employs 1,200 people.', '1200')).toBe(true);
  });

  test('GST-4628: temporal adverbs do not shift claim attributes (dated_change)', () => {
    const base = textClaims('Acme example is based in Austin.', names);
    for (const sentence of [
      'Acme example is now based in Denver.',
      'Acme example is currently based in Denver.',
      'Acme example was recently based in Denver.',
      'Acme example is still based in Denver.',
      'Acme example was previously based in Denver.',
      'Acme example was formerly based in Denver.',
      'Today, Acme example is based in Denver.',
      'Currently, Acme example is based in Denver.',
    ]) {
      const got = textClaims(sentence, names);
      expect(got, sentence).toHaveLength(1);
      expect(got[0]!.attribute, sentence).toBe(base[0]!.attribute);
      expect(got[0]!.value, sentence).toBe('denver');
    }
    expect(textClaims('Acme example now employs 200 people.', names).map(c => [c.attribute, c.value])).toEqual([['@ employs _ people', '200']]);
    expect(textClaims('Acme example currently has 200 employees.', names).map(c => [c.attribute, c.value])).toEqual([['@ has _ employees', '200']]);
  });

  test('GST-4628: subject-position entity and role flips match across phrasings', () => {
    const alice = entityNames('people/alice-example', 'Alice Example');
    for (const [sentence, expected] of [
      ['Alice Example is CEO of Acme example.', 'alice example'],
      ['Bob Example is now the CEO of Acme example.', 'bob example'],
      ['Carol Example became CEO of Acme example.', 'carol example'],
      ['Dave Example serves as CEO of Acme example.', 'dave example'],
      ['The CEO of Acme example is Eve Example.', 'eve example'],
      ["Acme example's CEO is Frank Example.", 'frank example'],
      ["Acme example's Chief Executive Officer is Grace Example.", 'grace example'],
      ['Acme example named Heidi Example as its new CEO.', 'heidi example'],
    ] as const) {
      const claims = textClaims(sentence, names);
      expect(claims.some(c => c.attribute === 'ceo of @' && c.value === expected), `${sentence} -> ${JSON.stringify(claims)}`).toBe(true);
    }
    for (const [sentence, expectedAttr, expected] of [
      ['Alice Example is CEO of Acme example.', '@ role at acme', 'ceo'],
      ['Alice Example became CTO of Acme example.', '@ role at acme', 'cto'],
      ['Alice Example serves as CEO.', '@ role', 'ceo'],
      ['Alice Example serves as CTO.', '@ role', 'cto'],
      ['Alice Example is now Chief Financial Officer of Acme example.', '@ role at acme', 'cfo'],
    ] as const) {
      const claims = textClaims(sentence, alice);
      expect(claims.some(c => c.attribute === expectedAttr && c.value === expected), `${sentence} -> ${JSON.stringify(claims)}`).toBe(true);
    }
  });

  test('GST-4628: numeric sign reversals preserve polarity and mentionsValue respects signs', () => {
    const pos = textClaims('Acme example revenue growth was +12%.', names);
    const neg = textClaims('Acme example revenue growth was -12%.', names);
    const plain = textClaims('Acme example revenue growth was 12%.', names);
    const unicodeNeg = textClaims('Acme example revenue growth was −12%.', names);
    expect(pos).toHaveLength(1);
    expect(neg).toHaveLength(1);
    expect(pos[0]!.attribute).toBe(neg[0]!.attribute);
    expect(pos[0]!.value).toBe('12%');
    expect(plain[0]!.value).toBe('12%');
    expect(neg[0]!.value).toBe('-12%');
    expect(unicodeNeg[0]!.value).toBe('-12%');
    expect(pos[0]!.display).toBe('+12%');
    expect(neg[0]!.display).toBe('-12%');
    expect(mentionsValue('Acme example revenue growth was +12%.', '-12%')).toBe(false);
    expect(mentionsValue('Acme example revenue growth was 12%.', '-12%')).toBe(false);
    expect(mentionsValue('Acme example revenue growth was -12%.', '-12%')).toBe(true);
    expect(mentionsValue('Acme example revenue growth was +12%.', '+12%')).toBe(true);
    expect(mentionsValue('Acme example revenue growth was 12%.', '+12%')).toBe(true);
  });

  test('GST-4628: relocation and high-signal verb synonyms normalize without false positives', () => {
    for (const sentence of [
      'Acme example is based in Austin.',
      'Acme example is headquartered in Denver.',
      'Acme example is located in Seattle.',
      'Acme example moved to Portland.',
      'Acme example relocated to Chicago.',
      'Acme example moved its headquarters to Boston.',
      "Acme example's HQ is in Miami.",
      'Denver is the headquarters of Acme example.',
    ]) {
      const claims = textClaims(sentence, names);
      expect(claims.some(c => c.attribute === 'based in'), `${sentence} -> ${JSON.stringify(claims)}`).toBe(true);
    }
    for (const verb of ['builds', 'manufactures', 'produces', 'makes']) {
      expect(textClaims(`Acme example ${verb} widgets in Porto.`, names)).toMatchObject([{ attribute: 'builds widgets in', value: 'porto' }]);
    }
    expect(textClaims('Acme example opened a branch in Chicago.', names).some(c => c.attribute === 'based in')).toBe(false);
    expect(textClaims('Acme example hosted a summit in Chicago.', names).some(c => c.attribute === 'based in')).toBe(false);
    const alice = entityNames('people/alice-example', 'Alice Example');
    expect(textClaims('Alice Example is a founder of Acme example.', alice).some(c => c.attribute === '@ role')).toBe(false);
    expect(textClaims('Alice Example is a board member at Beta Corp.', alice).some(c => c.attribute === '@ role')).toBe(false);
    expect(textClaims('Alice Example is a co-founder of Acme example.', names).some(c => c.attribute.endsWith(' of @'))).toBe(false);
  });

  test('GST-4628: co-mentioned entity claims are not attributed to the queried entity', () => {
    const alice = entityNames('people/alice-example', 'Alice Example');
    expect(textClaims('Acme example partnered with Beta Corp, which is based in Boston.', names).some(c => c.value === 'boston')).toBe(false);
    expect(textClaims('Beta Corp is based in Boston and partnered with Acme example.', names).some(c => c.value === 'boston')).toBe(false);
    expect(textClaims('Acme example is based in Austin, while Beta Corp is based in Boston.', names).map(c => c.value)).toEqual(['austin']);
    expect(textClaims('Alice Example met Bob Example, who works at Beta Corp.', alice).some(c => c.value === 'beta corp')).toBe(false);
    expect(textClaims('According to Alice Example, Beta Corp is based in Boston.', alice).some(c => c.value === 'boston')).toBe(false);
    expect(textClaims('Alice Example works at Acme example, which is based in Austin.', names)).toMatchObject([{ attribute: 'based in', value: 'austin' }]);
    expect(textClaims('Alice Example works at Acme example, which is based in Austin.', alice).some(c => c.value === 'austin')).toBe(false);
  });

  test('GST-4628: heading-carried entity context keeps paragraph ids immutable and guards against conflicting subjects', () => {
    const bare = pageParagraphs('It is now based in Denver.\n\nBeta Corp is based in Boston.\n');
    const headed = pageParagraphs('# Q1 Review\n\n## Acme example\n\nIt is now based in Denver.\n\n### Locations\n\nBased in Seattle.\n\nBeta Corp is based in Boston.\n\n## Beta Corp\n\nIt is based in Boston.\n');
    expect(headed[0]!.id).toBe(bare[0]!.id);
    expect(headed[2]!.id).toBe(bare[1]!.id);
    const tc = textClaims as (text: string, names: readonly string[], opts?: { headingEntity?: boolean }) => ReturnType<typeof textClaims>;
    expect(tc('It is now based in Denver.', names, { headingEntity: true })).toMatchObject([{ attribute: 'based in', value: 'denver' }]);
    expect(tc('Based in Seattle.', names, { headingEntity: true })).toMatchObject([{ attribute: 'based in', value: 'seattle' }]);
    expect(tc('CEO: Bob Example.', names, { headingEntity: true })).toMatchObject([{ attribute: 'ceo of @', value: 'bob example' }]);
    expect(tc('Alice Example is the CEO.', names, { headingEntity: true })).toMatchObject([{ attribute: 'ceo of @', value: 'alice example' }]);
    expect(tc('Beta Corp is based in Boston.', names, { headingEntity: true })).toEqual([]);
    expect(tc('Alice Example is the CEO of Beta Corp.', names, { headingEntity: true })).toEqual([]);
  });

  test('GST-4628: a line of 7+ hashes is not a heading and keeps its immutable paragraph id', () => {
    const ps = pageParagraphs('Intro.\n\n##########\nAcme example is based in Austin.');
    expect(ps.map(p => p.id)).toContain('p-2b1e2a443d2a');
    expect(ps[1]?.headings).toEqual([]);
    const csharp = pageParagraphs('### C#\n\nUsed for services.');
    expect(csharp[0]?.headings).toEqual(['C#']);
  });

  test('GST-4628: NBSP and Unicode-whitespace headings keep exact pre-existing paragraph ids', () => {
    const nbsp = pageParagraphs('#\u00a0Overview\nAcme Example is based in Paris.');
    expect(nbsp[0]?.id).toBe('p-5e5fe938cc3d');
    expect(nbsp[0]?.headings).toEqual(['Overview']);
  });

  test('GST-4628: Chief Product Officer and Chief People Officer stay distinct, employer-scoped roles do not cross-conflict, compound was-verbs extract, and introductory adverbs do not bypass hasCompetingSubject', () => {
    const cProd = textClaims('Alice Example is Chief Product Officer of Acme example.', names);
    const cPpl = textClaims('Bob Example is Chief People Officer of Acme example.', names);
    expect(cProd.some(c => c.value === 'alice example')).toBe(true);
    expect(cPpl.some(c => c.value === 'bob example')).toBe(true);
    expect(cProd.find(c => c.value === 'alice example')!.attribute).not.toBe(cPpl.find(c => c.value === 'bob example')!.attribute);

    const alice = entityNames('people/alice-example', 'Alice Example');
    const alphaRole = textClaims('Alice Example is CEO of Alpha.', alice).find(c => c.value === 'ceo');
    const betaRole = textClaims('Alice Example is CTO of Beta.', alice).find(c => c.value === 'cto');
    expect(alphaRole?.attribute).toBe('@ role at alpha');
    expect(betaRole?.attribute).toBe('@ role at beta');

    expect(textClaims('Alice Example was appointed CEO of Acme example.', names).some(c => c.attribute === 'ceo of @' && c.value === 'alice example')).toBe(true);
    expect(textClaims('Alice Example was promoted to CTO of Acme example.', names).some(c => c.attribute === 'cto of @' && c.value === 'alice example')).toBe(true);

    expect(hasCompetingSubject('Today, Beta Corp opened a branch.', names)).toBe(true);
    expect(hasCompetingSubject('In Q1, Beta Corp opened a branch.', names)).toBe(true);
    expect(hasCompetingSubject('Today, relocated headquarters to Denver.', names)).toBe(false);
  });

  test('Pass-3 / GST-4633: prototype keys are not roles, possessive acronym/of-forms extract, and recurring dated/weekly log templates emit 0 claims', () => {
    // Prototype-chain guard on SINGLE_COMPANY_ROLES
    expect(textClaims("Acme example's constructor is Bob Example.", names).some(c => c.attribute === 'constructor of @')).toBe(false);
    expect(textClaims('Constructor: Bob Example.', names, { headingEntity: true })).toEqual([]);
    expect(hasCompetingSubject('Constructor builds widgets.', names)).toBe(true);

    // Possessive forms (including uppercase acronyms, trailing apostrophe after s, HQ movement, and "of @" parity)
    const pogrun = entityNames('companies/pogrun', 'Pogrun');
    expect(textClaims("Pogrun's SLA is 99.9%.", pogrun)).toMatchObject([{ attribute: '@ sla is', value: '99.9%' }]);
    expect(textClaims("Pogrun's NPS is 72.", pogrun)).toMatchObject([{ attribute: '@ nps is', value: '72' }]);
    expect(textClaims("Pogrun's API is GraphQL.", pogrun)).toMatchObject([{ attribute: '@ api is', value: 'graphql' }]);
    expect(textClaims("Pogrun's DB is Postgres.", pogrun)).toMatchObject([{ attribute: '@ db is', value: 'postgres' }]);
    expect(textClaims("Pogrun's headquarters moved to Denver.", pogrun)).toMatchObject([{ attribute: 'based in', value: 'denver' }]);
    expect(textClaims('The headquarters of Pogrun is Austin.', pogrun)).toMatchObject([{ attribute: 'based in', value: 'austin' }]);
    expect(textClaims("Pogrun's database is Postgres.", pogrun)[0]?.attribute).toBe(textClaims('The database of Pogrun is Postgres.', pogrun)[0]?.attribute);
    const nexus = entityNames('companies/nexus', 'Nexus');
    expect(textClaims("Nexus' headquarters is Seattle.", nexus)).toMatchObject([{ attribute: 'based in', value: 'seattle' }]);

    // Recurring weekly/dated log templates must NOT produce conflicting date values
    for (const decoy of [
      'Acme example closed cleanly during 2025-W02.',
      'Acme example closed cleanly during 2025-W39.',
      'Acme example check passed on 2025-03-14.',
      'Acme example sprint completed in 2025-Q2.',
      'Acme example sync ran in 2025-03.',
      'Acme example review completed in March 2025.',
      'Acme example check passed on March 14.',
      'Acme example closed cleanly in week 2.',
      'Acme example closed cleanly (2025-W02).',
      'Acme example weekly check 2025-W02 passed.',
    ]) {
      expect(textClaims(decoy, names), decoy).toEqual([]);
    }

    // Explicit date-valued attributes, singular origin years, and numeric counts/currency matching 19xx/20xx stay intact
    expect(textClaims("Acme example's launch date is 2025-05-01.", names)).toMatchObject([{ attribute: 'launch date is', value: '2025-05-01' }]);
    expect(textClaims("Acme example's target quarter is 2025-Q3.", names)).toMatchObject([{ attribute: 'target quarter is', value: '2025-q3' }]);
    expect(textClaims('Acme example was founded in 2019.', names)).toMatchObject([{ attribute: 'is founded in', value: '2019' }]);
    expect(textClaims('Acme example employs 2025 people.', names)).toMatchObject([{ attribute: '@ employs _ people', value: '2025' }]);
    expect(textClaims("Acme example's pricing is $2025.", names)).toMatchObject([{ attribute: '@ pricing is', value: '2025' }]);
  });

  test('Pass-2 review fixes: possessive third-party subjects, rescheduled launch dates, proposed relocations, telegraphic milestones, and duplicate paragraph headings', () => {
    // Possessive third-party subjects must NOT attribute their location or counts to the owning entity
    expect(textClaims("Acme example's partner Beta Corp is based in Berlin.", names).some(c => c.attribute === 'based in' || c.value === 'berlin')).toBe(false);
    expect(textClaims("Acme example's supplier is based in Boston.", names).some(c => c.attribute === 'based in' || c.value === 'boston')).toBe(false);
    expect(textClaims("Acme example's supplier employs 500 people.", names).some(c => c.value === '500')).toBe(false);
    expect(textClaims("Acme example's lead investor is Fund A.", names)).toMatchObject([{ attribute: 'lead investor is', value: 'fund a' }]);
    expect(textClaims("Acme example's supplier is Beta Corp.", names)).toMatchObject([{ attribute: '@ supplier is', value: 'beta corp' }]);

    // Rescheduled milestone dates remain extractable while recurring dated logs stay suppressed
    expect(textClaims('Acme example launches on 2026-12-01.', names)).toMatchObject([{ attribute: '@ launches on', value: '2026-12-01' }]);
    expect(textClaims('Acme example launches on 2026-12-15.', names)).toMatchObject([{ attribute: '@ launches on', value: '2026-12-15' }]);

    // Proposed relocations must NOT normalize into accomplished 'based in'
    expect(textClaims('Acme example planned to move its headquarters to Boston.', names).some(c => c.attribute === 'based in')).toBe(false);
    expect(textClaims('Acme example moved its headquarters to Boston.', names)).toMatchObject([{ attribute: 'based in', value: 'boston' }]);

    // Ordinary subject-omitted milestones under an entity heading are NOT competing companies
    expect(hasCompetingSubject('Signed a lease.', names)).toBe(false);
    expect(hasCompetingSubject('Closed its seed round.', names)).toBe(false);
    expect(hasCompetingSubject('Completed the audit.', names)).toBe(false);
    expect(hasCompetingSubject('Beta Corp opened a branch.', names)).toBe(true);
    expect(hasCompetingSubject('Constructor builds widgets.', names)).toBe(true);

    // Duplicate paragraph text keeps all heading stacks without changing its immutable id
    const dup = pageParagraphs('## Acme example\n\nOpened a branch.\n\n## Beta Corp\n\nOpened a branch.');
    expect(dup).toHaveLength(1);
    expect(dup[0]!.allHeadings).toEqual([['Acme example'], ['Beta Corp']]);

    // Appointing someone to another organization must NOT attribute that role to the appointing entity (Astra #5)
    expect(textClaims('Acme example appointed Alice Example as CEO of Beta Corp.', names).some(c => c.attribute === 'ceo of @')).toBe(false);
    expect(textClaims('Acme example appointed Alice Example as CEO of Acme example.', names).some(c => c.attribute === 'ceo of @' && c.value === 'alice example')).toBe(true);

    // Crafted 8 KB possessive relational-noun sentence stays linear O(n) (< 50 ms, never cubic; Opus adversarial #1)
    const crafted = "Acme example's " + 'partner Zed '.repeat(650) + 'is based in Berlin.';
    const t0 = performance.now();
    const craftedClaims = textClaims(crafted, names);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(craftedClaims.some(c => c.attribute === 'based in' && c.value === 'berlin')).toBe(false);
  });

  test('#11542: heading-scoped pronoun and telegraphic clauses preserve numeric unit claims while rejecting bare numbers and expletive-It noise', () => {
    const cobalt = ['Cobalt'];
    const explicit = textClaims('Cobalt has 36 employees.', cobalt, { headingEntity: true });
    const pronoun = textClaims('It has 36 employees.', cobalt, { headingEntity: true });
    expect(explicit).toMatchObject([{ attribute: '@ has _ employees', value: '36', display: '36' }]);
    expect(pronoun.map(c => [c.attribute, c.value])).toEqual(explicit.map(c => [c.attribute, c.value]));
    expect(textClaims('They have 40 staff.', cobalt, { headingEntity: true }).map(c => [c.attribute, c.value])).toEqual([['@ have _ staff', '40']]);
    expect(textClaims('The company has 50 people.', cobalt, { headingEntity: true }).map(c => [c.attribute, c.value])).toEqual([['@ has _ people', '50']]);
    expect(textClaims('Has 36 employees.', cobalt, { headingEntity: true }).map(c => [c.attribute, c.value])).toEqual([['@ has _ employees', '36']]);
    expect(textClaims('It has $12M ARR.', cobalt, { headingEntity: true }).map(c => [c.attribute, c.value])).toEqual([['@ has _ arr', '12m']]);
    // Rejection controls: bare numbers, unscoped pronouns, expletive-It clauses, and competing subjects stay rejected.
    expect(textClaims('It has 36.', cobalt, { headingEntity: true })).toEqual([]);
    expect(textClaims('It is 36.', cobalt, { headingEntity: true })).toEqual([]);
    expect(textClaims('It has 36 employees.', cobalt, { headingEntity: false })).toEqual([]);
    expect(textClaims('It was 3 days ago.', cobalt, { headingEntity: true })).toEqual([]);
    expect(textClaims('It has been 3 days.', cobalt, { headingEntity: true })).toEqual([]);
    expect(textClaims('It had been 2 weeks.', cobalt, { headingEntity: true })).toEqual([]);
    expect(textClaims('It is 100% clear.', cobalt, { headingEntity: true })).toEqual([]);
    expect(textClaims('Beta Corp has 36 employees.', cobalt, { headingEntity: true })).toEqual([]);
  });
});
