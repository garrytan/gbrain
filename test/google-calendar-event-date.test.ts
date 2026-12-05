import { describe, expect, test } from 'bun:test';
import { renderCalendarEventPage } from '../src/core/google/google-render.ts';
import type { CalendarEventData } from '../src/core/google/types.ts';

function ev(over: Partial<CalendarEventData>): CalendarEventData {
  return {
    id: 'evt0000000000002',
    summary: 'Evening sync',
    description: '',
    startIso: '2026-08-12T18:00:00-07:00',
    endIso: '2026-08-12T19:00:00-07:00',
    allDay: false,
    organizer: 'a@example.com',
    attendees: [],
    ...over,
  } as CalendarEventData;
}

describe('calendar event_date', () => {
  test('evening event in a UTC-7 calendar keeps its local day', () => {
    const page = renderCalendarEventPage(ev({}));
    expect(page).not.toBeNull();
    expect(page!.markdown).toContain('\nevent_date: 2026-08-12\n');
  });

  test('all-day event uses its own date', () => {
    const page = renderCalendarEventPage(ev({ allDay: true, startIso: '2026-08-12', endIso: '2026-08-13' }));
    expect(page!.markdown).toContain('\nevent_date: 2026-08-12\n');
  });
});
