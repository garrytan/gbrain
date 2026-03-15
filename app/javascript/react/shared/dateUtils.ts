/** Format a Date as "YYYY-MM-DDTHH:mm" in local time (for datetime-local inputs) */
export function formatLocalDatetime(date: Date): string {
  const y = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${mo}-${d}T${h}:${mi}`;
}

/** Parse a "YYYY-MM-DDTHH:mm" local datetime string to UTC ISO string.
 *  Uses Date(y,m,d,h,min) constructor which is ALWAYS local time per spec,
 *  unlike new Date(string) which has implementation-specific behavior. */
export function localDatetimeToISO(localStr: string): string {
  const [datePart, timePart] = localStr.split('T');
  const [y, m, d] = datePart.split('-').map(Number);
  const [h, min] = timePart.split(':').map(Number);
  return new Date(y, m - 1, d, h, min).toISOString();
}

/** Format a scheduledAt value for display in a button label.
 *  Input: "YYYY-MM-DDTHH:mm" local datetime string.
 *  Output: e.g. "Mar 14, 3:30 PM" */
export function formatScheduleLabel(localStr: string): string {
  const [datePart, timePart] = localStr.split('T');
  const [y, m, d] = datePart.split('-').map(Number);
  const [h, min] = timePart.split(':').map(Number);
  const date = new Date(y, m - 1, d, h, min);
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}
