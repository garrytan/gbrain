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
 * there are none. Two IDs can round to the same number, and a wrong ID looks right while a rounded one doesn't. So in a list a number gets digits by its
 * place only when nothing at all in the list changed; otherwise only when the file's list has one number that fits.
 */
export const withDigitsOf = <T>(file: unknown, value: T): T => digitsFrom(file, value) as T;

function digitsFrom(file: unknown, value: unknown): unknown {
  if (isFields(file) && isFields(value)) return mapped(value, (item, key) => Object.hasOwn(file, key) ? digitsFrom(file[key], item) : item);
  if (Array.isArray(file) && Array.isArray(value) && sameButRounded(file, value)) return mapped(value, (item, at) => digitsFrom(file[Number(at)], item));
  const fit = Map.groupBy(new Set(longNumbers(file)), Number);
  const only = (item: unknown): unknown => {
    if (typeof item === 'object' && item !== null) return mapped(item, only);
    const [digits, another] = fit.get(Number(item)) ?? [];
    return another === undefined && isRounded(item, digits) ? digits : item;
  };
  return only(value);
}

const isFields = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/** A list or the fields of an object with `change` made to each; the same object when none changed. */
function mapped(value: object, change: (item: unknown, key: string) => unknown): unknown {
  const before = Object.entries(value), after = before.map(([key, item]) => [key, change(item, key)] as const);
  if (after.every(([, item], i) => item === before[i]![1])) return value;
  return Array.isArray(value) ? after.map(([, item]) => item) : Object.fromEntries(after);
}

/** The whole numbers of at least 16 digits in `value`, as text. */
export function* longNumbers(value: unknown): Generator<string> {
  if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) yield* longNumbers(item);
  else if ((typeof value === 'number' || typeof value === 'string') && LONG.test(String(value))) yield String(value);
}

/** Whether two values are the same but for long numbers that one of them has rounded, in any order of fields. */
export function sameButRounded(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameButRounded(item, b[i]));
  if (isFields(a)) return isFields(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.hasOwn(b, key) && sameButRounded(a[key], b[key]));
  const [one, other] = [a, b].map(item => item instanceof Date ? item.toJSON() : item);
  return one === other || LONG.test(String(one)) && String(one) === String(other) || isRounded(one, other) || isRounded(other, one);
}

const LONG = /^-?\d{16,}$/;

/** Whether `value` is what JavaScript makes of the long number `exact` and lost some of its digits. */
const isRounded = (value: unknown, exact: unknown): boolean => typeof exact === 'string' && LONG.test(exact)
  && (typeof value === 'number' || typeof value === 'string') && String(value) !== exact && String(value) === String(Number(exact));
