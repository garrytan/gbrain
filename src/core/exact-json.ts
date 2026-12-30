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

/** `value` with the digits that `file`, the same fields as the page's file has them, still holds where `value` has them rounded; the same object when there are none. */
export function withDigitsOf<T>(file: unknown, value: T): T {
  if (Array.isArray(value)) {
    const own = Array.isArray(file) ? file : [];
    const next = value.map((item, i) => {
      if (isRounded(item, own[i])) return own[i];
      const all = new Set(own.filter(other => isRounded(item, other)));
      return all.size === 1 ? [...all][0] : withDigitsOf(own[i], item);
    });
    return next.some((item, i) => item !== value[i]) ? next as T : value;
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const own = file !== null && typeof file === 'object' ? file as Record<string, unknown> : {};
    const next = Object.entries(value).map(([key, item]) => [key, withDigitsOf(Object.hasOwn(own, key) ? own[key] : undefined, item)] as const);
    return next.some(([key, item]) => item !== (value as Record<string, unknown>)[key]) ? Object.fromEntries(next) as T : value;
  }
  return isRounded(value, file) ? file as T : value;
}

/** Whether `value` is what JavaScript makes of the long number `exact`, or that number itself read from an older row. */
const isRounded = (value: unknown, exact: unknown): boolean => typeof exact === 'string' && /^-?\d{16,}$/.test(exact)
  && (typeof value === 'number' ? value === Number(exact) : value !== exact && value === String(Number(exact)));
