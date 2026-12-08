/**
 * The shadow seed's disk estimate (src/shadow/seed-disk.ts).
 *
 * Protects: the seed refuses before it writes when the destination cannot hold the store; a disk it cannot measure is
 * `unknown`, never enough; `--skip-disk-check` skips the admission check but not the 1 GiB floor between pieces; the refusal
 * never carries a raw absolute path or driver text.
 * Regression it catches: a failed statfs read as free space, a not-yet-existing store path probed on the wrong volume (or not
 * at all), a resume that counts the whole brain again, a skip flag that also turns off the runtime floor, a JSON failure value that
 * leaks the home directory or a driver message.
 * Why existing coverage does not catch it: the module is new; nothing else drives statfs failures or the redaction of the refusal.
 * No production seam beyond the injected `statfs`, which `freeBytesFor` takes by design. No real disk is filled; every volume is fake.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  BYTES_PER_ROW, DEFAULT_BYTES_PER_ROW, EMBEDDING_STORE_FACTOR, GIB, SEED_DISK_FACTOR, SEED_DISK_RESERVE_BYTES, SEED_DISK_RUNTIME_FLOOR_BYTES,
  checkRuntimeFloor, checkSeedDisk, diskFailureObject, diskRefusalLines, displayPath, drillNoteBytes, embeddingBytesPerChunk, estimateSeedBytes,
  freeBytesFor, gbString, requiredBytes, type DiskCheck, type FreeBytesResult, type SeedEstimate,
} from '../src/shadow/seed-disk.ts';

const HOME = '/home/secretuser/.gbrain';
const SENTINEL = 'SENTINEL-DRIVER-TEXT-9f3a';
const errno = (code: string) => Object.assign(new Error(`${code}: ${SENTINEL} /home/secretuser/.gbrain/shadow/x`), { code });
const vol = (free: number): FreeBytesResult => ({ ok: true, bytes: free, usedAncestor: false });
const est = (rows: Record<string, number>, over: { dims?: number | null } = {}): SeedEstimate =>
  estimateSeedBytes({ embeddingDimensions: over.dims === undefined ? 0 : over.dims, relations: Object.entries(rows).map(([relation, reltuples]) => ({ relation, reltuples })) });

describe('requiredBytes', () => {
  test('is the estimate times 1.25, rounded up, plus 1 GiB', () => {
    expect(SEED_DISK_FACTOR).toBe(1.25);
    expect(SEED_DISK_RESERVE_BYTES).toBe(GIB);
    expect(SEED_DISK_RUNTIME_FLOOR_BYTES).toBe(GIB);
    expect(requiredBytes(0)).toBe(GIB);
    expect(requiredBytes(1000)).toBe(1250 + GIB);
    expect(requiredBytes(3)).toBe(4 + GIB); // ceil(3.75)
  });
});

describe('freeBytesFor', () => {
  test('reads bavail x bsize (what an unprivileged writer can use), not total or free blocks', () => {
    const r = freeBytesFor('/data/store', { statfs: () => ({ bavail: 1000, bsize: 4096, bfree: 9999, blocks: 99999 } as never) });
    expect(r).toEqual({ ok: true, bytes: 4_096_000, usedAncestor: false });
  });

  test('a store path that does not exist yet is probed at its nearest existing ancestor', () => {
    const probed: string[] = [];
    const r = freeBytesFor('/data/shadow/brain-a/gen-1/store', {
      statfs: p => {
        probed.push(p);
        if (p === '/data') return { bavail: 10n, bsize: 4096n };
        throw errno('ENOENT');
      },
    });
    expect(probed).toEqual(['/data/shadow/brain-a/gen-1/store', '/data/shadow/brain-a/gen-1', '/data/shadow/brain-a', '/data/shadow', '/data']);
    expect(r).toEqual({ ok: true, bytes: 40960, usedAncestor: true });
  });

  test('a cross-volume ancestor answers with its own volume, not the first one', () => {
    const volumes: Record<string, number> = { '/': 5, '/mnt/big': 500 };
    const r = freeBytesFor('/mnt/big/shadow/store', { statfs: p => { if (p in volumes) return { bavail: volumes[p]!, bsize: 1 }; throw errno('ENOENT'); } });
    expect(r).toEqual({ ok: true, bytes: 500, usedAncestor: true });
  });

  test('a statfs failure is statfs_failed with the errno code only, never a number', () => {
    const probed: string[] = [];
    const r = freeBytesFor('/data/store', { statfs: p => { probed.push(p); throw errno('EIO'); } });
    expect(r).toEqual({ ok: false, cause: 'statfs_failed', code: 'EIO' });
    expect(probed).toEqual(['/data/store']); // only a missing path walks up; any other failure stops
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
  });

  test('a failure with no errno code is UNKNOWN, and a nonsense reading is not free space', () => {
    expect(freeBytesFor('/a', { statfs: () => { throw new Error(SENTINEL); } })).toEqual({ ok: false, cause: 'statfs_failed', code: 'UNKNOWN' });
    expect(freeBytesFor('/a', { statfs: () => ({ bavail: Number.NaN, bsize: 4096 }) })).toEqual({ ok: false, cause: 'statfs_failed', code: 'EINVAL' });
  });

  test('EACCES and EPERM are permission_denied, and the walk up stops there instead of probing another volume', () => {
    const probed: string[] = [];
    for (const code of ['EACCES', 'EPERM']) {
      probed.length = 0;
      const r = freeBytesFor('/locked/a/b', { statfs: p => { probed.push(p); throw errno(code); } });
      expect(r).toEqual({ ok: false, cause: 'permission_denied', code });
      expect(probed).toEqual(['/locked/a/b']);
    }
  });

  test('a path with no existing ancestor at all (not even the root) fails, it does not invent space', () => {
    const r = freeBytesFor('/a/b', { statfs: () => { throw errno('ENOENT'); } });
    expect(r).toEqual({ ok: false, cause: 'statfs_failed', code: 'ENOENT' });
  });

  test('the default reads the real file system: an existing directory answers a finite size', () => {
    const r = freeBytesFor(join(import.meta.dir, 'no-such-dir-seed-disk', 'nested', 'store'));
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.usedAncestor).toBe(true); expect(r.bytes).toBeGreaterThanOrEqual(0); }
  });
});

describe('estimateSeedBytes', () => {
  test('rows times the committed bytes per row, per relation, with a breakdown and the source', () => {
    const e = est({ pages: 1000, tags: 4000 });
    expect(e.relations.map(r => [r.relation, r.rows, r.source, r.bytes])).toEqual([
      ['pages', 1000, 'reltuples', 1000 * BYTES_PER_ROW.pages!],
      ['tags', 4000, 'reltuples', 4000 * BYTES_PER_ROW.tags!],
    ]);
    expect(e.bytes).toBe(1000 * BYTES_PER_ROW.pages! + 4000 * BYTES_PER_ROW.tags!);
    expect(e.source).toBe('reltuples');
    expect(e.unresolved).toEqual([]);
  });

  test('a relation with no measured figure uses the default and says so', () => {
    const e = est({ decide_state: 10 });
    expect(e.relations[0]).toMatchObject({ bytes_per_row: DEFAULT_BYTES_PER_ROW, provisional: true, bytes: 10 * DEFAULT_BYTES_PER_ROW });
    expect(est({ pages: 1 }).relations[0]!.provisional).toBe(false);
  });

  test('embedding bytes per chunk come from the dimensions at 4 bytes a float, times the store factor', () => {
    expect(EMBEDDING_STORE_FACTOR).toBe(2);
    expect(embeddingBytesPerChunk(1024)).toBe(1024 * 4 * 2);
    expect(embeddingBytesPerChunk(0)).toBe(0);
    const e = est({ content_chunks: 100 }, { dims: 1536 });
    expect(e.embedding_bytes).toBe(100 * 1536 * 4 * 2);
    expect(e.bytes).toBe(100 * BYTES_PER_ROW.content_chunks! + 100 * 1536 * 4 * 2);
    expect(e.relations[0]!.embedding_bytes).toBe(e.embedding_bytes);
    // No embeddings on other relations.
    expect(est({ pages: 100 }, { dims: 1536 }).embedding_bytes).toBe(0);
  });

  test('reltuples -1 falls back to the capped count and labels it; both kinds together are mixed', () => {
    const e = estimateSeedBytes({
      embeddingDimensions: 0,
      relations: [{ relation: 'pages', reltuples: -1, cappedCount: 500 }, { relation: 'tags', reltuples: 10, cappedCount: 99999 }, { relation: 'links', cappedCount: 7 }],
    });
    expect(e.relations.map(r => [r.relation, r.rows, r.source])).toEqual([['pages', 500, 'capped_count'], ['tags', 10, 'reltuples'], ['links', 7, 'capped_count']]);
    expect(e.source).toBe('mixed');
  });

  test('a relation with neither count is unresolved and adds nothing: the estimate is not "small"', () => {
    const e = estimateSeedBytes({ embeddingDimensions: 0, relations: [{ relation: 'pages', reltuples: -1 }, { relation: 'tags', reltuples: 5 }] });
    expect(e.unresolved).toEqual(['pages']);
    expect(e.bytes).toBe(5 * BYTES_PER_ROW.tags!);
    expect(e.source).toBe('reltuples');
  });

  test('chunks without a known dimension are a missing sizing input, not zero embedding bytes', () => {
    const e = est({ content_chunks: 10 }, { dims: null });
    expect(e.unresolved).toEqual(['embedding_dimensions']);
    expect(e.embedding_dimensions).toBeNull();
  });

  test('on resume only the remaining share counts: a fraction, or the remaining rows (which win)', () => {
    const full = est({ pages: 1000, content_chunks: 2000 }, { dims: 1024 });
    const half = estimateSeedBytes({
      embeddingDimensions: 1024,
      relations: [{ relation: 'pages', reltuples: 1000, remainingFraction: 0.5 }, { relation: 'content_chunks', reltuples: 2000, remainingFraction: 0.25 }],
    });
    expect(half.resumed).toBe(true);
    expect(half.relations.map(r => r.remaining_rows)).toEqual([500, 500]);
    expect(half.embedding_bytes).toBe(500 * 1024 * 4 * 2);
    expect(half.bytes).toBe(500 * BYTES_PER_ROW.pages! + 500 * BYTES_PER_ROW.content_chunks! + 500 * 1024 * 4 * 2);
    expect(half.bytes).toBeLessThan(full.bytes);
    const rows = estimateSeedBytes({ embeddingDimensions: 0, relations: [{ relation: 'pages', reltuples: 1000, remainingFraction: 0.9, remainingRows: 10 }] });
    expect(rows.relations[0]!.remaining_rows).toBe(10);
    // The relation's full row count stays in the breakdown; a finished relation costs nothing and a share is clamped to 0..1.
    expect(rows.relations[0]!.rows).toBe(1000);
    expect(estimateSeedBytes({ embeddingDimensions: 0, relations: [{ relation: 'pages', reltuples: 10, remainingFraction: 0 }] }).bytes).toBe(0);
    expect(estimateSeedBytes({ embeddingDimensions: 0, relations: [{ relation: 'pages', reltuples: 10, remainingFraction: 7 }] }).relations[0]!.remaining_rows).toBe(10);
    expect(est({ pages: 10 }).resumed).toBe(false);
  });
});

describe('checkSeedDisk', () => {
  const estimate = est({ pages: 100_000 }); // 813,200,000 bytes

  test('ok when free covers required, with the numbers', () => {
    const need = requiredBytes(estimate.bytes);
    expect(checkSeedDisk({ estimate, free: vol(need) })).toEqual({ status: 'ok', phase: 'admission', skipped: false, required: need, free: need });
  });

  test('short: shortfall math and GB strings (required and shortfall rounded up, free rounded down)', () => {
    const need = requiredBytes(estimate.bytes); // 1_016_500_000 + 1_073_741_824
    expect(need).toBe(2_090_241_824);
    const free = 1_500_000_001;
    const r = checkSeedDisk({ estimate, free: vol(free) });
    expect(r).toEqual({
      status: 'short', phase: 'admission', required: need, free, shortfall: need - free,
      required_gb: '2.10 GB', free_gb: '1.50 GB', shortfall_gb: '0.60 GB', estimate_bytes: estimate.bytes,
    });
    expect(gbString(1)).toBe('0.01 GB');
    expect(gbString(1_999_999_999, 'down')).toBe('1.99 GB');
  });

  test('one byte short is short', () => {
    const need = requiredBytes(estimate.bytes);
    expect(checkSeedDisk({ estimate, free: vol(need - 1) }).status).toBe('short');
  });

  test('a statfs failure is unknown with the errno code, never ok, even for a tiny estimate', () => {
    const r = checkSeedDisk({ estimate: est({ pages: 1 }), free: { ok: false, cause: 'statfs_failed', code: 'EIO' } });
    expect(r).toMatchObject({ status: 'unknown', cause: 'statfs', detail: 'EIO', missing: 'destination_free_space', free: null });
  });

  test('a permission failure is its own cause', () => {
    const r = checkSeedDisk({ estimate, free: { ok: false, cause: 'permission_denied', code: 'EACCES' } });
    expect(r).toMatchObject({ status: 'unknown', cause: 'permissions', detail: 'EACCES' });
  });

  test('count failures are separate causes, with a SQLSTATE as the only detail', () => {
    const timeout = estimateSeedBytes({ embeddingDimensions: 0, relations: [], countFailure: { cause: 'count_timeout', relation: 'pages' } });
    expect(checkSeedDisk({ estimate: timeout, free: vol(100 * GIB) })).toMatchObject({ status: 'unknown', cause: 'count_timeout', detail: null, missing: 'pages' });
    const state = estimateSeedBytes({ embeddingDimensions: 0, relations: [], countFailure: { cause: 'count_sqlstate', relation: 'pages', detail: '57014' } });
    expect(checkSeedDisk({ estimate: state, free: vol(100 * GIB) })).toMatchObject({ status: 'unknown', cause: 'count_sqlstate', detail: '57014' });
    const raw = estimateSeedBytes({ embeddingDimensions: 0, relations: [], countFailure: { cause: 'count_sqlstate', relation: `pages ${SENTINEL}`, detail: `boom ${SENTINEL}` } });
    const r = checkSeedDisk({ estimate: raw, free: vol(100 * GIB) });
    expect(r).toMatchObject({ detail: null, missing: 'row_counts' });
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
  });

  test('missing sizing inputs name the missing prerequisite', () => {
    const missing = estimateSeedBytes({ embeddingDimensions: 1024, relations: [{ relation: 'pages', reltuples: -1 }] });
    expect(checkSeedDisk({ estimate: missing, free: vol(100 * GIB) })).toMatchObject({ status: 'unknown', cause: 'missing_sizing_inputs', missing: 'pages' });
    const noDims = est({ content_chunks: 5 }, { dims: null });
    expect(checkSeedDisk({ estimate: noDims, free: vol(100 * GIB) })).toMatchObject({ cause: 'missing_sizing_inputs', missing: 'embedding_dimensions' });
  });

  test('a destination failure is reported ahead of an estimate failure', () => {
    const missing = estimateSeedBytes({ embeddingDimensions: 0, relations: [{ relation: 'pages' }] });
    expect(checkSeedDisk({ estimate: missing, free: { ok: false, cause: 'statfs_failed', code: 'EIO' } })).toMatchObject({ cause: 'statfs' });
  });

  test('--skip-disk-check skips the admission check and an unknown estimate, and still reports what it knew', () => {
    expect(checkSeedDisk({ estimate, free: vol(1), skipDiskCheck: true })).toEqual({ status: 'ok', phase: 'admission', skipped: true, required: requiredBytes(estimate.bytes), free: 1 });
    const unknown = estimateSeedBytes({ embeddingDimensions: 0, relations: [{ relation: 'pages' }] });
    expect(checkSeedDisk({ estimate: unknown, free: { ok: false, cause: 'statfs_failed', code: 'EIO' }, skipDiskCheck: true })).toEqual({ status: 'ok', phase: 'admission', skipped: true, required: null, free: null });
  });

  test('a store being replaced counts as freed only when the caller passes its bytes after the delete', () => {
    const need = requiredBytes(estimate.bytes);
    const before = checkSeedDisk({ estimate, free: vol(need - 1000) });
    expect(before.status).toBe('short');
    expect(checkSeedDisk({ estimate, free: vol(need - 1000), replacingBytesFreedAfterDelete: 5000 }).status).toBe('ok');
    expect((before as Extract<DiskCheck, { status: 'short' }>).free).toBe(need - 1000);
  });
});

describe('checkRuntimeFloor', () => {
  test('ok at 1 GiB, short one byte below, unknown on a failed statfs', () => {
    expect(checkRuntimeFloor(vol(GIB))).toMatchObject({ status: 'ok', phase: 'runtime' });
    expect(checkRuntimeFloor(vol(GIB - 1))).toMatchObject({ status: 'short', phase: 'runtime', required: GIB, shortfall: 1 });
    expect(checkRuntimeFloor({ ok: false, cause: 'statfs_failed', code: 'EIO' })).toMatchObject({ status: 'unknown', phase: 'runtime', cause: 'statfs' });
  });

  test('the skip flag has no way into it: the floor still stops a copy whose admission check was skipped', () => {
    const estimate = est({ pages: 100_000 });
    expect(checkSeedDisk({ estimate, free: vol(10), skipDiskCheck: true }).status).toBe('ok');
    expect(checkRuntimeFloor(vol(10)).status).toBe('short');
  });
});

describe('drillNoteBytes', () => {
  test('is twice the records file plus 2 GiB', () => {
    expect(drillNoteBytes(0)).toBe(2 * GIB);
    expect(drillNoteBytes(3 * GIB)).toBe(8 * GIB);
  });
});

describe('displayPath', () => {
  test('under GBRAIN_HOME it shows $GBRAIN_HOME/...', () => {
    expect(displayPath(join(HOME, 'shadow', 'abc', 'store'), HOME)).toBe('$GBRAIN_HOME/shadow/abc/store');
    expect(displayPath(`${HOME}/`, `${HOME}/`)).toBe('$GBRAIN_HOME');
    expect(displayPath(`${HOME}/../.gbrain/shadow/x`, HOME)).toBe('$GBRAIN_HOME/shadow/x');
  });

  test('outside it, an opaque store id: stable, short, and never the path', () => {
    const outside = '/mnt/volumes/private-customer/store';
    const shown = displayPath(outside, HOME);
    expect(shown).toMatch(/^store-[0-9a-f]{12}$/);
    expect(shown).toBe(displayPath(outside, HOME));
    expect(shown).not.toBe(displayPath('/mnt/volumes/other/store', HOME));
    expect(shown).not.toContain('private-customer');
  });

  test('a sibling that only shares a name prefix with the home is outside it', () => {
    expect(displayPath('/home/secretuser/.gbrain-other/store', HOME)).toMatch(/^store-/);
    expect(displayPath('/home/secretuser/..gbrain/store', HOME)).toMatch(/^store-/);
  });
});

describe('refusal text and JSON failure value', () => {
  const estimate = est({ pages: 100_000 });
  const secretPath = join(HOME, 'shadow', 'brain', 'store');
  const ctx = { path: secretPath, gbrainHome: HOME, estimate };
  const outsideCtx = { path: '/srv/customer-data/store', gbrainHome: HOME, estimate };
  const short = checkSeedDisk({ estimate, free: vol(1_500_000_001) });

  test('short: the first line frees or adds the shortfall, the second names the override, the facts follow', () => {
    const lines = diskRefusalLines(short, ctx);
    expect(lines[0]).toBe(`Free or add 0.60 GB (${(short as { shortfall: number }).shortfall} bytes) on the volume that holds $GBRAIN_HOME/shadow/brain/store, then run the same command again.`);
    expect(lines[1]).toContain('--skip-disk-check');
    expect(lines[1]).toContain('informed override');
    expect(lines[2]).toContain('needs 2.10 GB');
    expect(lines[2]).toContain('has 1.50 GB');
    expect(lines.join('\n')).toContain('row counts: reltuples');
    expect(diskRefusalLines({ status: 'ok', phase: 'admission', skipped: false, required: 1, free: 2 }, ctx)).toEqual([]);
  });

  test('short JSON carries the plan fields and no raw path', () => {
    const o = diskFailureObject(short, ctx)!;
    expect(o).toMatchObject({
      code: 'seed_disk_short', reason: 'insufficient_free_space', required_bytes: 2_090_241_824, free_bytes: 1_500_000_001,
      shortfall_bytes: 2_090_241_824 - 1_500_000_001, path: '$GBRAIN_HOME/shadow/brain/store', phase: 'admission', skip_flag: '--skip-disk-check',
      estimate_source: 'reltuples', embedding_dimensions: 0, reserve_bytes: GIB,
    });
    expect(diskFailureObject({ status: 'ok', phase: 'admission', skipped: false, required: 1, free: 2 }, ctx)).toBeNull();
  });

  test('unknown: one fix per cause, no raw errno text, JSON with a null shortfall', () => {
    const cases: Array<[FreeBytesResult, RegExp]> = [
      [{ ok: false, cause: 'statfs_failed', code: 'EIO' }, /Check that .* exist .*\(EIO\)/],
      [{ ok: false, cause: 'permission_denied', code: 'EACCES' }, /read access .*\(EACCES\)/],
    ];
    for (const [free, fix] of cases) {
      const unknown = checkSeedDisk({ estimate, free });
      expect(diskRefusalLines(unknown, ctx)[0]).toMatch(fix);
      expect(diskRefusalLines(unknown, ctx)[1]).toContain('--skip-disk-check');
      expect(diskFailureObject(unknown, ctx)).toMatchObject({ code: 'seed_disk_unknown', shortfall_bytes: null, free_bytes: null, missing: 'destination_free_space' });
    }
    const timeout = checkSeedDisk({ estimate: estimateSeedBytes({ embeddingDimensions: 0, relations: [], countFailure: { cause: 'count_timeout', relation: 'pages' } }), free: vol(GIB) });
    expect(diskRefusalLines(timeout, ctx)[0]).toContain('query plan');
    expect(diskRefusalLines(timeout, ctx)[0]).toContain('Do not raise a transaction limit');
  });

  test('the runtime floor refusal says no flag skips it and offers no override', () => {
    const lines = diskRefusalLines(checkRuntimeFloor(vol(5)), ctx);
    expect(lines.join('\n')).not.toContain('--skip-disk-check');
    expect(lines[1]).toContain('No flag skips');
    expect(diskFailureObject(checkRuntimeFloor(vol(5)), ctx)).toMatchObject({ code: 'seed_disk_short', reason: 'runtime_floor', skip_flag: null });
  });

  test('no absolute path, home directory or sentinel text reaches the text or the JSON, under the home or outside it', () => {
    const failing = freeBytesFor(secretPath, { statfs: () => { throw errno('EIO'); } });
    const checks = [short, checkSeedDisk({ estimate, free: failing }), checkRuntimeFloor(vol(5)), checkRuntimeFloor(failing)];
    for (const c of [ctx, outsideCtx]) {
      for (const check of checks) {
        const text = `${diskRefusalLines(check, c).join('\n')}\n${JSON.stringify(diskFailureObject(check, c))}`;
        expect(text).not.toContain(SENTINEL);
        expect(text).not.toContain('/home/secretuser');
        expect(text).not.toContain('/srv/customer-data');
        expect(text).not.toMatch(/(^|[\s"'(:])\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]/);
      }
    }
  });
});
