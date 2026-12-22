/**
 * Compares what two stores hold, row by row, and names the first difference. Each side gives its rows in key order with
 * every value as PostgreSQL text, so neither side needs the other's SQL. A difference carries hashes and lengths, never the
 * values, and a key only when it is made of integers: the report can leave the machine the brain is on.
 */
import { createHash } from 'node:crypto';
import { describeKey, encodeKey, type ImportRelation, type LeftOut, type RowValues } from './import-destination.ts';
import type { ImportBundle } from './import-bundle.ts';
import { IMPORT_MANIFEST } from './pg17-manifest.ts';

export interface DiffSide {
  /** The engine that produced the rows, as it reports itself. */
  engine: string;
  relations: readonly ImportRelation[];
  /** Rows ordered by the UTF-8 bytes of their key columns. */
  rows(relation: string): AsyncIterable<{ key: readonly string[]; values: RowValues }> | Iterable<{ key: readonly string[]; values: RowValues }>;
  /** Whether this side knows that the row was deleted. */
  wasDeleted?(relation: string, key: readonly string[]): boolean;
  /** Data next to these relations that an import does not copy. */
  leftOut?: readonly LeftOut[];
}

export type DifferenceKind =
  | 'missing_relation' | 'extra_relation' | 'column_mismatch' | 'dimension_mismatch'
  | 'missing_row' | 'extra_row' | 'resurrected_row' | 'changed_field';
export interface Difference {
  relation: string;
  kind: DifferenceKind;
  /** From `describeKey`: a hash unless the key is made of integers. */
  key?: string;
  column?: string;
  /** The difference changes who may read or write. */
  access: boolean;
  expected?: string;
  actual?: string;
}
export interface DiffReport {
  /**
   * `same`: every row matches and nothing was left out. `incomplete`: every compared row matches, but `leftOut` names data that
   * was not compared; an import of a brain always leaves tables out. `nothing_compared`: neither side had a row, which proves nothing.
   */
  verdict: 'same' | 'incomplete' | 'different' | 'nothing_compared';
  engines: { expected: string; actual: string };
  rows: number;
  /** Relations compared in full, with a digest over every key and value. `empty`: copied, and neither side has a row. */
  relations: { relation: string; state: 'copied' | 'empty'; rows: number; sha256: string }[];
  /** What either side names as left out. Rows are the expected side's count where both have one. */
  leftOut: LeftOut[];
  first?: Difference;
}

const SECURITY = new Set(IMPORT_MANIFEST.filter(e => e.security).map(e => e.table));
const ACCESS_COLUMNS = new Set(['page_readers', 'folder_rule_ids', 'visibility']);
/** A value here marks the row as gone; losing the value brings the row back. */
const TOMBSTONE_COLUMNS = new Set(['deleted_at', 'withdrawn_at', 'purged_at', 'revoked_at', 'tombstoned_at']);

const describeValue = (value: string | null): string =>
  value === null ? 'null' : `sha256:${createHash('sha256').update(value).digest('hex')} (${Buffer.byteLength(value)} bytes)`;
const declaredDimensions = (type: string): string | undefined => /^(?:vector|halfvec)\((\d+)\)$/.exec(type)?.[1];
const isVector = (type: string): boolean => /^(?:vector|halfvec)\b/.test(type);
const dimensions = (value: string): number => (value === '[]' ? 0 : value.split(',').length);

function readableBy(frontmatter: string | null): string {
  try { return JSON.stringify((JSON.parse(frontmatter ?? 'null') as { readable_by?: unknown } | null)?.readable_by ?? null); } catch { return 'unreadable'; }
}

function compareColumns(expected: ImportRelation, actual: ImportRelation): Omit<Difference, 'relation'> | null {
  const names = (r: ImportRelation) => r.columns.map(c => c.name).join(', ');
  if (names(expected) !== names(actual)) {
    const [have, want] = [new Set(actual.columns.map(c => c.name)), new Set(expected.columns.map(c => c.name))];
    const column = expected.columns.find(c => !have.has(c.name))?.name ?? actual.columns.find(c => !want.has(c.name))?.name;
    return { kind: 'column_mismatch', column, access: ACCESS_COLUMNS.has(column ?? ''), expected: names(expected), actual: names(actual) };
  }
  if (expected.key.join() !== actual.key.join()) return { kind: 'column_mismatch', access: false, expected: `key ${expected.key.join(', ')}`, actual: `key ${actual.key.join(', ')}` };
  for (const [i, column] of expected.columns.entries()) {
    const [want, have] = [column.type, actual.columns[i]!.type];
    if (declaredDimensions(want) !== declaredDimensions(have)) return { kind: 'dimension_mismatch', column: column.name, access: false, expected: want, actual: have };
  }
  return null;
}

function compareValues(relation: ImportRelation, expected: RowValues, actual: RowValues): Omit<Difference, 'relation' | 'key'> | null {
  for (const [i, column] of relation.columns.entries()) {
    const [want, have] = [expected[i]!, actual[i]!];
    if (want === have) continue;
    if (isVector(column.type) && want !== null && have !== null && dimensions(want) !== dimensions(have)) {
      return { kind: 'dimension_mismatch', column: column.name, access: false, expected: `${dimensions(want)} dimensions`, actual: `${dimensions(have)} dimensions` };
    }
    const access = SECURITY.has(relation.relation) || ACCESS_COLUMNS.has(column.name) || (column.name === 'frontmatter' && readableBy(want) !== readableBy(have));
    const kind = TOMBSTONE_COLUMNS.has(column.name) && want !== null && have === null ? 'resurrected_row' : 'changed_field';
    return { kind, column: column.name, access, expected: describeValue(want), actual: describeValue(have) };
  }
  return null;
}

/** Stops at the first difference, in relation, key and column order. */
export async function canonicalDiff(expected: DiffSide, actual: DiffSide): Promise<DiffReport> {
  const report: DiffReport = { verdict: 'different', engines: { expected: expected.engine, actual: actual.engine }, rows: 0, relations: [], leftOut: mergeLeftOut(expected.leftOut, actual.leftOut) };
  const [wanted, found] = [expected, actual].map(side => new Map(side.relations.map(r => [r.relation, r]))) as [Map<string, ImportRelation>, Map<string, ImportRelation>];
  for (const relation of [...new Set([...wanted.keys(), ...found.keys()])].sort()) {
    const [want, have] = [wanted.get(relation), found.get(relation)];
    const security = SECURITY.has(relation);
    if (!want || !have) return { ...report, first: { relation, kind: have ? 'extra_relation' : 'missing_relation', access: security } };
    const columns = compareColumns(want, have);
    if (columns) return { ...report, first: { relation, ...columns, access: security || columns.access } };

    const [left, right] = [cursor(expected.rows(relation), want), cursor(actual.rows(relation), have)];
    try {
      const hash = createHash('sha256');
      let rows = 0;
      let [a, b] = [await left.next(), await right.next()];
      while (a || b) {
        const order = !a ? 1 : !b ? -1 : Buffer.compare(a.bytes, b.bytes);
        if (order < 0) return { ...report, first: { relation, kind: 'missing_row', key: describeKey(want, a!.key), access: security } };
        if (order > 0) return { ...report, first: { relation, kind: expected.wasDeleted?.(relation, b!.key) ? 'resurrected_row' : 'extra_row', key: describeKey(want, b!.key), access: security } };
        const difference = compareValues(want, a!.values, b!.values);
        if (difference) return { ...report, first: { relation, key: describeKey(want, a!.key), ...difference } };
        hash.update(`${JSON.stringify([a!.key, a!.values])}\n`);
        rows++;
        report.rows++;
        [a, b] = [await left.next(), await right.next()];
      }
      report.relations.push({ relation, state: rows ? 'copied' : 'empty', rows, sha256: hash.digest('hex') });
    } finally {
      await left.close();
      await right.close();
    }
  }
  return { ...report, verdict: !report.rows ? 'nothing_compared' : report.leftOut.length ? 'incomplete' : 'same' };
}

function mergeLeftOut(expected: readonly LeftOut[] = [], actual: readonly LeftOut[] = []): LeftOut[] {
  const byName = new Map([...actual, ...expected].map(l => [l.name, l]));
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

type Rows = ReturnType<DiffSide['rows']>;
/** Reads a side one row at a time and refuses rows that are out of order, which a merge would report as missing. */
function cursor(rows: Rows, relation: ImportRelation) {
  const iterator = Symbol.asyncIterator in rows ? rows[Symbol.asyncIterator]() : rows[Symbol.iterator]();
  let last: Buffer | undefined;
  return {
    async next() {
      const step = await iterator.next();
      if (step.done) return null;
      const bytes = encodeKey(step.value.key);
      if (last && Buffer.compare(last, bytes) >= 0) throw new Error(`Rows of ${relation.relation} are not in key order at key ${describeKey(relation, step.value.key)}`);
      last = bytes;
      return { ...step.value, bytes };
    },
    async close() { await iterator.return?.(undefined); },
  };
}

export async function bundleSide(bundle: ImportBundle): Promise<DiffSide> {
  const state = await bundle.state();
  if (state?.phase !== 'complete' || !bundle.sealed) throw new Error('The import bundle is not complete');
  return {
    engine: 'import bundle', relations: state.plan.relations,
    rows: relation => bundle.rows(relation), wasDeleted: (relation, key) => bundle.wasDeleted(relation, key),
    leftOut: bundle.end()!.leftOut,
  };
}
