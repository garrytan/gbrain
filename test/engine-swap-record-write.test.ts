/**
 * The swap run record's atomic write (src/commands/engine-swap-world/record.ts writeSwapRecord).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the recovery journal of an engine swap: a write that makes only part of
 * the record's bytes must never replace the previous record, because a restart parses the journal after the old engine is
 * fenced or the switch is published. (2) Fails when a short write (fewer bytes than asked) is fsynced and renamed over the
 * record, when a write that makes no progress is retried forever or accepted, or when a write that fails after partial
 * progress still renames. (3) Nothing else drives the record's write loop with a partial `fs.write`. (4) Seams: the
 * record's filesystem calls (`SwapFs`) are replaced to make partial writes; the files are real, in a temp directory.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSwapRecord, REAL_FS, writeSwapRecord, type SwapFs, type SwapRecord } from '../src/commands/engine-swap-world/record.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function record(over: Partial<SwapRecord> = {}): SwapRecord {
  return {
    version: 1, run_id: 'run-1', plan_hash: 'plan', policy_hash: 'policy',
    brain: { key: 'pglite-test', engine: 'pglite', database_path: '/brains/café-€-😀/brain.pglite' },
    rust_store: '/brains/café-€-😀/store', shadow_dir: '/brains/café-€-😀/shadow', state: 'planned',
    started_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', error: null, ...over,
  };
}

/** A `write` that hands the file at most `limit` bytes per call, as a real write may. */
function shortWrites(limit: (call: number) => number, calls: number[] = []): SwapFs {
  let n = 0;
  return {
    ...REAL_FS,
    write: ((fd: number, data: string | Uint8Array) => {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
      const take = Math.min(limit(n++), bytes.byteLength);
      calls.push(take);
      return take === 0 ? 0 : writeSync(fd, bytes.subarray(0, take));
    }) as SwapFs['write'],
  };
}

function world(): { path: string; renames: string[]; fs: (base: SwapFs) => SwapFs } {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-swap-record-'));
  dirs.push(dir);
  const path = join(dir, 'engine-swap', 'pglite-test', 'run.json');
  const renames: string[] = [];
  return { path, renames, fs: base => ({ ...base, rename: (from, to) => { renames.push(to); base.rename(from, to); } }) };
}

describe('writeSwapRecord with short writes', () => {
  test('a write that takes a few bytes at a time still lands the whole multibyte record', () => {
    const w = world();
    const calls: number[] = [];
    const next = record({ state: 'checkpointed' });
    writeSwapRecord(w.path, next, w.fs(shortWrites(() => 7, calls)));
    expect(calls.length).toBeGreaterThan(5);
    expect(readSwapRecord(w.path)).toEqual(next);
    expect(readFileSync(w.path, 'utf8')).toBe(`${JSON.stringify(next, null, 2)}\n`);
    expect(readdirSync(join(w.path, '..')).sort()).toEqual(['run.json']);
  });

  test('a write that stops in the middle of a multibyte character is continued from the next byte', () => {
    const w = world();
    const next = record({ state: 'fenced' });
    const first = Buffer.from(JSON.stringify(next, null, 2)).indexOf(Buffer.from('é')) + 1; // one byte into the 2-byte é
    writeSwapRecord(w.path, next, w.fs(shortWrites(call => call === 0 ? first : 1000)));
    expect(readFileSync(w.path, 'utf8')).toBe(`${JSON.stringify(next, null, 2)}\n`);
    expect(readSwapRecord(w.path)).toEqual(next);
  });

  test('a write that makes no progress is refused and the previous record stays', () => {
    const w = world();
    const before = record();
    writeSwapRecord(w.path, before, REAL_FS);
    const bytes = readFileSync(w.path, 'utf8');
    w.renames.length = 0;
    expect(() => writeSwapRecord(w.path, record({ state: 'verified' }), w.fs(shortWrites(() => 0)))).toThrow();
    expect(w.renames).toEqual([]);
    expect(readFileSync(w.path, 'utf8')).toBe(bytes);
    expect(readSwapRecord(w.path)).toEqual(before);
  });

  test('a write that stalls after partial progress is refused and the previous record stays', () => {
    const w = world();
    const before = record();
    writeSwapRecord(w.path, before, REAL_FS);
    const bytes = readFileSync(w.path, 'utf8');
    w.renames.length = 0;
    expect(() => writeSwapRecord(w.path, record({ state: 'switched' }), w.fs(shortWrites(call => call === 0 ? 40 : 0)))).toThrow();
    expect(w.renames).toEqual([]);
    expect(readFileSync(w.path, 'utf8')).toBe(bytes);
  });

  test('a write that fails after partial progress is refused and the previous record stays', () => {
    const w = world();
    const before = record();
    writeSwapRecord(w.path, before, REAL_FS);
    const bytes = readFileSync(w.path, 'utf8');
    w.renames.length = 0;
    let n = 0;
    const base = shortWrites(() => 40);
    const interrupted: SwapFs = { ...base, write: (fd, data) => { if (n++ === 1) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); return base.write(fd, data); } };
    expect(() => writeSwapRecord(w.path, record({ state: 'switched' }), w.fs(interrupted))).toThrow('EIO');
    expect(w.renames).toEqual([]);
    expect(readFileSync(w.path, 'utf8')).toBe(bytes);
  });

  test('a write that reports more bytes than it was given is refused', () => {
    const w = world();
    const lying: SwapFs = { ...REAL_FS, write: ((fd: number, data: string | Uint8Array) => { const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data; writeSync(fd, bytes); return bytes.byteLength + 1; }) as SwapFs['write'] };
    expect(() => writeSwapRecord(w.path, record(), w.fs(lying))).toThrow();
    expect(w.renames).toEqual([]);
  });
});
