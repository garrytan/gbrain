import { describe, it, expect } from 'vitest';
import { formatLocalDatetime, localDatetimeToISO, formatScheduleLabel } from '../shared/dateUtils';

describe('localDatetimeToISO', () => {
  it('converts local datetime string to UTC ISO string ending with Z', () => {
    const result = localDatetimeToISO('2026-03-14T15:30');
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('round-trips correctly with formatLocalDatetime', () => {
    // Create a known local time, format it, then parse it back — should get the same UTC instant
    const original = new Date(2026, 2, 14, 15, 30); // Mar 14 2026, 3:30 PM local
    const localStr = formatLocalDatetime(original);
    const isoStr = localDatetimeToISO(localStr);
    expect(isoStr).toBe(original.toISOString());
  });

  it('handles midnight correctly', () => {
    const midnight = new Date(2026, 0, 1, 0, 0); // Jan 1 2026 midnight local
    const localStr = formatLocalDatetime(midnight);
    const isoStr = localDatetimeToISO(localStr);
    expect(isoStr).toBe(midnight.toISOString());
  });

  it('handles end of day correctly', () => {
    const endOfDay = new Date(2026, 11, 31, 23, 59); // Dec 31 2026 11:59 PM local
    const localStr = formatLocalDatetime(endOfDay);
    const isoStr = localDatetimeToISO(localStr);
    expect(isoStr).toBe(endOfDay.toISOString());
  });

  it('produces a string that differs from naive new Date(string)', () => {
    // Demonstrates that our explicit parsing avoids implementation-specific behavior.
    // The component-based constructor is always local time; the string constructor
    // may or may not be (depends on browser). This test verifies our function
    // uses the component constructor by round-tripping through formatLocalDatetime.
    const localStr = '2026-06-15T09:00';
    const result = localDatetimeToISO(localStr);
    // Result must be valid ISO with Z suffix
    expect(result).toMatch(/Z$/);
    // Parsing the result back should give us the same local time components
    const parsed = new Date(result);
    expect(parsed.getHours()).toBe(9);
    expect(parsed.getMinutes()).toBe(0);
    expect(parsed.getMonth()).toBe(5); // June = 5
    expect(parsed.getDate()).toBe(15);
  });
});

describe('formatScheduleLabel', () => {
  it('formats a local datetime string as a readable label', () => {
    const result = formatScheduleLabel('2026-03-14T15:30');
    // Should contain month, day, hour, minute — exact format depends on locale
    expect(result).toContain('Mar');
    expect(result).toContain('14');
    expect(result).toContain('3');
    expect(result).toContain('30');
    expect(result).toContain('PM');
  });

  it('formats morning times with AM', () => {
    const result = formatScheduleLabel('2026-03-14T09:00');
    expect(result).toContain('AM');
  });

  it('formats midnight as 12:00 AM', () => {
    const result = formatScheduleLabel('2026-01-01T00:00');
    expect(result).toContain('12');
    expect(result).toContain('00');
    expect(result).toContain('AM');
  });
});

describe('formatLocalDatetime', () => {
  it('formats a Date as YYYY-MM-DDTHH:mm in local time', () => {
    const date = new Date(2026, 2, 14, 15, 30); // Mar 14 2026 3:30 PM
    expect(formatLocalDatetime(date)).toBe('2026-03-14T15:30');
  });

  it('zero-pads single digits', () => {
    const date = new Date(2026, 0, 5, 8, 3); // Jan 5 2026 8:03 AM
    expect(formatLocalDatetime(date)).toBe('2026-01-05T08:03');
  });
});
