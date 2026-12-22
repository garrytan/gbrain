/**
 * Which snapshot each row of a relation was read under. The base copy reads a relation in key order and stores each batch
 * with how far it reaches, so a killed copy goes on after its last batch, under a new snapshot. Every key therefore belongs
 * to exactly one snapshot, stored or not, and a change applies to a key exactly when that key's snapshot did not see it.
 */
import type { CopyProgress, ImportColumn, ImportRelation } from './import-destination.ts';
import { quoteIdent } from '../persistence/graduation-digest.ts';
import { visibleIn } from './pgoutput.ts';

/** smallint, integer and bigint compare as numbers. */
const NUMERIC = new Set([21, 23, 20]);
const UUID = 2950;

const keyColumns = (relation: ImportRelation): ImportColumn[] => relation.key.map(k => relation.columns.find(c => c.name === k)!);
/** Numbers and uuids sort by their own type, so the primary key's index gives the order; everything else by the bytes of its text. */
const native = (column: ImportColumn): boolean => NUMERIC.has(column.typeOid) || column.typeOid === UUID;
const literal = (text: string): string => `'${text.replace(/'/g, "''")}'`;
const orderOf = (column: ImportColumn): string => (native(column) ? quoteIdent(column.name) : `${quoteIdent(column.name)}::text COLLATE "C"`);
const valueOf = (column: ImportColumn, value: string): string => `${literal(value)}::${native(column) ? column.type : 'text'}`;

/** The SQL for the same order as `compareKeys`. */
export const keyOrder = (relation: ImportRelation): string => keyColumns(relation).map(orderOf).join(', ');
export const keyAfter = (relation: ImportRelation, key: readonly string[]): string => {
  const columns = keyColumns(relation);
  return `(${columns.map(orderOf).join(', ')}) > (${columns.map((c, i) => valueOf(c, key[i]!)).join(', ')})`;
};
export const keyEquals = (relation: ImportRelation, key: readonly string[]): string =>
  keyColumns(relation).slice(0, key.length).map((c, i) => `${quoteIdent(c.name)} = ${literal(key[i]!)}::${c.type}`).join(' AND ');

/** A key that is only the start of another sorts before it. */
export function compareKeys(relation: ImportRelation, a: readonly string[], b: readonly string[]): number {
  for (const [i, column] of keyColumns(relation).slice(0, Math.min(a.length, b.length)).entries()) {
    const order = NUMERIC.has(column.typeOid)
      ? (BigInt(a[i]!) < BigInt(b[i]!) ? -1 : BigInt(a[i]!) > BigInt(b[i]!) ? 1 : 0)
      : Buffer.compare(Buffer.from(a[i]!), Buffer.from(b[i]!));
    if (order) return order;
  }
  return a.length - b.length;
}

/** How many key columns the change stream carries. Rows that differ only in a generated key column cannot be told apart in it. */
export const streamedKeyLength = (relation: ImportRelation): number => keyColumns(relation).filter(c => !c.generated).length;

export const isCopied = (progress: CopyProgress | undefined): boolean => progress?.ranges.at(-1)?.through === null;

export class CopiedRows {
  private readonly rereads: Map<string, string>;
  private readonly keyLength: number;
  constructor(private readonly relation: ImportRelation, private readonly progress: CopyProgress) {
    this.keyLength = streamedKeyLength(relation);
    this.rereads = new Map(progress.rereads.map(r => [JSON.stringify(r.key), r.snapshot]));
  }

  /**
   * Whether the row stored under this key, or its absence, is older than transaction `xid`. When a batch ended between rows
   * that share a streamed key, the first of them decides: it has the oldest snapshot.
   */
  predates(key: readonly string[], xid: number): boolean { return !visibleIn(this.snapshotOf(key), xid); }

  /** `predates` as it is now, for a TRUNCATE that is applied after later rows were read again. */
  predatesNow(xid: number): (key: readonly string[]) => boolean {
    const now = new CopiedRows(this.relation, { ranges: this.progress.ranges, rereads: [] });
    for (const [key, snapshot] of this.rereads) now.rereads.set(key, snapshot);
    return key => now.predates(key, xid);
  }

  reread(key: readonly string[], snapshot: string): void { this.rereads.set(JSON.stringify(key), snapshot); }

  private snapshotOf(key: readonly string[]): string {
    const streamed = key.slice(0, this.keyLength);
    return this.rereads.get(JSON.stringify(streamed))
      ?? this.progress.ranges.find(r => r.through === null || compareKeys(this.relation, streamed, r.through) <= 0)!.snapshot;
  }
}
