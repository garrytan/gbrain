/** A `#` line in the header of a connector page's file: a comment only when no value changes without it. Synthetic data only. */
import { describe, expect, test } from 'bun:test';
import { hasHeaderComment } from '../src/core/connectors/header-comment.ts';
import { dumpFrontmatterYaml } from '../src/core/data-frontmatter.ts';
import { renderRepoCard } from '../src/core/github-source.ts';
import { renderCalendarEventPage, renderPersonPage } from '../src/core/google/google-render.ts';

const file = (header: string) => `---\n${header}\n---\n\n# Title\n\n# not a comment\n`;

describe('hasHeaderComment', () => {
  test.each(['title: a\n# note', '# note\ntitle: a', 'title: a # note', '  # note\ntitle: a', 'list:\n  - a\n  # note\n  - b', 'title: a\n#', 'title: |\n  text\n# note'])('%j has one', header => {
    expect(hasHeaderComment(file(header))).toBe(true);
    expect(hasHeaderComment(file(header).replaceAll('\n', '\r\n'))).toBe(true);
    expect(hasHeaderComment(`\uFEFF${file(header)}`)).toBe(true);
  });
  test.each(['title: a', 'title: "#general a # b"', "title: 'it # is'", 'title: a#b', 'title: |\n  # head\n  text', 'title: >-\n  a\n  # b', 'title: "a\n  # b"', 'title: [unclosed # x'])('%j has none', header => {
    expect(hasHeaderComment(file(header))).toBe(false);
  });
  test('a file without a header has none', () => { expect(hasHeaderComment('# Title\n\n# x\n')).toBe(false); });
  test('text from a provider in a header gbrain wrote is never one', () => {
    for (const text of ['#1', 'a # b', '# x\n# y', ' # z', 'line\n # b\nline', `"quoted" # '`, `${'long words '.repeat(200)}# tail`]) {
      for (const lineWidth of [undefined, 1000]) expect(hasHeaderComment(`---\n${dumpFrontmatterYaml({ title: text, list: [text, text], nested: { text } }, lineWidth ? { lineWidth } : {})}---\n\n${text}\n`)).toBe(false);
      const event = renderCalendarEventPage({ id: 'evt-one', summary: text, description: text, startIso: '2026-01-05T10:00:00Z', endIso: '2026-01-05T11:00:00Z', allDay: false, organizer: text, attendees: [], location: text, hangoutLink: null, htmlLink: null, status: 'confirmed', account: 'owner@example.invalid' })!;
      const person = renderPersonPage({ resourceName: 'people/one', displayName: `Alice Example ${text}`, emails: ['alice@example.invalid'], phones: [], organization: text, title: text, groups: [{ id: 'g', name: text }], deleted: false })!;
      const repo = renderRepoCard('acme-example/widget', { full_name: 'acme-example/widget', private: false, archived: false, default_branch: 'main', description: text });
      expect([event.markdown, person.markdown, repo].map(hasHeaderComment)).toEqual([false, false, false]);
    }
  });
});
