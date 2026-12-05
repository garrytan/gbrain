/**
 * #11081 item 1: `renderCalendarEventPage` must emit `event_date: YYYY-MM-DD`
 * from the calendar's local day prefix of `startIso`, so evening events in
 * negative-UTC timezones resolve effective_date to the local day instead of
 * the UTC filename day.
 */
import { describe, expect, test } from 'bun:test';
import { renderCalendarEventPage } from '../src/core/google/google-render.ts';
import { computeEffectiveDate } from '../src/core/effective-date.ts';
import type { CalendarEventData } from '../src/core/google/types.ts';

function makeEvent(over: Partial<CalendarEventData> = {}): CalendarEventData {
  return {
    id: 'evt0000000000002',
    summary: 'Evening sync',
    description: '',
    startIso: '2026-08-12T18:00:00-07:00',
    endIso: '2026-08-12T19:00:00-07:00',
    allDay: false,
    organizer: 'alice@example.com',
    attendees: [],
    location: null,
    hangoutLink: null,
    htmlLink: null,
    status: 'confirmed',
    account: 'alice@example.com',
    private: false,
    ...over,
  };
}

describe('calendar event_date frontmatter (#11081)', () => {
  test('evening event in UTC-7 emits local event_date and effective_date prefers it over UTC filename', () => {
    const page = renderCalendarEventPage(makeEvent());
    expect(page).not.toBeNull();
    expect(page!.markdown).toContain('\nevent_date: 2026-08-12\n');
    // Filename is still UTC day (2026-08-13), while event_date is local day (2026-08-12).
    const slug = page!.relPath.replace(/\.md$/, '');
    const eff = computeEffectiveDate({
      slug,
      frontmatter: { event_date: '2026-08-12' },
      filename: slug.split('/').pop()!,
      createdAt: new Date('2026-08-13T01:00:00Z'),
      updatedAt: new Date('2026-08-13T01:00:00Z'),
    });
    expect(eff.source).toBe('event_date');
    expect(eff.date?.toISOString().slice(0, 10)).toBe('2026-08-12');
  });

  test('all-day event emits its calendar date for both CalendarClient ISO and bare YYYY-MM-DD', () => {
    const fromClient = renderCalendarEventPage(makeEvent({ allDay: true, startIso: '2026-08-12T00:00:00Z', endIso: '2026-08-13T00:00:00Z' }));
    expect(fromClient!.markdown).toContain('\nevent_date: 2026-08-12\n');

    const bareDate = renderCalendarEventPage(makeEvent({ allDay: true, startIso: '2026-08-12', endIso: '2026-08-13' }));
    expect(bareDate!.markdown).toContain('\nevent_date: 2026-08-12\n');
  });

  test('missing or non-ISO startIso omits event_date', () => {
    const page = renderCalendarEventPage(makeEvent({ startIso: '', endIso: '' }));
    expect(page!.markdown).not.toContain('event_date:');
  });
});
