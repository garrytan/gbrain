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
 * there are none. Two IDs can round to the same number, and a wrong ID looks right while a rounded one doesn't. So in a list whose items went, came or
 * moved, a number gets digits only when one number of the file's list fits (`inList`).
 */
export const withDigitsOf = <T>(file: unknown, value: T): T => digitsFrom(file, value) as T;

function digitsFrom(file: unknown, value: unknown): unknown {
  if (isFields(file) && isFields(value)) return mapped(value, (item, key) => Object.hasOwn(file, key) ? digitsFrom(file[key], item) : item);
  if (Array.isArray(file) && Array.isArray(value)) return inList(file, value);
  return onlyFit(fitsIn(file))(value);
}

/**
 * What changed in a list lies between the items that are the same at its start and at its end. Those keep their places, except for numbers that what
 * changed has alike ones of: one of them may have gone, come or moved. A single item that changed but for its numbers is still that item, unless it was or is now like another.
 */
function inList(file: unknown[], value: unknown[]): unknown[] {
  const short = Math.min(file.length, value.length), gone = file.length - value.length;
  let start = 0, end = 0;
  while (start < short && sameButRounded(file[start], value[start])) start++;
  while (end < short - start && sameButRounded(file.at(-1 - end), value.at(-1 - end))) end++;
  const stays = (at: number) => at < start || at >= value.length - end;
  const was = file.slice(start, file.length - end), is = value.slice(start, value.length - end);
  const fits = fitsIn(file), only = onlyFit(fits);
  const unsure = [was, is].map(items => [...leaves(items)].map(Number).filter(number => (fits.get(number)?.length ?? 0) > 1).sort((a, b) => a - b));
  const edited = was.length === 1 && is.length === 1 && String(unsure[0]) === String(unsure[1]) && !value.some((item, at) => stays(at) && (sameButRounded(was[0], item) || sameButRounded(is[0], item)));
  const moved = new Set(edited ? [] : unsure.flat());
  const inPlace = (old: unknown, item: unknown): unknown => typeof item === 'object' && item !== null ? mapped(item, (one, key) => inPlace((old as Record<string, unknown>)[key], one))
    : moved.has(Number(item)) ? only(item) : isRounded(item, old) ? old : item;
  return mapped(value, (item, key) => {
    const at = Number(key);
    return stays(at) ? inPlace(file[at < start ? at : at + gone], item) : edited ? digitsFrom(was[0], item) : only(item);
  }) as unknown[];
}

/** The long numbers of `file` by what JavaScript makes of them. */
const fitsIn = (file: unknown): Map<number, string[]> => Map.groupBy(new Set(longNumbers(file)), Number);

/** Gives a rounded number its digits when one of `fit` fits. */
function onlyFit(fit: Map<number, string[]>): (item: unknown) => unknown {
  return function only(item) {
    if (typeof item === 'object' && item !== null) return mapped(item, only);
    const [digits, another] = fit.get(Number(item)) ?? [];
    return another === undefined && isRounded(item, digits) ? digits : item;
  };
}

const isFields = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/** A list or the fields of an object with `change` made to each; the same object when none changed. */
function mapped(value: object, change: (item: unknown, key: string) => unknown): unknown {
  const before = Object.entries(value), after = before.map(([key, item]) => [key, change(item, key)] as const);
  if (after.every(([, item], i) => item === before[i]![1])) return value;
  return Array.isArray(value) ? after.map(([, item]) => item) : Object.fromEntries(after);
}

function* leaves(value: unknown): Generator<unknown> {
  if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) yield* leaves(item);
  else yield value;
}

/** The whole numbers of at least 16 digits in `value`, as text. */
export function* longNumbers(value: unknown): Generator<string> {
  for (const item of leaves(value)) if ((typeof item === 'number' || typeof item === 'string') && LONG.test(String(item))) yield String(item);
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
