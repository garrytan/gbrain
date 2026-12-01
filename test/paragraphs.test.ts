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
import { entityNames, mentionsValue, pageParagraphs, paragraphAnchor, paragraphId, textClaims } from '../src/core/paragraphs.ts';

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
});
