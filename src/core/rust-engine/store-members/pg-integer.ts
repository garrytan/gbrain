/**
 * The integer a SQL engine binds to a column, checked as the engine checks it. The SQL arms send a JavaScript number as
 * `String(n)` and Postgres reads that text with the column's own input function (`int4in` / `int8in`):
 *  - decimal digits within the column's range are the id, so a valid `bigint` past 2^53 passes;
 *  - digits beyond the range fail 22003 (`value "N" is out of range for type integer|bigint`);
 *  - anything else (a fraction, an exponent spelling such as `1e+21`, `NaN`, `Infinity`) fails 22P02
 *    (`invalid input syntax for type integer|bigint: "text"`).
 * The store takes the number as an `i64`, which would truncate a fraction, so each adapter checks it first, by column.
 */
export type PgIntegerType = 'int4' | 'int8';

const RANGE = { int4: [-(2n ** 31n), 2n ** 31n - 1n, 'integer'], int8: [-(2n ** 63n), 2n ** 63n - 1n, 'bigint'] } as const;
const DECIMAL = /^-?[0-9]+$/;

/** Fails as the column's cast fails for `value` as text; passes when it is a whole number of the column's range. */
export function checkPgInteger(type: PgIntegerType, value: number): void {
  const [min, max, name] = RANGE[type];
  const text = String(value);
  if (!DECIMAL.test(text)) throw Object.assign(new Error(`invalid input syntax for type ${name}: "${text}"`), { code: '22P02' });
  const n = BigInt(text);
  if (n < min || n > max) throw Object.assign(new Error(`value "${text}" is out of range for type ${name}`), { code: '22003' });
}

/**
 * An id the SQL binds as text (or a number sent as `String(n)`), read as the column's input function reads it: an
 * optional sign and decimal digits, blanks around them ignored. Other text fails 22P02 and digits beyond the column's
 * range fail 22003, each with the Postgres message. Returns the canonical decimal text the store takes. Underscore and
 * non-decimal spellings (`1_000`, `0x10`), which Postgres 16+ input functions accept, refuse here as malformed.
 */
export function pgIntegerText(type: PgIntegerType, id: string | number): string {
  const [min, max, name] = RANGE[type];
  const text = String(id);
  if (!/^\s*[+-]?\d+\s*$/.test(text)) throw Object.assign(new Error(`invalid input syntax for type ${name}: "${text}"`), { code: '22P02' });
  const value = BigInt(text.trim());
  if (value < min || value > max) throw Object.assign(new Error(`value "${text}" is out of range for type ${name}`), { code: '22003' });
  return value.toString();
}

/** Each value in order, as Postgres reads the bound parameters (the first failing one answers). */
export function checkPgIntegers(type: PgIntegerType, ...values: readonly number[]): void {
  checkPgIntegerList(type, values);
}

/**
 * Each element of one bound array in order. Takes the list itself: a spread of a list past about half a million
 * entries overflows the call stack before any element is checked.
 */
export function checkPgIntegerList(type: PgIntegerType, values: readonly number[]): void {
  for (const value of values) checkPgInteger(type, value);
}
