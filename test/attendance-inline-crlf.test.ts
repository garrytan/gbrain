import { describe, expect, test } from 'bun:test';
import {
  attendanceEvidenceRanges,
  extractPlainTextBodyAttendees,
} from '../src/core/attendance-extraction.ts';
import { extractPageLinks, hasAttendanceEvidence } from '../src/core/link-extraction.ts';
import { extractLinksFromFile } from '../src/commands/extract.ts';

const alice = 'people/alice-example';
const bob = 'people/bob-example';
const carol = 'people/carol-example';
const dana = 'people/dana-example';
const hidden = 'people/hidden-example';
const meeting = 'meetings/2026-12-21-roadmap-sync';

const pageTypes = new Map<string, string>([
  [alice, 'person'],
  [bob, 'person'],
  [carol, 'person'],
  [dana, 'person'],
  [hidden, 'person'],
  [meeting, 'meeting'],
]);

const resolver = {
  async resolve(value: string) {
    return pageTypes.has(value) ? value : null;
  },
};

const INLINE_LABELS = [
  'Attendees:',
  'Participants:',
  'Present:',
  'Speakers:',
  '**Attendees:**',
  '**Participants**:',
  '**Present:**',
  '**Speakers:**',
  '**Speakers**:',
] as const;

describe('inline attendee headers across LF, CRLF, and mixed line endings (#12977)', () => {
  for (const [mode, eol] of [['LF', '\n'], ['CRLF', '\r\n']] as const) {
    for (const label of INLINE_LABELS) {
      test(`${mode} linked header ${label} yields exact attendance ranges and canonical links`, async () => {
        const body = [
          '---',
          'type: meeting',
          'title: Roadmap Sync',
          '---',
          `${label} [[${alice}]], [Bob Example](../${bob}.md)`,
          'Notes: reviewed milestones.',
          '',
        ].join(eol);

        const ranges = attendanceEvidenceRanges(body);
        expect(ranges).toHaveLength(1);
        expect(hasAttendanceEvidence(ranges, body.indexOf(`[[${alice}]]`))).toBe(true);
        expect(hasAttendanceEvidence(ranges, body.indexOf(`[Bob Example](../${bob}.md)`))).toBe(true);
        expect(hasAttendanceEvidence(ranges, body.indexOf('Notes:'))).toBe(false);

        const db = await extractPageLinks(meeting, body, {}, 'meeting', resolver, {
          targetType: slug => pageTypes.get(slug),
        });
        expect(db.attendanceComplete).toBe(true);
        expect(
          db.candidates
            .filter(row => row.canonicalAttendance && row.linkType === 'attended')
            .map(row => row.targetSlug)
            .sort(),
        ).toEqual([alice, bob]);

        const fsLinks = await extractLinksFromFile(
          body,
          `${meeting}.md`,
          new Set(pageTypes.keys()),
          { pageTypes },
        );
        expect(
          fsLinks
            .filter(row => row.link_type === 'attended')
            .map(row => row.from_slug)
            .sort(),
        ).toEqual([alice, bob]);
      });

      test(`${mode} plain header ${label} extracts exact attendee values without trailing CR`, () => {
        const body = [
          '---',
          'type: meeting',
          '---',
          `${label} Alice Example, Bob Example (Acme)`,
          'Summary: discussed Q1 plan.',
          '',
        ].join(eol);

        const extracted = extractPlainTextBodyAttendees(body);
        expect(extracted.map(item => ({ raw: item.raw, source: item.source }))).toEqual([
          { raw: 'Alice Example', source: 'header' },
          { raw: 'Bob Example (Acme)', source: 'header' },
        ]);
        for (const item of extracted) {
          expect(item.raw.includes('\r')).toBe(false);
          expect(item.context.includes('\r')).toBe(false);
        }
      });
    }
  }

  test('mixed LF and CRLF meeting note extracts exact linked and plain attendees across inline labels and sections', async () => {
    const body =
      '---\r\n' +
      'type: meeting\r\n' +
      '---\n' +
      `**Attendees:** [[${alice}]]\r\n` +
      `**Participants**: [Bob Example](../${bob}.md)\n` +
      'Present: Carol Example\r\n' +
      '**Speakers:** Dana Example (Acme)\n' +
      '## Notes\r\n' +
      'Discussed launch timeline.\r\n';

    const ranges = attendanceEvidenceRanges(body);
    expect(ranges).toHaveLength(2);
    expect(hasAttendanceEvidence(ranges, body.indexOf(`[[${alice}]]`))).toBe(true);
    expect(hasAttendanceEvidence(ranges, body.indexOf(`[Bob Example](../${bob}.md)`))).toBe(true);

    const plain = extractPlainTextBodyAttendees(body);
    expect(plain.map(item => ({ raw: item.raw, source: item.source }))).toEqual([
      { raw: 'Carol Example', source: 'header' },
      { raw: 'Dana Example (Acme)', source: 'header' },
    ]);

    const db = await extractPageLinks(meeting, body, {}, 'meeting', resolver, {
      targetType: slug => pageTypes.get(slug),
    });
    expect(db.attendanceComplete).toBe(true);
    expect(
      db.candidates
        .filter(row => row.canonicalAttendance && row.linkType === 'attended')
        .map(row => row.targetSlug)
        .sort(),
    ).toEqual([alice, bob]);
  });

  test('CRLF preserves negative qualifiers, non-attendee labels, and HTML comment exclusions', async () => {
    const nonHeader = `Agenda: [[${alice}]]\r\nSummary: Bob Example\r\n`;
    expect(attendanceEvidenceRanges(nonHeader)).toEqual([]);
    expect(extractPlainTextBodyAttendees(nonHeader)).toEqual([]);

    const absentHeader = `**Attendees:** [[${alice}]] (absent)\r\nPresent: Bob Example (declined)\r\n`;
    expect(attendanceEvidenceRanges(absentHeader)).toEqual([]);
    expect(extractPlainTextBodyAttendees(absentHeader)).toEqual([]);

    const commented = `Attendees: [[${alice}]] <!-- [[${hidden}]] -->\r\n## Notes\r\n`;
    const ranges = attendanceEvidenceRanges(commented);
    expect(hasAttendanceEvidence(ranges, commented.indexOf(`[[${alice}]]`))).toBe(true);
    expect(hasAttendanceEvidence(ranges, commented.indexOf(`[[${hidden}]]`))).toBe(false);

    const db = await extractPageLinks(meeting, commented, {}, 'meeting', resolver, {
      targetType: slug => pageTypes.get(slug),
    });
    expect(
      db.candidates
        .filter(row => row.canonicalAttendance && row.linkType === 'attended')
        .map(row => row.targetSlug),
    ).toEqual([alice]);
  });
});
