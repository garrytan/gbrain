import { describe, expect, test } from 'bun:test';
import { attendanceEvidenceRanges, extractPlainTextBodyAttendees } from '../src/core/attendance-extraction.ts';

describe('inline attendee header line endings', () => {
  for (const ending of ['\n', '\r\n']) {
    test(`roster header with ${JSON.stringify(ending)}`, () => {
      const linked = attendanceEvidenceRanges('Attendees: [[people/fern]]' + ending).length;
      const plain = extractPlainTextBodyAttendees('Present: Fern' + ending).length;
      const agenda = attendanceEvidenceRanges('Agenda: [[people/fern]]' + ending).length;
      expect([linked, plain, agenda]).toEqual([1, 1, 0]);
    });
  }
});
