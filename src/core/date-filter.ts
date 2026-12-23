/**
 * #13482: the date that limits a paid run. A date that can't be read, or a blank one (an unset shell variable), used to
 * count as no limit, so the run took everything. Every command that spends on a date range refuses it here instead.
 */
import { parseDateLoose } from './effective-date.ts';
import { opError, type OperationError } from './ops/contract.ts';
import { parseSince } from './since.ts';

const MONTH = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;

/** Whether `text` names its year. Date.parse fills a missing one in as 2001 or 2000, so `week 3` would reach back to March 2001. */
function namesYear(text: string): boolean {
  const numbers = text.match(/\d+/g) ?? [];
  return numbers.some(n => n.length === 4) || numbers.length + (MONTH.test(text) ? 1 : 0) >= 3;
}

export function dateRefusal(flag: string, value: unknown): OperationError {
  const blank = value == null || (typeof value === 'string' && !value.trim());
  return opError('invalid_params', `${flag} ${blank ? 'needs a date' : `${JSON.stringify(value)} is not a date gbrain can read`}. Nothing was started.`,
    `Pass a date like ${flag} 2026-03-01.`);
}

/** The instant `value` names, as `YYYY-MM-DD` when it is midnight UTC; null when no reader here knows it. */
export function readDateFilter(value: unknown, now = Date.now()): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  let at: string | undefined;
  try {
    at = parseSince(value, undefined, now);
  } catch {
    const loose = namesYear(value) ? parseDateLoose(value) : null;
    if (!loose || loose.getUTCFullYear() > 9999) return null;
    at = loose.toISOString();
  }
  return at?.replace('T00:00:00.000Z', '') ?? null;
}

export function dateFilter(flag: string, value: unknown, now = Date.now()): string {
  const at = readDateFilter(value, now);
  if (at === null) throw dateRefusal(flag, value);
  return at;
}
