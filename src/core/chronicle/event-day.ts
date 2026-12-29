/** Resolve a when value to a stable YYYY-MM-DD at the pinned timezone. */
export function isoDay(when: string, tz: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(when)) return when;
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) return when.slice(0, 10);
  if (tz === 'UTC') return d.toISOString().slice(0, 10);
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

/** The day an event page's stored `event.when` names, or null when it names none. A plain date the page's YAML parsed is stored as midnight UTC and stays that date in every timezone. */
export function storedEventDay(when: string, tz: string): string | null {
  const plain = /^(\d{4}-\d{2}-\d{2})(T00:00:00\.000Z)?$/.exec(when)?.[1];
  const instant = plain ? new Date(`${plain}T00:00:00Z`) : new Date(when);
  if (Number.isNaN(instant.getTime())) return null;
  const day = plain ?? isoDay(when, tz);
  // A day PostgreSQL has (no year 0) that the calendar has too: JavaScript rolls February 30 over into March.
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= '0001-01-01' && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day ? day : null;
}
