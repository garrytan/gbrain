/**
 * A read-only reader of a redb 4 database file (redb file format 3, https://github.com/cberner/redb, docs/design.md),
 * for scripts/recover-rust-brain.ts: the record file of the retired first Rust engine is one redb table of byte keys and
 * byte values. It opens the file for reading only and checks the XXH3-128 checksum redb keeps for every page before it
 * returns anything.
 *
 * `xxh3` is a TypeScript port of the xxh3 crate that redb ships (Copyright (c) 2022 Christopher Berner, MIT License).
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const MASK = (1n << 64n) - 1n;
const PRIME32_1 = 0x9E3779B1n, PRIME32_2 = 0x85EBCA77n, PRIME32_3 = 0xC2B2AE3Dn;
const PRIME64_1 = 0x9E3779B185EBCA87n, PRIME64_2 = 0xC2B2AE3D27D4EB4Fn, PRIME64_3 = 0x165667B19E3779F9n, PRIME64_4 = 0x85EBCA77C2B2AE63n, PRIME64_5 = 0x27D4EB2F165667C5n;
const SECRET = Buffer.from(
  'b8fe6c3923a44bbe7c01812cf721ad1cded46de9839097db7240a4a4b7b3671fcb79e64eccc0e578825ad07dccff7221b8084674f743248ee03590e6813a264c'
  + '3c2852bb91c300cb88d0658b1b532ea371644897a20df94e3819ef46a9deacd8a8fa763fe39c343ff9dcbbc7c70b4f1d8a51e04bcdb45931c89f7ec9d9787364'
  + 'eac5ac8334d3ebc3c581a0fffa1363eb170ddd51b7f0da49d316552629d4689e2b16be587d47a1fc8ff8b8d17ad031ce45cb3a8f95160428afd7fbcabb4b407e', 'hex');

const u64 = (b: Buffer, at: number): bigint => b.readBigUInt64LE(at);
const u128 = (b: Buffer, at: number): bigint => u64(b, at) | (u64(b, at + 8) << 64n);
const secretLanes = (at: number): bigint[] => Array.from({ length: 8 }, (_, i) => u64(SECRET, at + 8 * i));
const STRIPE_SECRETS = Array.from({ length: 16 }, (_, i) => secretLanes(8 * i));
const SCRAMBLE_SECRET = secretLanes(128);
const LAST_SECRET = secretLanes(121);

const avalanche = (x: bigint): bigint => { const y = ((x ^ (x >> 37n)) * 0x165667919E3779F9n) & MASK; return y ^ (y >> 32n); };
const foldedMultiply = (x: bigint, y: bigint): bigint => { const z = x * y; return (z & MASK) ^ (z >> 64n); };
const swapBytes = (x: bigint): bigint => { const b = Buffer.alloc(8); b.writeBigUInt64LE(x); return b.readBigUInt64BE(0); };
const joined = (high: bigint, low: bigint): bigint => (high << 64n) | low;

/** XXH3 128-bit with seed 0, for inputs of 9 bytes and more (no redb page or commit slot is shorter). */
export function xxh3(data: Buffer): bigint {
  const n = data.length, len = BigInt(n);
  if (n < 9) throw new RangeError('xxh3: input too short');
  if (n <= 16) return xxh3Short(data, n, len);
  if (n > 240) return xxh3Long(data, n, len);
  let low = (PRIME64_1 * len) & MASK, high = 0n;
  const mix16 = (at: number, secret: number): bigint => foldedMultiply(u64(data, at) ^ u64(SECRET, secret), u64(data, at + 8) ^ u64(SECRET, secret + 8));
  const mix32 = (a: number, b: number, secret: number): void => {
    low = ((low + mix16(a, secret)) & MASK) ^ ((u64(data, b) + u64(data, b + 8)) & MASK);
    high = ((high + mix16(b, secret + 16)) & MASK) ^ ((u64(data, a) + u64(data, a + 8)) & MASK);
  };
  if (n <= 128) {
    if (n > 96) mix32(48, n - 64, 96);
    if (n > 64) mix32(32, n - 48, 64);
    if (n > 32) mix32(16, n - 32, 32);
    mix32(0, n - 16, 0);
  } else {
    for (let i = 0; i < 4; i++) mix32(32 * i, 32 * i + 16, 32 * i);
    low = avalanche(low); high = avalanche(high);
    for (let i = 4; i < n >> 5; i++) mix32(32 * i, 32 * i + 16, 3 + 32 * (i - 4));
    mix32(n - 16, n - 32, 103);
  }
  return joined(-avalanche((low * PRIME64_1 + high * PRIME64_4 + len * PRIME64_2) & MASK) & MASK, avalanche((low + high) & MASK));
}

function xxh3Short(data: Buffer, n: number, len: bigint): bigint {
  const last = u64(data, n - 8), keyed = last ^ u64(SECRET, 48) ^ u64(SECRET, 56);
  const first = (u64(data, 0) ^ last ^ u64(SECRET, 32) ^ u64(SECRET, 40)) * PRIME64_1;
  const high = ((first >> 64n) + keyed + (keyed & 0xFFFFFFFFn) * (PRIME32_2 - 1n)) & MASK;
  const second = ((((first & MASK) + ((len - 1n) << 54n)) & MASK) ^ swapBytes(high)) * PRIME64_2;
  return joined(avalanche(((second >> 64n) + high * PRIME64_2) & MASK), avalanche(second & MASK));
}

function xxh3Long(data: Buffer, n: number, len: bigint): bigint {
  const acc = [PRIME32_3, PRIME64_1, PRIME64_2, PRIME64_3, PRIME64_4, PRIME32_2, PRIME64_5, PRIME32_1];
  const accumulate = (at: number, secret: bigint[]): void => {
    for (let i = 0; i < 8; i++) {
      const word = u64(data, at + 8 * i), mixed = word ^ secret[i]!;
      acc[i ^ 1] = (acc[i ^ 1]! + word) & MASK;
      acc[i] = (acc[i]! + (mixed & 0xFFFFFFFFn) * (mixed >> 32n)) & MASK;
    }
  };
  const stripes = (n - 1) >> 6, inFullBlocks = Math.floor((n - 1) / 1024) * 16;
  for (let s = 0; s < stripes; s++) {
    accumulate(64 * s, STRIPE_SECRETS[s % 16]!);
    if (s % 16 === 15 && s < inFullBlocks) for (let i = 0; i < 8; i++) acc[i] = ((acc[i]! ^ (acc[i]! >> 47n) ^ SCRAMBLE_SECRET[i]!) * PRIME32_1) & MASK;
  }
  accumulate(n - 64, LAST_SECRET);
  const merge = (secret: number, start: bigint): bigint => {
    let sum = start;
    for (let i = 0; i < 4; i++) sum += foldedMultiply(acc[2 * i]! ^ u64(SECRET, secret + 16 * i), acc[2 * i + 1]! ^ u64(SECRET, secret + 16 * i + 8));
    return avalanche(sum & MASK);
  };
  return joined(merge(117, ~(PRIME64_2 * len) & MASK), merge(11, (PRIME64_1 * len) & MASK));
}

export class RedbError extends Error {
  constructor(public code: 'not_redb' | 'redb_version' | 'corrupt' | 'no_table', message: string) { super(message); }
}

type Pair = [key: Buffer, value: Buffer];
interface PageRef { page: bigint; checksum: bigint }
const MAGIC = Buffer.from([0x72, 0x65, 0x64, 0x62, 0x1A, 0x0A, 0xA9, 0x0D, 0x0A]);
const PRIMARY_IS_SLOT_1 = 1, NOT_CLOSED = 2, TWO_PHASE_COMMIT = 4;

/** One table of byte keys and byte values at one commit of a redb file. `length` is the entry count redb stored. */
export interface RedbTable {
  length: number;
  /** Why the newest commit could not be read, when this is the commit before it. */
  newestCommitError?: string;
  /** Entries whose key starts with `prefix` (every entry without one), in key order. */
  entries(prefix?: Buffer): Generator<Pair>;
  close(): void;
}

/**
 * Opens table `name` of the redb file at `path`, read-only, after reading every page of the table once and checking its
 * checksum and the entry count. After an unclean stop the newest commit may be half written: then the commit before it is
 * used, as redb's own repair does, and `newestCommitError` says why.
 */
export function openRedbTable(path: string, name: string): RedbTable {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const readAt = (at: number, length: number): Buffer => {
      const out = Buffer.alloc(length);
      if (at + length > size || readSync(fd, out, 0, length, at) !== length) throw new RedbError('corrupt', `the file ends before byte ${at + length}`);
      return out;
    };
    if (size < 320) throw new RedbError('not_redb', 'the file is too short to be a redb database');
    const header = readAt(0, 320);
    if (!header.subarray(0, 9).equals(MAGIC)) throw new RedbError('not_redb', 'the file is not a redb database');
    const flags = header[9]!, pageSize = header.readUInt32LE(12), headerPages = header.readUInt32LE(16), regionPages = header.readUInt32LE(20);
    if (pageSize < 512 || pageSize > 65536 || regionPages === 0) throw new RedbError('corrupt', 'the file header holds impossible sizes');
    const regionBytes = (headerPages + regionPages) * pageSize;

    const readPage = (ref: PageRef, verify: boolean): { bytes: Buffer; count: number; leaf: boolean } => {
      const index = Number(ref.page & 0xFFFFFn), region = Number((ref.page >> 20n) & 0xFFFFFn), bytesInPage = pageSize * 2 ** Number(ref.page >> 59n);
      const bytes = readAt(pageSize + region * regionBytes + headerPages * pageSize + index * bytesInPage, bytesInPage);
      const count = bytes.readUInt16LE(2), leaf = bytes[0] === 1;
      const endAt = leaf ? 8 * count : 28 + 28 * count;
      if (count === 0 || (!leaf && bytes[0] !== 2) || endAt + 4 > bytes.length) throw new RedbError('corrupt', `page ${ref.page} is not a B-tree page`);
      const end = bytes.readUInt32LE(endAt);
      if (end > bytes.length || end < 9) throw new RedbError('corrupt', `page ${ref.page} has a bad length`);
      if (verify && xxh3(bytes.subarray(0, end)) !== ref.checksum) throw new RedbError('corrupt', `page ${ref.page} failed its checksum`);
      return { bytes, count, leaf };
    };
    function* walk(ref: PageRef, verify: boolean, prefix?: Buffer): Generator<Pair> {
      const { bytes, count, leaf } = readPage(ref, verify);
      const compare = (key: Buffer): number => prefix ? Buffer.compare(key.subarray(0, prefix.length), prefix) : 0;
      if (leaf) {
        let keyAt = 4 + 8 * count, valueAt = bytes.readUInt32LE(4 * count);
        for (let i = 0; i < count; i++) {
          const keyEnd = bytes.readUInt32LE(4 + 4 * i), valueEnd = bytes.readUInt32LE(4 + 4 * count + 4 * i);
          const key = bytes.subarray(keyAt, keyEnd);
          if (compare(key) === 0) yield [key, bytes.subarray(valueAt, valueEnd)];
          keyAt = keyEnd; valueAt = valueEnd;
        }
        return;
      }
      const children = count + 1, pagesAt = 8 + 16 * children, endsAt = pagesAt + 8 * children;
      let keyAt = endsAt + 4 * count;
      // Routing key i sorts at or above every key of child i and below every key of child i + 1.
      for (let i = 0; i < children; i++) {
        let order = 0;
        if (prefix && i < count) {
          const keyEnd = bytes.readUInt32LE(endsAt + 4 * i), route = bytes.subarray(keyAt, keyEnd);
          keyAt = keyEnd;
          if (Buffer.compare(route, prefix) < 0) continue;
          order = compare(route);
        }
        yield* walk({ page: u64(bytes, pagesAt + 8 * i), checksum: u128(bytes, 8 + 16 * i) }, verify, prefix);
        if (order > 0) return;
      }
    }
    return open(walk);

    function open(read: typeof walk): RedbTable {
      const primary = flags & PRIMARY_IS_SLOT_1, slotAt = (index: number): Buffer => header.subarray(64 + 128 * index, 192 + 128 * index);
      const intact = (slot: Buffer): boolean => xxh3(slot.subarray(0, 112)) === u128(slot, 112);
      // As redb's repair: in a file that was not closed, a whole slot with a higher transaction number is the newer save,
      // even when a stop left the header pointing at the older one. A damaged slot has no number to trust, so the primary is
      // then tried first and its damage reported.
      const other = slotAt(1 - primary), otherIsNewer = (flags & NOT_CLOSED) !== 0 && intact(slotAt(primary)) && intact(other) && u64(other, 104) > u64(slotAt(primary), 104);
      const order = otherIsNewer ? [1 - primary, primary] : [primary, 1 - primary];
      let failure: unknown;
      for (const slotIndex of flags & TWO_PHASE_COMMIT ? [primary] : order) {
        const slot = slotAt(slotIndex);
        try {
          if (slot[0] !== 3) throw new RedbError('redb_version', `the file has redb file format ${slot[0]}; this reader knows format 3`);
          if (!intact(slot)) throw new RedbError('corrupt', 'the commit slot failed its checksum');
          const tables = slot[1] ? [...read({ page: u64(slot, 8), checksum: u128(slot, 16) }, true)] : [];
          const found = tables.find(([key]) => key.toString() === name)?.[1];
          if (!found) throw new RedbError('no_table', `the file has no table ${JSON.stringify(name)}`);
          if (found[0] !== 3 || found[42] || found[47]) throw new RedbError('redb_version', `table ${JSON.stringify(name)} is not a table of byte keys and byte values`);
          const length = Number(u64(found, 1)), root: PageRef | null = found[9] ? { page: u64(found, 10), checksum: u128(found, 18) } : null;
          let counted = 0;
          if (root) for (const _ of read(root, true)) counted++;
          if (counted !== length) throw new RedbError('corrupt', `the table holds ${counted} entries and its header says ${length}`);
          return { length, newestCommitError: failure instanceof Error ? failure.message : undefined, entries: function* (prefix) { if (root) yield* read(root, false, prefix); }, close: () => closeSync(fd) };
        } catch (e) { failure ??= e; }
      }
      throw failure;
    }
  } catch (e) { closeSync(fd); throw e; }
}
