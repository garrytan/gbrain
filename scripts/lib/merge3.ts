/**
 * Three-way merges for files where Git's line merge stops although the two
 * sides changed different things (scripts/merge-master.ts). Every value in a
 * result comes unchanged from one of the two sides; when both changed the same
 * row or value differently, the merge throws MergeConflict and a person decides.
 */

export class MergeConflict extends Error {}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * Merge two ordered lists of keyed entries: keep `ours`' order, drop what
 * `theirs` removed, and put each entry `theirs` added after the entry it follows there.
 */
export function mergeKeyed<T>(base: ReadonlyMap<string, T>, ours: ReadonlyMap<string, T>, theirs: ReadonlyMap<string, T>, pick: (base: T | undefined, ours: T, theirs: T, key: string) => T, same: (a: T, b: T) => boolean): Map<string, T> {
  const keys: string[] = [];
  const values = new Map<string, T>();
  for (const [key, mine] of ours) {
    const theirValue = theirs.get(key);
    const baseValue = base.get(key);
    if (theirValue === undefined) {
      if (baseValue !== undefined) {
        if (same(mine, baseValue)) continue;
        throw new MergeConflict(`${key}: one side changed it, the other removed it`);
      }
      values.set(key, mine);
    } else values.set(key, pick(baseValue, mine, theirValue, key));
    keys.push(key);
  }
  let after = '';
  for (const [key, theirValue] of theirs) {
    if (values.has(key)) { after = key; continue; }
    const baseValue = base.get(key);
    if (baseValue !== undefined) {
      if (same(theirValue, baseValue)) continue;
      throw new MergeConflict(`${key}: one side changed it, the other removed it`);
    }
    keys.splice(after ? keys.indexOf(after) + 1 : 0, 0, key);
    values.set(key, theirValue);
    after = key;
  }
  return new Map(keys.map(key => [key, values.get(key)!]));
}

function pickText(base: string | undefined, ours: string, theirs: string, key: string): string {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  throw new MergeConflict(`${key.replaceAll('\t', ' ')}: both sides changed this row`);
}

/**
 * Merge a list file: a comment header, then one row per line. The first
 * `keyColumns` tab-separated columns name a row (0: the whole line does). A list
 * that every side keeps sorted stays sorted.
 */
export function mergeRows(base: string, ours: string, theirs: string, keyColumns: number): string {
  const parse = (text: string) => {
    if (!text.endsWith('\n') || text.includes('\r')) throw new MergeConflict('the file does not end with a plain newline');
    const lines = text.slice(0, -1).split('\n');
    const at = lines.findIndex(line => line !== '' && !line.startsWith('#'));
    const start = at === -1 ? lines.length : at;
    const rows = new Map<string, string>();
    for (const line of lines.slice(start)) {
      const key = keyColumns ? line.split('\t').slice(0, keyColumns).join('\t') : line;
      if (rows.has(key)) throw new MergeConflict(`${key.replaceAll('\t', ' ')}: two rows have this name`);
      rows.set(key, line);
    }
    return { header: lines.slice(0, start).join('\n'), rows };
  };
  const [b, o, t] = [parse(base), parse(ours), parse(theirs)];
  const header = pickText(b.header, o.header, t.header, 'the comment at the top');
  const rows = mergeKeyed(b.rows, o.rows, t.rows, pickText, (x, y) => x === y);
  const byKey = (x: [string, string], y: [string, string]) => x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0;
  const sorted = [b, o, t].every(side => [...side.rows].every((row, i, all) => i === 0 || byKey(all[i - 1]!, row) < 0));
  const merged = sorted ? [...rows].sort(byKey) : [...rows];
  return [...(header ? [header] : []), ...merged.map(([, line]) => line)].join('\n') + '\n';
}

const isObject = (value: Json | undefined): value is { [key: string]: Json } => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Array entries by name: strings by themselves, objects by `name`; null when they have none or it repeats. */
function named(list: Json[]): Map<string, Json> | null {
  const out = new Map<string, Json>();
  for (const entry of list) {
    const key = typeof entry === 'string' ? entry : isObject(entry) && typeof entry.name === 'string' ? entry.name : null;
    if (key === null || out.has(key)) return null;
    out.set(key, entry);
  }
  return out;
}

export function mergeJson(base: Json | undefined, ours: Json, theirs: Json, path = ''): Json {
  const text = (value: Json | undefined) => value === undefined ? undefined : JSON.stringify(value);
  const same = (a: Json, b: Json) => text(a) === text(b);
  if (same(ours, theirs) || text(theirs) === text(base)) return ours;
  if (text(ours) === text(base)) return theirs;
  const pick = (b: Json | undefined, o: Json, t: Json, key: string) => mergeJson(b, o, t, path ? `${path} > ${key}` : key);
  if (isObject(base) && isObject(ours) && isObject(theirs)) {
    const entries = (value: { [key: string]: Json }) => new Map(Object.entries(value));
    return Object.fromEntries(mergeKeyed(entries(base), entries(ours), entries(theirs), pick, same));
  }
  if (Array.isArray(base) && Array.isArray(ours) && Array.isArray(theirs)) {
    const [b, o, t] = [named(base), named(ours), named(theirs)];
    if (b && o && t) return [...mergeKeyed(b, o, t, pick, same).values()];
  }
  throw new MergeConflict(`${path || 'the whole file'}: both sides changed this value`);
}

/** Merge two-space JSON files whose lists are keyed by name; `settle` may first give both sides' derived fields one value. */
export function mergeJsonText(base: string, ours: string, theirs: string, settle: (value: Json) => Json = value => value): string {
  const parse = (text: string) => {
    const value = JSON.parse(text) as Json;
    if (`${JSON.stringify(value, null, 2)}\n` !== text) throw new MergeConflict('the file is not two-space JSON');
    return settle(value);
  };
  return `${JSON.stringify(mergeJson(parse(base), parse(ours), parse(theirs)), null, 2)}\n`;
}
