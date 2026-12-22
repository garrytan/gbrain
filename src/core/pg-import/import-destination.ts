/**
 * Where the Postgres source reader (pg17-source-reader.ts) puts what it reads. The on-disk bundle (import-bundle.ts)
 * implements it; an engine that can store the rows itself implements the same interface.
 *
 * Every value is the text PostgreSQL prints for it under the digest session settings (graduation-digest.ts), so a value
 * means the same in the base copy, in the change stream and in a later comparison.
 */
import { createHash } from 'node:crypto';

/**
 * A column of a copied table. `typeOid` and `typmod` pin the exact type, a vector's dimensions included. `version` changes
 * when the source alters the column or creates it again, which can rewrite its values without a word in the change stream.
 */
export interface ImportColumn { name: string; type: string; typeOid: number; typmod: number; version: string; /** Computed by the source; present only as part of a key. */ generated?: true }
export interface ImportRelation {
  relation: string;
  /** Columns sorted by name. Generated columns outside the key are left out, the target computes them. */
  columns: readonly ImportColumn[];
  /** Primary-key columns, in key order. The change stream never carries a generated one, which can only be the last. */
  key: readonly string[];
}
export interface ImportPlan {
  source: { systemIdentifier: string; database: string; brainId: string; schemaVersion: number; serverVersion: number };
  slot: string;
  publication: string;
  relations: readonly ImportRelation[];
}

/** One value per column of the relation, in its column order. */
export type RowValues = readonly (string | null)[];
export type ImportOp =
  | { kind: 'insert'; relation: string; key: readonly string[]; values: RowValues }
  /** `unchanged` names the columns whose stored value stays as it is: the source does not repeat large unchanged values. */
  | { kind: 'update'; relation: string; oldKey: readonly string[]; key: readonly string[]; values: RowValues; unchanged: readonly string[] }
  | { kind: 'delete'; relation: string; key: readonly string[] }
  /** Removes every stored row whose key `affects` accepts. */
  | { kind: 'truncate'; relation: string; affects: (key: readonly string[]) => boolean }
  /**
   * The rows under `key` as `snapshot` sees them, read again on their own. They replace every stored row whose key starts
   * with `key`, which is the whole key unless the last key column is generated.
   */
  | { kind: 'reread'; relation: string; key: readonly string[]; rows: readonly { key: readonly string[]; values: RowValues }[]; snapshot: string };

/** Rows read under `snapshot`: those after the previous range, up to and including `through`, or to the end when null. */
export interface CopiedRange { through: readonly string[] | null; snapshot: string }
export interface CopyProgress {
  /** In key order (copied-rows.ts). The relation is copied once the last range has no end. */
  ranges: readonly CopiedRange[];
  /** Keys, as in a `reread`, whose rows were read again later, each under its own snapshot. */
  rereads: readonly { key: readonly string[]; snapshot: string }[];
}

export interface ImportSequence { name: string; lastValue: string; isCalled: boolean }
export interface ImportEnd {
  sequences: readonly ImportSequence[];
  /** Rows of the FLOOR_TABLES, as JSON objects. */
  floors: Readonly<Record<string, readonly Record<string, string | null>[]>>;
  leftOut: readonly LeftOut[];
}

/**
 * Data in the database that the import does not copy. `excluded`: a table of a brain, or some of its rows, left out on purpose.
 * `unsupported`: data no import can copy, such as another schema's table, a materialized view or a large object.
 */
export interface LeftOut {
  name: string;
  state: 'excluded' | 'unsupported';
  reason: string;
  /** Null when nobody counted them. */
  rows: number | null;
}

export interface ImportState {
  /** `starting`: the slot may or may not exist and nothing was read. `open`: resumable. `complete`: nothing left to read. */
  phase: 'starting' | 'open' | 'complete';
  /** Complete, and nothing of the import is left on the source. */
  sealed: boolean;
  plan: ImportPlan;
  /** Every source transaction that ended at or before this position is stored. */
  cursor: string;
  /** How far each relation is copied; a relation nothing was read from has no entry. */
  progress: ReadonlyMap<string, CopyProgress>;
}

/** Each call is atomic and durable when it returns. */
export interface ImportDestination {
  state(): Promise<ImportState | null>;
  begin(plan: ImportPlan): Promise<void>;
  /** The slot exists and holds every change after `cursor`. */
  opened(cursor: string): Promise<void>;
  /** Stores the next rows of the base copy and how far they reach, both or neither. */
  writeBase(relation: string, rows: readonly { key: readonly string[]; values: RowValues }[], range: CopiedRange): Promise<void>;
  /**
   * Applies the ops in order and moves the cursor, both or neither. An insert of a key that is stored, or an update or
   * delete of one that is not, means a change was lost or applied twice: the call must fail and store nothing.
   */
  apply(ops: readonly ImportOp[], cursor: string): Promise<void>;
  complete(end: ImportEnd): Promise<void>;
  /** After `complete`, once nothing is left on the source: erases what deleted rows left behind. Only repeats work that did not finish. */
  seal(): Promise<void>;
}

export type ImportErrorCode =
  | 'invalid_url' | 'server_too_old' | 'logical_decoding_off' | 'schema_version_mismatch' | 'tables_missing' | 'tables_unknown' | 'table_not_replicable'
  | 'missing_rights' | 'interrupted' | 'different_source' | 'slot_lost' | 'slot_ahead_of_destination' | 'slot_busy' | 'transactions_still_open'
  | 'schema_changed' | 'source_not_quiet' | 'already_complete' | 'base_not_complete' | 'unsupported_message'
  | 'change_out_of_sequence' | 'bundle_in_use' | 'bundle_invalid' | 'disk_full';

/**
 * What an import left on the source, and the statements that remove it. The slot keeps WAL there until it is dropped.
 * `verified` is false when the source could not be asked, so either may be gone already.
 */
export interface SourceLeftovers { slot: string | null; publication: string | null; verified: boolean; remove: readonly string[] }

export class ImportError extends Error {
  readonly remains?: SourceLeftovers;
  constructor(readonly code: ImportErrorCode, message: string, options: { remains?: SourceLeftovers; cause?: unknown } = {}) {
    super(`${code}: ${message}`, 'cause' in options ? { cause: options.cause } : undefined);
    this.name = 'ImportError';
    if (options.remains) this.remains = options.remains;
  }
}

/** `X/Y` as one number, so positions compare. */
export function parseLsn(lsn: string): bigint {
  const m = /^([0-9A-F]{1,8})\/([0-9A-F]{1,8})$/i.exec(lsn);
  if (!m) throw new Error(`Not a WAL position: ${JSON.stringify(lsn)}`);
  return (BigInt(`0x${m[1]}`) << 32n) | BigInt(`0x${m[2]}`);
}
export const formatLsn = (n: bigint): string => `${(n >> 32n).toString(16)}/${(n & 0xffffffffn).toString(16)}`.toUpperCase();

/** Key bytes whose byte order is the order of the key texts under COLLATE "C"; PostgreSQL text never holds a zero byte. */
export const encodeKey = (key: readonly string[]): Buffer => Buffer.from(key.join('\u0000'), 'utf8');
export const decodeKey = (key: Uint8Array): string[] => Buffer.from(key).toString('utf8').split('\u0000');

export const hashKey = (key: Uint8Array): Buffer => createHash('sha256').update(key).digest();
const INTEGERS = new Set(['smallint', 'integer', 'bigint']);
/** A key for a message or report: integers as they are, any other key as a hash, because it can be a name, an address or a token's hash. */
export const describeKey = (relation: ImportRelation, key: readonly string[]): string =>
  relation.key.every(name => INTEGERS.has(relation.columns.find(c => c.name === name)?.type ?? '')) ? key.join(', ') : `sha256:${hashKey(encodeKey(key)).toString('hex')}`;
