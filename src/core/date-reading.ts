/**
 * How this brain reads the dates people write: `brain.timezone` for a time without an offset and `brain.date_order` for
 * a date such as 05.06.2024 (written-date.ts). Every caller that turns page or facts-table text into a date loads both here.
 */
import type { BrainEngine } from './engine.ts';
import { isValidTimeZone } from './effective-date.ts';
import { DATE_ORDERS, isDateOrder, readWrittenDate, type DateOrder, type DateReading } from './written-date.ts';

type ConfigReader = Pick<BrainEngine, 'getConfig'>;

const warned = new Set<string>();
function warnOnce(message: string): void {
  if (!warned.has(message)) process.stderr.write(`[import] ${message}\n`);
  warned.add(message);
}

/** `brain.timezone` (IANA) for offset-less frontmatter datetimes; unset or invalid reads them as UTC. */
export async function loadBrainTimeZone(engine: ConfigReader): Promise<string | undefined> {
  const configured = (await engine.getConfig('brain.timezone').catch(() => null))?.trim();
  if (!configured || isValidTimeZone(configured)) return configured || undefined;
  warnOnce(`invalid brain.timezone "${configured}"; reading naive datetimes as UTC`);
  return undefined;
}

/** `brain.date_order`; unset or invalid leaves dots day first and slashes month first. */
async function loadDateOrder(engine: ConfigReader): Promise<DateOrder | undefined> {
  const configured = (await engine.getConfig('brain.date_order').catch(() => null))?.trim();
  if (!configured) return undefined;
  if (isDateOrder(configured)) return configured;
  warnOnce(`invalid brain.date_order "${configured}" (expected ${DATE_ORDERS.join(' or ')}); reading dots day first and slashes month first`);
  return undefined;
}

export async function loadDateReading(engine: ConfigReader): Promise<DateReading> {
  const [timeZone, dateOrder] = await Promise.all([loadBrainTimeZone(engine), loadDateOrder(engine)]);
  return { timeZone, dateOrder };
}

/** One date a caller gave as text, read as this brain reads a page's; undefined when it names none. */
export async function readDateInput(engine: ConfigReader, text: string): Promise<Date | undefined> {
  return readWrittenDate(text, await loadDateReading(engine))?.date;
}
