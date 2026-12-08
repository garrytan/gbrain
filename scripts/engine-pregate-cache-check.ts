#!/usr/bin/env bun
/**
 * Checks the nightly engine check's embedding cache (.github/workflows/engine-pregate-nightly.yml, #11167).
 *
 *   bun scripts/engine-pregate-cache-check.ts restore <dir> --dims <n>
 *     After the cache restores. A damaged cache is removed, so the run starts from an empty cache and never saves the
 *     damage again. Writes rows=<count> (0 when nothing usable was restored).
 *   bun scripts/engine-pregate-cache-check.ts save <dir> --dims <n> --restored <count>
 *     Before the cache saves. Writes save=true only when the cache is sound and holds more rows than were restored:
 *     a cache that shrank would replace a fuller one, and one with no new rows would store a duplicate.
 *
 * A cache is sound when its write-ahead log (the -wal file) is a whole SQLite WAL whose current frames all pass their
 * checksums, PRAGMA integrity_check is ok, and every row of gbrain-evals' `embeddings` table is `dims` finite float32
 * values. integrity_check alone passes a vector cut short (a later cache hit throws) or one holding NaN, and SQLite
 * quietly drops a WAL with a damaged frame. quick_check is not enough: it passes an index that points a lookup at
 * another row's vector. A sound cache's WAL is folded into the database file, so the saved cache is one file, and a
 * restored cache with any WAL is damaged: a WAL cut just after a commit passes every frame check but has lost rows.
 * Both modes exit 0 on a damaged cache, an unreadable file included: only a crash of this script fails the step.
 */
import { Database } from 'bun:sqlite';
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const WAL_HEADER = 32;
const FRAME_HEADER = 24;

/** SQLite's WAL checksum: pairs of 32-bit words, big-endian when the magic's low bit is set. */
function walChecksum(buf: Buffer, start: number, end: number, big: boolean, s: [number, number]): [number, number] {
  let [s1, s2] = s;
  for (let i = start; i < end; i += 8) {
    const x0 = big ? buf.readUInt32BE(i) : buf.readUInt32LE(i);
    const x1 = big ? buf.readUInt32BE(i + 4) : buf.readUInt32LE(i + 4);
    s1 = (s1 + x0 + s2) >>> 0;
    s2 = (s2 + x1 + s1) >>> 0;
  }
  return [s1, s2];
}

/**
 * Why the write-ahead log at `path` is damaged, or null when it is whole (or there is none). `strict` treats any WAL
 * content as damage: a cache this workflow saved has its WAL folded in, so a restored one has none, and a WAL cut at a
 * frame boundary after an earlier commit passes every frame check while it has lost the later commits.
 */
export function walProblem(path: string, strict = false): string | null {
  if (!existsSync(path)) return null;
  const buf = readFileSync(path);
  if (buf.length === 0) return null;
  if (strict) return `a restored cache keeps no WAL, but this one has ${buf.length} bytes`;
  if (buf.length < WAL_HEADER) return `the WAL is ${buf.length} bytes, shorter than its header`;
  const magic = buf.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return 'the WAL header has no SQLite WAL magic number';
  const big = (magic & 1) === 1;
  const pageSize = buf.readUInt32BE(8);
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) return `the WAL header names page size ${pageSize}`;
  let sum = walChecksum(buf, 0, 24, big, [0, 0]);
  if (sum[0] !== buf.readUInt32BE(24) || sum[1] !== buf.readUInt32BE(28)) return 'the WAL header fails its checksum';
  const frame = FRAME_HEADER + pageSize;
  if ((buf.length - WAL_HEADER) % frame !== 0) return 'the WAL ends inside a frame';
  const salt1 = buf.readUInt32BE(16), salt2 = buf.readUInt32BE(20);
  for (let at = WAL_HEADER, n = 1; at < buf.length; at += frame, n++) {
    // A live writer's WAL keeps frames with other salts from an earlier pass through the log, and SQLite ignores them.
    if (buf.readUInt32BE(at + 8) !== salt1 || buf.readUInt32BE(at + 12) !== salt2) break;
    sum = walChecksum(buf, at, at + 8, big, sum);
    sum = walChecksum(buf, at + FRAME_HEADER, at + frame, big, sum);
    if (sum[0] !== buf.readUInt32BE(at + 16) || sum[1] !== buf.readUInt32BE(at + 20)) return `WAL frame ${n} fails its checksum`;
  }
  return null;
}

/** Why the cache database `db` is damaged, or null with its row count. */
export function contentProblem(db: Database, dims: number): { problem: string | null; rows: number } {
  const check = db.query('PRAGMA integrity_check').get() as Record<string, unknown> | null;
  if (!check || Object.values(check)[0] !== 'ok') return { problem: `PRAGMA integrity_check failed (${check ? String(Object.values(check)[0]) : 'no result'})`, rows: 0 };
  const table = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'embeddings'").get();
  if (!table) return { problem: null, rows: 0 };
  const bad = db.query('SELECT count(*) AS n FROM embeddings WHERE dims IS NOT ? OR length(vector) IS NOT ? * 4').get(dims, dims) as { n: number };
  if (bad.n > 0) return { problem: `${bad.n} row(s) are not ${dims} float32 values`, rows: 0 };
  let rows = 0;
  for (const row of db.query('SELECT vector FROM embeddings').iterate() as Iterable<{ vector: Uint8Array }>) {
    const view = new DataView(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength);
    for (let i = 0; i < dims; i++) if (!Number.isFinite(view.getFloat32(i * 4, true))) return { problem: 'a row holds a value that is not a finite number', rows: 0 };
    rows++;
  }
  return { problem: null, rows };
}

/** Checks every cache file in `dir`; folds each sound file's WAL into it. */
export function checkCacheDir(dir: string, dims: number, strict = false): { problem: string | null; rows: number; files: number } {
  const files = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.sqlite')) : [];
  let rows = 0;
  for (const name of files) {
    const f = join(dir, name);
    let db: Database | null = null;
    try {
      const wal = walProblem(`${f}-wal`, strict);
      if (wal) return { problem: `${name}: ${wal}`, rows: 0, files: files.length };
      db = new Database(f);
      const r = contentProblem(db, dims);
      if (r.problem) return { problem: `${name}: ${r.problem}`, rows: 0, files: files.length };
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      rows += r.rows;
    } catch (e) {
      return { problem: `${name}: ${e instanceof Error ? e.message : String(e)}`, rows: 0, files: files.length };
    } finally {
      db?.close();
    }
  }
  return { problem: null, rows, files: files.length };
}

function output(values: Record<string, string | number>): void {
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  console.log(lines.join('\n'));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function main(argv: string[]): number {
  const [mode, dir] = argv;
  const dims = Number(flag(argv, '--dims'));
  if ((mode !== 'restore' && mode !== 'save') || !dir || !Number.isInteger(dims) || dims <= 0) {
    console.error('usage: engine-pregate-cache-check.ts restore|save <dir> --dims <n> [--restored <count> --written <count>]');
    return 2;
  }
  const r = checkCacheDir(dir, dims, mode === 'restore');
  if (mode === 'restore') {
    if (r.problem) {
      console.log(`::warning::The restored embedding cache is damaged (${r.problem}); this run starts with an empty cache.`);
      rmSync(dir, { recursive: true, force: true });
    }
    output({ rows: r.problem ? 0 : r.rows });
    return 0;
  }
  const restoredText = flag(argv, '--restored') ?? '';
  const restored = /^\d+$/.test(restoredText) ? Number(restoredText) : NaN;
  // The rows the pre-gate counted in its open cache (recordCacheRows); fewer here means the WAL lost committed rows.
  const writtenText = flag(argv, '--written') ?? '';
  const written = /^\d+$/.test(writtenText) ? Number(writtenText) : NaN;
  let why: string | null = null;
  if (r.problem) why = `the cache is damaged (${r.problem})`;
  else if (r.files === 0) why = 'there is no cache file';
  else if (Number.isNaN(restored)) why = `the restored row count "${restoredText}" is not a number`;
  else if (Number.isNaN(written)) why = `the pre-gate's row count "${writtenText}" is not a number`;
  else if (r.rows < written) why = `SQLite reads ${r.rows} rows, fewer than the ${written} the pre-gate wrote`;
  else if (r.rows < restored) why = `the cache shrank from ${restored} to ${r.rows} rows`;
  else if (r.rows === restored) why = 'this run embedded nothing new';
  if (why) console.log(`::notice::The embedding cache is not saved: ${why}.`);
  output({ save: why ? 'false' : 'true', rows: r.rows });
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
