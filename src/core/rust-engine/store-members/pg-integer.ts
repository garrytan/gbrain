import { refuseMember } from './common.ts';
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

/** Each value in order, as Postgres reads the bound parameters (the first failing one answers). */
export function checkPgIntegers(type: PgIntegerType, ...values: readonly number[]): void {
  for (const value of values) checkPgInteger(type, value);
}

/** A `LIMIT` operand: a `bigint` that must not be negative (22P02 / 22003 as above; a negative one is 2201W `LIMIT must not be negative`). */
export function checkPgLimit(value: number): void {
  checkPgInteger('int8', value);
  if (value < 0) throw Object.assign(new Error('LIMIT must not be negative'), { code: '2201W' });
}

/**
 * How far a whole number travels to the store. A number inside a request object reaches its serde field as an integer only from
 * -2^31 to 2^32 - 1 (`serde`), and one passed as a native number is exact to 2^53 - 1 (`safe`); a valid `bigint` spelling beyond
 * that arrives as a float, which an `i64` field refuses.
 */
export type StoreIntegerReach = 'safe' | 'serde';
const SERDE_REACH = [-(2 ** 31), 2 ** 32 - 1] as const;

/** `checkPgIntegers`, then a typed refusal of a whole number that cannot reach the store (a named limit: no id a caller holds is that large today). */
export function checkPgIntegersTheStoreTakes(member: string, type: PgIntegerType, reach: StoreIntegerReach, ...values: readonly number[]): void {
  checkPgIntegers(type, ...values);
  const reaches = (v: number) => (reach === 'safe' ? Number.isSafeInteger(v) : v >= SERDE_REACH[0] && v <= SERDE_REACH[1]);
  if (!values.every(reaches)) {
    refuseMember(member, reach === 'safe' ? 'a whole number of 2^53 or more, which the store cannot take as an integer'
      : 'a whole number below -2^31 or above 2^32 - 1, which the store cannot take as an integer');
  }
}

/** A `LIMIT` of 2^32 - 1 reads the same rows as any larger one (no table holds that many for one read), and is the most a request object carries as an integer. */
export const LARGEST_ROW_LIMIT = 2 ** 32 - 1;
