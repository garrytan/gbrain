/**
 * The inline-citation source reader the hidden-citation read filter uses.
 *
 * It must answer with the SAME grammar `parseInlineCitationTimelineEntries`
 * reads (#6226 multi-source, #8893 code masking, #6184 comments), except it
 * also reports citation-only paragraphs, whose source a reader without access
 * must never see even though no summary row is stored for them.
 */
import { expect, test } from 'bun:test';
import { inlineCitationSourceEntries, parseInlineCitationTimelineEntries } from '../src/core/timeline-citations.ts';

test('reads each dated source of a multi-source citation', () => {
  expect(inlineCitationSourceEntries('Met the team. [Source: notes/a, 2026-10-06; notes/b, 2026-09-28]')).toEqual([
    { date: '2026-10-06', source: 'notes/a' },
    { date: '2026-09-28', source: 'notes/b' },
  ]);
});

test('reads a citation-only paragraph that stores no summary row', () => {
  expect(inlineCitationSourceEntries('[Source: notes/a, 2026-10-06]')).toEqual([{ date: '2026-10-06', source: 'notes/a' }]);
});

test('reads a citation that continues over one line of its paragraph', () => {
  expect(inlineCitationSourceEntries('The call happened\nover two lines [Source: notes/a, 2026-10-06]'))
    .toEqual([{ date: '2026-10-06', source: 'notes/a' }]);
});

test('keeps a `;` inside one source name together (#6226)', () => {
  expect(inlineCitationSourceEntries('[Source: call; follow-up email, 2026-05-10]'))
    .toEqual([{ date: '2026-05-10', source: 'call; follow-up email' }]);
});

test('ignores a citation quoted inside inline code', () => {
  expect(inlineCitationSourceEntries('Write `[Source: notes/a, 2026-10-06]` like this.')).toEqual([]);
});

test('ignores a citation inside a fenced code block', () => {
  expect(inlineCitationSourceEntries('```\n[Source: notes/a, 2026-10-06]\n```')).toEqual([]);
});

test('ignores a citation inside an HTML comment', () => {
  expect(inlineCitationSourceEntries('<!-- [Source: notes/a, 2026-10-06] -->')).toEqual([]);
});

test('ignores an invalid date', () => {
  expect(inlineCitationSourceEntries('Note. [Source: notes/a, 2026-13-45]')).toEqual([]);
});

test('reads paragraphs on both sides of a blank line', () => {
  expect(inlineCitationSourceEntries('[Source: notes/a, 2026-10-06]\n\n[Source: notes/b, 2026-10-07]')).toEqual([
    { date: '2026-10-06', source: 'notes/a' },
    { date: '2026-10-07', source: 'notes/b' },
  ]);
});

test('does not read a citation that spans a blank line', () => {
  expect(inlineCitationSourceEntries('[Source: notes/a,\n\n2026-10-06]')).toEqual([]);
});

test('deduplicates one source named twice', () => {
  expect(inlineCitationSourceEntries('Twice. [Source: notes/a, 2026-10-06] Again. [Source: notes/a, 2026-10-06]'))
    .toEqual([{ date: '2026-10-06', source: 'notes/a' }]);
});

test('reads nothing when no citation is present', () => {
  expect(inlineCitationSourceEntries('Plain prose with a pipe | and no citation.')).toEqual([]);
  expect(inlineCitationSourceEntries('')).toEqual([]);
});

test('reads a citation wrapped inside a blockquote, like the timeline parser does', () => {
  const wrapped = '> Quoted note [Source: notes/a,\n> 2026-10-06] and more.';
  expect(parseInlineCitationTimelineEntries(wrapped).map(e => e.source)).toEqual(['notes/a']);
  expect(inlineCitationSourceEntries(wrapped)).toEqual([{ date: '2026-10-06', source: 'notes/a' }]);
  const nested = '> > Deep note [Source: notes/b,\n> > 2026-10-07]';
  expect(inlineCitationSourceEntries(nested)).toEqual(parseInlineCitationTimelineEntries(nested).map(e => ({ date: e.date, source: e.source })));
  expect(inlineCitationSourceEntries(nested)).toEqual([{ date: '2026-10-07', source: 'notes/b' }]);
});

test('reads a citation wrapped inside a callout', () => {
  const callout = '> [!note] Heads up\n> Detail [Source: notes/a,\n> 2026-10-06]';
  expect(inlineCitationSourceEntries(callout).map(e => e.source))
    .toEqual(parseInlineCitationTimelineEntries(callout).map(e => e.source));
  expect(inlineCitationSourceEntries(callout)).toEqual([{ date: '2026-10-06', source: 'notes/a' }]);
});
