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
 * there are none. Two IDs can round to the same number, and a save can change the list they are in, so a number keeps its place only among items that
 * are alike and as many as the file has. Anywhere else it gets digits only when one number of the file fits: a wrong ID looks right, a rounded one doesn't.
 */
export const withDigitsOf = <T>(file: unknown, value: T): T => digitsFrom([file], value) as T;

/** `value` with the digits that all of `places`, where the file may have it, agree on. */
function digitsFrom(places: readonly unknown[], value: unknown): unknown {
  if (!holdsLong(value)) return value;
  if (Array.isArray(value)) {
    const lists = places.filter(Array.isArray), own = lists.flat(), alike = Map.groupBy(own, item => textOf(item, true)), next = [...value];
    for (const [text, at] of Map.groupBy(value.keys(), i => textOf(value[i], true))) {
      const same = alike.get(text) ?? [], kept = lists.length === 1 && same.length === at.length ? same.map((item, n) => digitsFrom([item], value[at[n]!])) : [];
      const inOrder = kept.length > 0 && kept.every((item, n) => textOf(item) === textOf(same[n]));
      at.forEach((i, n) => { next[i] = inOrder ? kept[n] : digitsFrom(same.length ? same : own, value[i]); });
    }
    return next.some((item, i) => item !== value[i]) ? next : value;
  }
  if (isFields(value)) {
    const own = places.filter(isFields), next = Object.entries(value).map(([key, item]) => [key, holdsLong(item) ? digitsFrom(own.flatMap(fields => Object.hasOwn(fields, key) ? [fields[key]] : []), item) : item] as const);
    return next.some(([key, item]) => item !== value[key]) ? Object.fromEntries(next) : value;
  }
  const fit = new Set(places.filter(own => isRounded(value, own) || String(own) === String(value)).map(String));
  const [digits] = fit;
  return fit.size === 1 && isRounded(value, digits) ? digits : value;
}

const isFields = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/** Whether a number of at least 16 digits is anywhere in `value`. */
const holdsLong = (value: unknown): boolean => typeof value === 'number' ? Math.abs(value) >= 1e15 : typeof value === 'string' ? LONG.test(value)
  : Array.isArray(value) ? value.some(holdsLong) : isFields(value) && Object.values(value).some(holdsLong);

/** `value` as text, in one order of its fields and with every long number as its digits, or `rounded`. */
const textOf = (value: unknown, rounded = false): string => JSON.stringify(value, (_key, item: unknown) => typeof item === 'number' ? String(item)
  : typeof item === 'string' && LONG.test(item) ? rounded ? String(Number(item)) : item
  : isFields(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item) ?? '';

const LONG = /^-?\d{16,}$/;

/** Whether `value` is what JavaScript makes of the long number `exact`, or that number itself read from an older row. */
const isRounded = (value: unknown, exact: unknown): boolean => typeof exact === 'string' && LONG.test(exact)
  && (typeof value === 'number' ? value === Number(exact) : value !== exact && value === String(Number(exact)));
