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
 * there are none. Two IDs can round to the same number, and a wrong ID looks right while a rounded one doesn't. So a number that fits two in the file
 * gets its digits only where it is certain that nothing else took its place. Anywhere else it becomes what `unclear` makes of it.
 */
export function withDigitsOf<T>(file: unknown, value: T, unclear: (item: unknown) => unknown = item => item): T {
  const asText = Map.groupBy([...leaves(file)].filter(item => typeof item === 'string' && LONG.test(item)), Number);
  if (![...leaves(value)].some(item => String(Number(item)) === String(item) && asText.get(Number(item))?.some(digits => isRounded(item, digits)))) return value;
  // What the file has as a number JavaScript keeps whole, so it stays a number.
  const kept = new Set<unknown>([...leaves(file)].filter(item => typeof item === 'number'));
  const texts = new WeakMap<object, string | undefined>();
  const looks = (one: unknown): string | undefined => {
    if (typeof one !== 'object' || one === null) return looksOf(one);
    if (!texts.has(one)) texts.set(one, looksOf(one));
    return texts.get(one);
  };
  const fieldTexts = new WeakMap<object, Map<string, string | undefined>>();
  const fieldLooks = (one: Record<string, unknown>): Map<string, string | undefined> => {
    if (!fieldTexts.has(one)) fieldTexts.set(one, new Map(Object.entries(one).map(([key, item]) => [key, looks(item)])));
    return fieldTexts.get(one)!;
  };
  // A code padded with zeros is no number that was rounded: a 1 elsewhere on the page is a 1.
  const fits = Map.groupBy([...new Set(longNumbers(file))].filter(digits => !/^-?0/.test(digits)), Number);
  const only = (item: unknown): unknown => {
    if (typeof item === 'object' && item !== null) return mapped(item, only);
    const digits = fits.get(Number(item)) ?? [];
    if (digits.length > 1 && String(Number(item)) === String(item)) return unclear(item);
    return !kept.has(item) && isRounded(item, digits[0]) ? digits[0] : item;
  };
  /** The numbers in `held` that fit two in the file. */
  const unsure = (held: unknown): number[] => [...leaves(held)].map(Number).filter(number => (fits.get(number)?.length ?? 0) > 1).sort((a, b) => a - b);

  /** A number that fits two in the file, unless it has all its digits and is none of them: that one is new. */
  const mayBeAnOld = (number: unknown): boolean => unsure(number).length > 0 && (String(Number(number)) === String(number) || fits.get(Number(number))!.includes(String(number)));

  /** How many of each number that fits two in the file `item` has fewer than `old`. One with all its digits counts as often as `old` has it. */
  const missing = (old: unknown, item: unknown): Array<[number, number]> => {
    const count = (held: unknown) => Map.groupBy([...leaves(held)].map(String).filter(one => unsure(one).length), one => one), now = count(item), fewer = new Map<number, number>();
    for (const [digits, all] of count(old)) fewer.set(Number(digits), (fewer.get(Number(digits)) ?? 0) + all.length - (String(Number(digits)) === digits ? 0 : Math.min(all.length, now.get(digits)?.length ?? 0)));
    return [...fewer].map(([number, all]): [number, number] => [number, all - (now.get(String(number))?.length ?? 0)]).filter(([, all]) => all > 0);
  };
  /**
   * Numbers that left a place the page still has: each may have gone to any other place, as from `current` to `previous`, so none that is alike is followed anywhere.
   * Those that are `gone` went with an item of a list, or with fields that others replaced. Where the page has as many as before, an item of a list that looks like no
   * other is still itself.
   */
  const left = new Set<number>(), gone = new Set<number>();
  const leave = (old: unknown, item: unknown): void => {
    if (isFields(old) && isFields(item)) { for (const key of Object.keys(item)) if (Object.hasOwn(old, key)) leave(old[key], item[key]); return; }
    const items = Array.isArray(old) && Array.isArray(item) ? old.filter(isFields).length - item.filter(isFields).length : 0;
    for (const [number, fewer] of missing(old, item)) (fewer > items ? left : gone).add(number);
  };

  const follow = (old: unknown, item: unknown, moved: ReadonlySet<number>, itself = false): unknown => {
    if (isFields(old) && isFields(item)) {
      const both = Object.keys(item).filter(key => Object.hasOwn(old, key)), same = new Set(both.filter(key => sameButRounded(old[key], item[key])));
      const placed = new Set<unknown>([...same].map(key => old[key])), named = new Set<unknown>(both.map(key => old[key]));
      return mapped(item, (one, key) => {
        if (!Object.hasOwn(old, key)) return only(one);
        if (same.has(key) || !isFields(old[key]) || !isFields(one) || isNames(old[key]) && isNames(one) || stillThat(old[key], one, { placed, named })) return follow(old[key], one, moved, itself && typeof one !== 'object');
        for (const number of unsure(old[key])) gone.add(number);
        return only(one);
      });
    }
    if (Array.isArray(old) && Array.isArray(item)) return inList(old, item, moved);
    return sameButRounded(old, item) && !moved.has(Number(item)) && !left.has(Number(item)) && (itself || !gone.has(Number(item))) ? isRounded(item, old) ? old : item : only(item);
  };

  let held: Array<{ object: Record<string, unknown>; held: Set<number> }> | undefined;
  const holders = () => held ??= [...objects(file)].map(object => ({ object, held: new Set(unsure(object)) })).filter(one => one.held.size);
  let alike: Map<string | undefined, number> | undefined;
  /** Whether nothing else in the file looks like `one`. */
  const isAlone = (one: unknown): boolean => {
    alike ??= new Map([...Map.groupBy(holders(), ({ object }) => looks(object))].map(([look, all]) => [look, all.length]));
    return alike.get(looks(one)) === 1;
  };

  /** What changed in a list lies between the items that are the same at its start and at its end. Those keep their places, except for numbers that went, and for an item that came in alike. */
  const between = (old: unknown[], list: unknown[], outer: ReadonlySet<number>): unknown => {
    const short = Math.min(old.length, list.length), shift = old.length - list.length;
    let start = 0, end = 0;
    while (start < short && sameButRounded(old[start], list[start])) start++;
    while (end < short - start && sameButRounded(old.at(-1 - end), list.at(-1 - end))) end++;
    const stays = (at: number) => at < start || at >= list.length - end;
    const was = old.slice(start, old.length - end), is = list.slice(start, list.length - end);
    const placed = new Set(objects(old.filter((_, at) => at < start || at >= old.length - end)));
    const edited = was.length > 0 && was.length === is.length && was.every((one, at) => sameButRounded(one, is[at]) || stillThat(one, is[at], { placed, several: was.length > 1 }));
    if (edited) was.forEach((one, at) => leave(one, is[at]));
    const came = new Set(edited ? [] : is.filter(item => [...leaves(item)].some(mayBeAnOld)).map(looks));
    const moved = new Set([...outer, ...edited ? [] : unsure(was), ...came.size ? unsure(list.filter((item, at) => stays(at) && came.has(looks(item)))) : []]);
    return mapped(list, (item, key) => stays(+key) ? follow(old[+key < start ? +key : +key + shift], item, moved, isAlone(old[+key < start ? +key : +key + shift])) : edited ? follow(was[+key - start], item, outer) : only(item));
  };

  /** A change to another item says nothing about the items with alike numbers. When each of those looks different from the others, they are followed among themselves. */
  const inList = (old: unknown[], list: unknown[], outer: ReadonlySet<number>): unknown => {
    const whole = between(old, list, outer), [was, is] = [old, list].map(items => items.filter(item => [...leaves(item)].some(mayBeAnOld))) as [unknown[], unknown[]];
    if (is.length === list.length && was.length === old.length || [was, is].some(items => new Set(items.map(looks)).size < items.length)) return whole;
    const followed = between(was, is, outer) as unknown[], exact = new Map(is.map((item, at) => [item, followed[at]]));
    return mapped(list, (item, key) => exact.has(item) ? exact.get(item) : (whole as unknown[])[+key]);
  };

  /**
   * Whether `item` is `old` after an edit: nothing else in the file with an alike number looks as much like it. Among the `named` entries beside it, its name decides
   * between two that are as much like it. In a list its own number has to be the old one, and what is in `placed` has its place in the list still, so an `item` whose
   * long numbers are all the old ones is that only when it looks the same, or when the two differed in nothing but such numbers. Where `several` items changed, or a
   * number came or went inside this one, something that only `old` has must be left in `item`.
   */
  const stillThat = (old: unknown, item: unknown, { placed, named, several }: { placed: ReadonlySet<unknown>; named?: ReadonlySet<unknown>; several?: boolean }): boolean => {
    const numbers = unsure(old);
    if (!numbers.length && !unsure(item).length) return true;
    if (!isFields(old) || !isFields(item)) return false;
    const isLong = (one: unknown) => typeof one !== 'object' && unsure(one).length > 0;
    if (!named && Object.keys(old).some(key => Object.hasOwn(item, key) && (isLong(old[key]) || isLong(item[key])) && !sameButRounded(old[key], item[key]))) return false;
    const exact = new Set(longNumbers(old)), changed = Object.keys(old).filter(key => looks(old[key]) !== looks(item[key])).length;
    const sure = !named && (several || String(numbers) !== String(unsure(item)) || [...longNumbers(item)].some(digits => String(Number(digits)) !== digits && fits.has(Number(digits)) && !exact.has(digits)));
    const long = (one: unknown) => String([...longNumbers(one)].map(Number).sort((a, b) => a - b)), others = long(old) === long(item) ? placed : undefined;
    const [was, is] = [fieldLooks(old), fieldLooks(item)];
    return !holders().some(({ object, held }) => {
      if (object === old || !numbers.some(number => held.has(number))) return false;
      const other = fieldLooks(object);
      const apart: string[] = [];
      let its = 0, own = 0;
      for (const fields of [was, other]) for (const key of fields.keys()) {
        if (fields === other && was.has(key) || other.get(key) === was.get(key)) continue;
        apart.push(key);
        const look = is.get(key);
        if (look !== undefined && other.get(key) === look) its++;
        if (look !== undefined && was.get(key) === look) own++;
      }
      if (!apart.length) return !named;
      if (sure) return its >= own && ![...objects(object)].includes(old) && ![...objects(old)].includes(object);
      if (others?.has(object) && looks(object) !== looks(item) && !apart.some(key => unsure(object[key]).length)) return false;
      return its > own || its === own && (its > 0 ? !named?.has(object) : changed > 1);
    });
  };
  leave(file, value);
  const before = left.size + gone.size, followed = follow(file, value, new Set());
  for (const [number] of missing(file, value)) if (gone.has(number)) left.add(number);
  return (left.size + gone.size > before ? follow(file, value, new Set()) : followed) as T;
}

const isFields = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/** Whether these are entries by name, such as phones with their numbers, and not one item with fields of its own. */
const isNames = (fields: Record<string, unknown>): boolean => Object.values(fields).every(item => typeof item === 'object' && item !== null);

/** A list or the fields of an object with `change` made to each; the same object when none changed. */
function mapped(value: object, change: (item: unknown, key: string) => unknown): unknown {
  const before = Object.entries(value), after = before.map(([key, item]) => [key, change(item, key)] as const);
  if (after.every(([, item], i) => item === before[i]![1])) return value;
  return Array.isArray(value) ? after.map(([, item]) => item) : Object.fromEntries(after);
}

export function* leaves(value: unknown): Generator<unknown> {
  if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) yield* leaves(item);
  else yield value;
}

function* objects(value: unknown): Generator<Record<string, unknown>> {
  if (isFields(value)) yield value;
  if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) yield* objects(item);
}

/** The whole numbers of at least 16 digits in `value`, as text. */
export function* longNumbers(value: unknown): Generator<string> {
  for (const item of leaves(value)) if (isDigits(item)) yield String(item);
}

/** `value` as text that is the same for values that are the same but for rounding. */
const looksOf = (value: unknown): string | undefined => JSON.stringify(value, (_key, item: unknown) => isDigits(item) ? Number(item)
  : isFields(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);

/** Whether two values are the same but for long numbers that one of them has rounded, in any order of fields. */
export function sameButRounded(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameButRounded(item, b[i]));
  if (isFields(a)) return isFields(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.hasOwn(b, key) && sameButRounded(a[key], b[key]));
  const [one, other] = [a, b].map(item => item instanceof Date ? item.toJSON() : item);
  return one === other || isDigits(one) && isDigits(other) && String(one) === String(other) || isRounded(one, other) || isRounded(other, one);
}

const LONG = /^-?\d{16,}$/;

/** Whether this is a long number, as a number or as its text. An object may have a field named `toString`, so only these two are made text. */
const isDigits = (value: unknown): boolean => (typeof value === 'number' || typeof value === 'string') && LONG.test(String(value));

/** Whether `value` is what JavaScript makes of the long number `exact`, or that number itself read from an older row. */
const isRounded = (value: unknown, exact: unknown): boolean => typeof exact === 'string' && LONG.test(exact)
  && (typeof value === 'number' ? value === Number(exact) : value !== exact && value === String(Number(exact)));
