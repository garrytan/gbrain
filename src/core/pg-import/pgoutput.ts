/** Decoder for PostgreSQL's `pgoutput` logical replication messages, protocol version 1 (text values, whole transactions). */
import { formatLsn, ImportError } from './import-destination.ts';

export interface WireColumn { name: string; typeOid: number; typmod: number }
export interface WireRelation { schema: string; name: string; columns: readonly WireColumn[] }
/** A column's text, null, or undefined when the source says the stored value did not change. */
export type WireTuple = readonly (string | null | undefined)[];
export type WireChange =
  | { kind: 'insert'; relation: WireRelation; row: WireTuple }
  /** `old` holds the key columns of the row before the update, and is absent when the key did not change. */
  | { kind: 'update'; relation: WireRelation; old?: WireTuple; row: WireTuple }
  | { kind: 'delete'; relation: WireRelation; old: WireTuple }
  | { kind: 'truncate'; relation: WireRelation };
export interface WireTransaction { xid: number; endLsn: string; changes: WireChange[] }

class Reader {
  private at = 0;
  constructor(private readonly buf: Buffer) {}
  u8(): number { return this.buf.readUInt8(this.move(1)); }
  u16(): number { return this.buf.readUInt16BE(this.move(2)); }
  u32(): number { return this.buf.readUInt32BE(this.move(4)); }
  i32(): number { return this.buf.readInt32BE(this.move(4)); }
  u64(): bigint { return this.buf.readBigUInt64BE(this.move(8)); }
  char(): string { return String.fromCharCode(this.u8()); }
  text(length: number): string { const from = this.move(length); return this.buf.toString('utf8', from, from + length); }
  cstring(): string {
    const end = this.buf.indexOf(0, this.at);
    if (end < 0) throw new ImportError('unsupported_message', 'a name in the change stream has no end');
    const text = this.buf.toString('utf8', this.at, end);
    this.at = end + 1;
    return text;
  }
  private move(n: number): number {
    const from = this.at;
    if (from + n > this.buf.length) throw new ImportError('unsupported_message', 'a message in the change stream is cut short');
    this.at += n;
    return from;
  }
}

function tuple(r: Reader): WireTuple {
  return Array.from({ length: r.u16() }, () => {
    const kind = r.char();
    if (kind === 'n') return null;
    if (kind === 'u') return undefined;
    if (kind === 't') return r.text(r.u32());
    throw new ImportError('unsupported_message', `unknown value kind ${JSON.stringify(kind)} in the change stream`);
  });
}

/** Decodes the messages of one decoding call: complete transactions, in commit order. */
export async function* decodeTransactions(messages: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): AsyncGenerator<WireTransaction> {
  const relations = new Map<number, WireRelation>();
  let open: WireTransaction | null = null;
  const relation = (id: number): WireRelation => {
    const found = relations.get(id);
    if (!found) throw new ImportError('unsupported_message', `the change stream uses table ${id} before describing it`);
    return found;
  };
  for await (const message of messages) {
    const r = new Reader(Buffer.from(message.buffer, message.byteOffset, message.byteLength));
    const type = r.char();
    if (type === 'B') { r.u64(); r.u64(); open = { xid: r.u32(), endLsn: '', changes: [] }; continue; }
    if (type === 'O' || type === 'Y') continue;
    if (type === 'R') {
      const id = r.u32();
      const [schema, name] = [r.cstring(), r.cstring()];
      r.char();
      relations.set(id, { schema, name, columns: Array.from({ length: r.u16() }, () => { r.u8(); return { name: r.cstring(), typeOid: r.u32(), typmod: r.i32() }; }) });
      continue;
    }
    if (!open) throw new ImportError('unsupported_message', `message ${JSON.stringify(type)} outside a transaction`);
    if (type === 'C') {
      r.u8(); r.u64();
      open.endLsn = formatLsn(r.u64());
      yield open;
      open = null;
    } else if (type === 'I') {
      const rel = relation(r.u32());
      r.char();
      open.changes.push({ kind: 'insert', relation: rel, row: tuple(r) });
    } else if (type === 'U') {
      const rel = relation(r.u32());
      const old = r.char() === 'N' ? undefined : tuple(r);
      if (old) r.char();
      open.changes.push({ kind: 'update', relation: rel, ...(old ? { old } : {}), row: tuple(r) });
    } else if (type === 'D') {
      const rel = relation(r.u32());
      r.char();
      open.changes.push({ kind: 'delete', relation: rel, old: tuple(r) });
    } else if (type === 'T') {
      const count = r.u32();
      r.u8();
      for (let i = 0; i < count; i++) open.changes.push({ kind: 'truncate', relation: relation(r.u32()) });
    } else {
      throw new ImportError('unsupported_message', `unknown message ${JSON.stringify(type)} in the change stream`);
    }
  }
  if (open) throw new ImportError('unsupported_message', 'the change stream ended inside a transaction');
}

/**
 * Whether a snapshot (`pg_current_snapshot()::text`) sees transaction `xid`, committed since. The stream carries the low
 * 32 bits of the id; the full id is the one nearest to the snapshot, since both are younger than one wraparound.
 */
export function visibleIn(snapshot: string, xid: number): boolean {
  const [xmin, xmax, running] = snapshot.split(':') as [string, string, string];
  const high = BigInt(xmax), span = 1n << 32n;
  let full = (high & ~(span - 1n)) | BigInt(xid);
  if (full - high > span / 2n) full -= span;
  else if (high - full > span / 2n) full += span;
  if (full < BigInt(xmin)) return true;
  return full < high && !(running ? running.split(',') : []).includes(full.toString());
}
