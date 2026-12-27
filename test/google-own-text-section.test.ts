/** The notes on a mail page, cut out of a page stored in any number of rows, leave the same mail as cut out of the whole text. */
import { expect, test } from 'bun:test';
import { isMailPage, OWN_TEXT_BEGIN, OWN_TEXT_END, OWN_TEXT_HEADING, ownTextSpans, rowWithoutOwnText, withoutOwnText } from '../src/core/google/own-text-section.ts';

const MAIL = '# Alpha planning\n\n## Bob Example, Monday\n\nThe first message.\n\n## Alice Example, Tuesday\n\nThe last message.';
const page = (notes: string, after = '') => `${MAIL}\n\n${OWN_TEXT_HEADING}\n\n${OWN_TEXT_BEGIN}\n${notes}\n${OWN_TEXT_END}${after}`;
const cut = (rows: string[]) => {
  const spans = ownTextSpans(rows.flatMap((text, index) => text.includes(OWN_TEXT_BEGIN) || text.includes(OWN_TEXT_END) ? [{ index, text }] : []));
  return rows.map((text, index) => rowWithoutOwnText(spans, index, text)).join('').trimEnd();
};

test('wherever the rows are cut between two lines, the notes are gone and the mail is whole', () => {
  for (const text of [page('One note.'), page('## Bob Example, Friday\n\nI owe you a boat.\n\nMore.', '\n\n## Facts\n\nA table.')]) {
    const lines = text.split('\n').map((line, i, all) => i < all.length - 1 ? `${line}\n` : line);
    const whole = withoutOwnText(text);
    expect(whole).not.toContain('Notes added');
    for (let a = 1; a < lines.length; a++) for (let b = a + 1; b <= lines.length; b++) {
      const rows = [lines.slice(0, a), lines.slice(a, b), lines.slice(b)].map(part => part.join('')).filter(Boolean);
      expect(cut(rows).replace(/\n{2,}/g, '\n\n')).toBe(whole.replace(/\n{2,}/g, '\n\n'));
    }
  }
});

test('a page without a whole section keeps every word', () => {
  for (const text of [MAIL, `${MAIL}\n${OWN_TEXT_END}\nmore\n${OWN_TEXT_BEGIN}\n`, `${MAIL}\nquoted ${OWN_TEXT_BEGIN} and ${OWN_TEXT_END}`, `${MAIL}\n\n${OWN_TEXT_HEADING}`]) {
    expect(cut([text])).toBe(text.trimEnd());
    expect(cut(text.split(/(?<=\n)/))).toBe(text.trimEnd());
  }
  expect([isMailPage({ type: 'email' }), isMailPage({ type: 'note', frontmatter: { thread_id: 'a1' } }), isMailPage({ type: 'meeting', frontmatter: {} })]).toEqual([true, true, false]);
});

test('mail between two sections, or after a begin mark somebody quoted, is kept', () => {
  const section = (note: string) => `${OWN_TEXT_BEGIN}\n${note}\n${OWN_TEXT_END}`;
  for (const text of [`# Mail\n\n${section('First note.')}\n\n${MAIL}\n\n${OWN_TEXT_HEADING}\n\n${section('Last note.')}`,
    `# Mail\n\n${OWN_TEXT_BEGIN}\n\n${MAIL}\n\n${OWN_TEXT_HEADING}\r\n\r\n${section('Last note.')}`]) {
    for (const rows of [[text], text.split(/(?<=\n)/)]) {
      expect(cut(rows)).toContain(MAIL);
      expect(cut(rows)).not.toMatch(/ note\.|Notes added/);
    }
  }
});
