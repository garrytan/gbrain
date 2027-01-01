/**
 * JSON as the database has it, for JavaScript, whose numbers keep about 16 digits. The ID of a post has 19, and read as a number it comes back as
 * another post's. Such a whole number is read as the text of its digits, which is also what a page's file says of it (data-frontmatter.ts, #11920).
 * Every number that JavaScript writes again with the same value stays a number, and so does a fraction: SQL divides to 20 digits and nobody counts them.
 */
export function readJson(text: string): unknown {
  if (!/\d{16}/.test(text)) return JSON.parse(text);
  return JSON.parse(text, (_key, value: unknown, read?: { source?: string }) => {
    const digits = read?.source;
    return typeof value === 'number' && digits !== undefined && /^-?\d{16,}$/.test(digits) && !isKept(digits) ? digits : value;
  });
}

/** For PGLite, by type: json and jsonb. */
export const EXACT_JSON_PARSERS = { 114: readJson, 3802: readJson };

/** The type for postgres.js. */
export const EXACT_JSON = { to: 114, from: [114, 3802], serialize: (value: unknown) => JSON.stringify(value), parse: readJson };

/** Whether JavaScript writes this JSON number again with the same value. */
export const isKept = (number: string): boolean => valueOf(number) === valueOf(String(Number(number)));

/** The same for every way to write the same number. */
export function valueOf(number: string): string {
  const [, minus, whole = '', part = '', power = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(number) ?? [];
  const digits = `${whole}${part}`.replace(/^0+/, '');
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return end === 0 ? '0' : `${minus}${digits.slice(0, end)}e${Number(power) - part.length + digits.length - end}`;
}

/**
 * `value` with the digits that `file`, the same fields as the page's file has them, still holds where `value` has them rounded; the same object when
 * there are none. Two IDs can round to the same number, and a save can change the list they are in. They keep their places only when every item of the
 * list that holds one of them is still there and none came in. Otherwise a number gets digits only when one number of the file fits: a wrong ID looks
 * right, a rounded one doesn't.
 */
export const withDigitsOf = <T>(file: unknown, value: T): T => digitsFrom([file], value) as T;

/** `value` with the digits that all of `places`, where the file may have it, agree on; `only` for the numbers that round to this one. */
function digitsFrom(places: readonly unknown[], value: unknown, only?: string): unknown {
  const wanted = roundedIn(value);
  if (only === undefined ? !wanted.size : !wanted.has(only)) return value;
  if (Array.isArray(value)) {
    const lists = places.filter(Array.isArray), own = holders(lists.flat()), next = [...value];
    for (const [number, at] of holders(value)) {
      const from = only === undefined || only === number ? own.get(number) : undefined;
      if (!from) continue;
      const items = at.map(holder => next[holder.at]), kept = lists.length === 1 && unmoved(from.map(holder => holder.item), items, number);
      at.forEach((holder, n) => { next[holder.at] = kept ? kept[n] : digitsFrom(from.map(({ item }) => item), items[n], number); });
    }
    return next.some((item, i) => item !== value[i]) ? next : value;
  }
  if (isFields(value)) {
    const own = places.filter(isFields), next = Object.entries(value).map(([key, item]) => [key, digitsFrom(own.flatMap(fields => Object.hasOwn(fields, key) ? [fields[key]] : []), item, only)] as const);
    return next.some(([key, item]) => item !== value[key]) ? Object.fromEntries(next) : value;
  }
  const fit = new Set(places.filter(own => isRounded(value, own) || String(own) === String(value)).map(String));
  const [digits] = fit;
  return fit.size === 1 && isRounded(value, digits) ? digits : value;
}

/** `items` with the digits of `from` for `number`, when they are the same items but for rounding, in any order; else null. Alike ones pair in order, and only if that gives the digits of `from`. */
function unmoved(from: readonly unknown[], items: readonly unknown[], number: string): unknown[] | null {
  if (from.length !== items.length) return null;
  const left = Map.groupBy(from, item => alikeText(item)), out: unknown[] = [];
  for (const item of items) {
    const own = left.get(alikeText(item))?.shift();
    if (own === undefined) return null;
    const filled = digitsFrom([own], item, number);
    if (alikeText(filled, number) !== alikeText(own, number)) return null;
    out.push(filled);
  }
  return out;
}

const isFields = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/** What the numbers of at least 16 digits anywhere in `value` round to. */
function roundedIn(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'number' ? Math.abs(value) >= 1e15 : typeof value === 'string' && LONG.test(value)) found.add(String(Number(value)));
  else if (Array.isArray(value) || isFields(value)) for (const item of Object.values(value)) roundedIn(item, found);
  return found;
}

/** The items of a list for each rounded number they hold. */
function holders(list: readonly unknown[]): Map<string, Array<{ at: number; item: unknown }>> {
  const all = new Map<string, Array<{ at: number; item: unknown }>>();
  list.forEach((item, at) => { for (const number of roundedIn(item)) all.get(number)?.push({ at, item }) ?? all.set(number, [{ at, item }]); });
  return all;
}

/** `value` as text that two values share when they are the same but for rounding, whatever the order of their fields; the numbers that round to `exact` with every digit. */
export const alikeText = (value: unknown, exact?: string): string => JSON.stringify(value, (_key, item: unknown) => {
  if (typeof item === 'number' || typeof item === 'string' && LONG.test(item)) return String(Number(item)) === exact ? String(item) : String(Number(item));
  return isFields(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item;
}) ?? '';

const LONG = /^-?\d{16,}$/;

/** Whether `value` is what JavaScript makes of the long number `exact`, or that number itself read from an older row. */
const isRounded = (value: unknown, exact: unknown): boolean => typeof exact === 'string' && LONG.test(exact)
  && (typeof value === 'number' ? value === Number(exact) : value !== exact && value === String(Number(exact)));
