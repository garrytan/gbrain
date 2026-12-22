import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  computeOrderSha256,
  loadWeightsJson,
  mergeWeights,
  partitionLanes,
  readPoolEntries,
  verifyManifests,
  type LaneEntry,
  type ShardManifest,
} from '../../scripts/ci-rust-addon-shard.ts';

const REPO = join(import.meta.dir, '../..');
const SCRIPT = join(REPO, 'scripts/ci-rust-addon-shard.ts');

function makeEntries(n: number): LaneEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    id: String(i + 1).padStart(3, '0'),
    name: `lane-${i + 1}`,
    file: `test/lane-${i + 1}.test.ts`,
  }));
}

describe('scripts/ci-rust-addon-shard.ts', () => {
  test('4-way LPT partition covers 314 lanes exactly with zero drops or duplicates', () => {
    const entries = makeEntries(314);
    const weights: Record<string, number> = { 'lane-1': 279000 };
    for (let i = 2; i <= 314; i++) weights[`lane-${i}`] = ((i % 15) + 1) * 1000;
    const { buckets, loads } = partitionLanes(entries, 4, weights);
    expect(buckets).toHaveLength(4);
    expect(buckets.flat().map(e => e.id).sort()).toEqual(entries.map(e => e.id).sort());
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(2000);
    const shardWithHeavy = buckets.find(b => b.some(e => e.id === '001'))!;
    expect(shardWithHeavy[0]!.id).toBe('001');
  });

  test('cold fallback without weights deterministically partitions by file size', () => {
    const entries = makeEntries(40);
    const sizeOf = (f: string) => Number(/lane-(\d+)/.exec(f)![1]) * 500;
    const a = partitionLanes(entries, 4, {}, sizeOf);
    const b = partitionLanes(entries, 4, {}, sizeOf);
    expect(a.buckets.map(bk => bk.map(e => e.id))).toEqual(b.buckets.map(bk => bk.map(e => e.id)));
    expect(a.buckets.flat()).toHaveLength(40);
  });

  test('loadWeightsJson falls back safely on missing, corrupt, non-object, or invalid entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-shard-weights-'));
    try {
      expect(loadWeightsJson(undefined)).toEqual({});
      expect(loadWeightsJson(join(dir, 'missing.json'))).toEqual({});
      const badJson = join(dir, 'bad.json');
      writeFileSync(badJson, '{not-json');
      expect(loadWeightsJson(badJson)).toEqual({});
      const arrJson = join(dir, 'arr.json');
      writeFileSync(arrJson, '[1, 2, 3]');
      expect(loadWeightsJson(arrJson)).toEqual({});
      const mixedJson = join(dir, 'mixed.json');
      writeFileSync(mixedJson, JSON.stringify({ ok: 1200, zero: 0, neg: -5, str: '100', nul: null }));
      expect(loadWeightsJson(mixedJson)).toEqual({ ok: 1200 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('readPoolEntries and partitionLanes reject empty, duplicate, missing-field, or invalid-shard inputs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-shard-pool-err-'));
    try {
      const emptyPool = join(dir, 'empty');
      mkdirSync(emptyPool);
      writeFileSync(join(emptyPool, 'order.txt'), '\n');
      expect(() => readPoolEntries(emptyPool)).toThrow('order.txt is empty');

      const dupPool = join(dir, 'dup');
      mkdirSync(dupPool);
      writeFileSync(join(dupPool, 'order.txt'), '001\n001\n');
      writeFileSync(join(dupPool, '001.name'), 'a\n');
      writeFileSync(join(dupPool, '001.file'), 'test/a.test.ts\n');
      expect(() => readPoolEntries(dupPool)).toThrow('duplicate lane id 001');

      const blankPool = join(dir, 'blank');
      mkdirSync(blankPool);
      writeFileSync(join(blankPool, 'order.txt'), '001\n');
      writeFileSync(join(blankPool, '001.name'), '\n');
      writeFileSync(join(blankPool, '001.file'), 'test/a.test.ts\n');
      expect(() => readPoolEntries(blankPool)).toThrow('missing name or file');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(() => partitionLanes([], 4)).toThrow('cannot partition zero lanes');
    expect(() => partitionLanes(makeEntries(4), 0)).toThrow('invalid totalShards');
    expect(() => partitionLanes(makeEntries(4), 1.5)).toThrow('invalid totalShards');
  });

  test('verifyManifests accepts exact 4/4 disjoint cover and rejects missing, duplicate, failed, mismatched, gapped, or malformed manifests without throwing', () => {
    const entries = makeEntries(12);
    const orderSha256 = computeOrderSha256(entries);
    const { buckets } = partitionLanes(entries, 4, {}, () => 1000);
    const mk = (): ShardManifest[] =>
      buckets.map((b, idx) => ({
        schema_version: 1,
        shard: idx + 1,
        total_shards: 4,
        total_lanes: 12,
        order_sha256: orderSha256,
        assigned_ids: b.map(e => e.id),
        passed_ids: b.map(e => e.id),
        failed_ids: [],
        lane_durations_ms: Object.fromEntries(b.map(e => [e.name, 2000])),
        wall_s: 10 + idx,
      }));

    const ok = verifyManifests(mk(), 4);
    expect(ok.ok).toBe(true);
    expect(ok.totalLanes).toBe(12);
    expect(ok.maxWallS).toBe(13);

    expect(verifyManifests(mk().slice(0, 3), 4).ok).toBe(false);

    const div = mk();
    div[2]!.order_sha256 = '0'.repeat(64);
    expect(verifyManifests(div, 4).ok).toBe(false);

    const failed = mk();
    failed[1]!.failed_ids = [failed[1]!.assigned_ids[0]!];
    expect(verifyManifests(failed, 4).ok).toBe(false);

    const drop = mk();
    drop[0]!.passed_ids.pop();
    expect(verifyManifests(drop, 4).ok).toBe(false);

    const dup = mk();
    const stolen = dup[1]!.assigned_ids[0]!;
    dup[0]!.assigned_ids.push(stolen);
    dup[0]!.passed_ids.push(stolen);
    expect(verifyManifests(dup, 4).ok).toBe(false);

    const gapped = mk();
    gapped[0]!.assigned_ids[0] = '999';
    gapped[0]!.passed_ids[0] = '999';
    expect(verifyManifests(gapped, 4).ok).toBe(false);

    // Malformed shapes must return { ok: false }, never throw TypeError.
    expect(verifyManifests([null as unknown as ShardManifest], 1).ok).toBe(false);
    const badOrder = mk();
    (badOrder[1] as unknown as Record<string, unknown>).order_sha256 = null;
    expect(verifyManifests(badOrder, 4).ok).toBe(false);
    const badAssigned = mk();
    (badAssigned[0] as unknown as Record<string, unknown>).assigned_ids = '001';
    expect(verifyManifests(badAssigned, 4).ok).toBe(false);
    const badPassedElem = mk();
    (badPassedElem[0] as unknown as Record<string, unknown>).passed_ids = [123];
    expect(verifyManifests(badPassedElem, 4).ok).toBe(false);

    // 1000 lanes match bash printf '%03d' ('001'..'999', '1000').
    const thousand = makeEntries(1000);
    const tSha = computeOrderSha256(thousand);
    const { buckets: tBuckets } = partitionLanes(thousand, 4, {}, () => 1000);
    const tManifests: ShardManifest[] = tBuckets.map((b, idx) => ({
      schema_version: 1,
      shard: idx + 1,
      total_shards: 4,
      total_lanes: 1000,
      order_sha256: tSha,
      assigned_ids: b.map(e => e.id),
      passed_ids: b.map(e => e.id),
      failed_ids: [],
      lane_durations_ms: {},
      wall_s: 5,
    }));
    expect(verifyManifests(tManifests, 4).ok).toBe(true);
  });

  test('mergeWeights smooths retained lanes and prunes deleted lanes', () => {
    expect(mergeWeights({ kept: 10000, deleted: 5000 }, { kept: 14000, added: 3000 })).toEqual({
      added: 3000,
      kept: 12000,
    });
  });

  test('CLI select -> write-manifest -> verify-manifests round-trips end to end and exits non-zero on invalid inputs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-shard-cli-'));
    try {
      const pool = join(dir, 'pool');
      const manifests = join(dir, 'manifests');
      const weightsOut = join(dir, 'weights.json');
      mkdirSync(pool, { recursive: true });
      mkdirSync(manifests, { recursive: true });
      const ids: string[] = [];
      for (let i = 1; i <= 10; i++) {
        const id = String(i).padStart(3, '0');
        ids.push(id);
        writeFileSync(join(pool, `${id}.name`), `lane-${i}\n`);
        writeFileSync(join(pool, `${id}.file`), `test/f${i}.test.ts\n`);
        writeFileSync(join(pool, `${id}.rc`), `0 ${i}\n`);
      }
      writeFileSync(join(pool, 'order.txt'), ids.join('\n') + '\n');
      for (let s = 1; s <= 4; s++) {
        const sel = spawnSync(process.execPath, [SCRIPT, 'select', '--pool', pool, '--shard', String(s), '--total', '4'], { encoding: 'utf8' });
        expect(sel.status, sel.stderr).toBe(0);
        const assignedPath = join(dir, `assigned-${s}.txt`);
        const failedPath = join(dir, `failed-${s}.txt`);
        writeFileSync(assignedPath, sel.stdout);
        writeFileSync(failedPath, '');
        const wm = spawnSync(
          process.execPath,
          [SCRIPT, 'write-manifest', '--pool', pool, '--shard', String(s), '--total', '4', '--assigned', assignedPath, '--passed', assignedPath, '--failed', failedPath, '--wall-s', String(10 + s), '--out', join(manifests, `rust-addon-shard-${s}.json`)],
          { encoding: 'utf8' },
        );
        expect(wm.status, wm.stderr).toBe(0);
      }
      const ver = spawnSync(process.execPath, [SCRIPT, 'verify-manifests', '--dir', manifests, '--total', '4', '--weights-out', weightsOut], { encoding: 'utf8' });
      expect(ver.status, ver.stderr).toBe(0);
      expect(ver.stdout).toContain('RUST_ADDON_SHARDS: verified shards=4/4 lanes=10/10 passed=10 failed=0');
      expect(existsSync(weightsOut)).toBe(true);
      const saved = JSON.parse(readFileSync(weightsOut, 'utf8')) as Record<string, number>;
      expect(Object.keys(saved)).toHaveLength(10);

      // Corrupt manifest exits 1 cleanly with ::error::.
      writeFileSync(join(manifests, 'rust-addon-shard-4.json'), '{broken');
      const badVer = spawnSync(process.execPath, [SCRIPT, 'verify-manifests', '--dir', manifests, '--total', '4'], { encoding: 'utf8' });
      expect(badVer.status).toBe(1);
      expect(badVer.stderr).toContain('::error::');

      // Invalid write-manifest shard bounds or missing required paths exit 2.
      const badShard = spawnSync(process.execPath, [SCRIPT, 'write-manifest', '--pool', pool, '--shard', '5', '--total', '4', '--assigned', join(dir, 'assigned-1.txt'), '--passed', join(dir, 'assigned-1.txt'), '--failed', join(dir, 'failed-1.txt'), '--out', join(dir, 'x.json')], { encoding: 'utf8' });
      expect(badShard.status).toBe(2);

      // Unknown subcommand exits 2.
      const badCmd = spawnSync(process.execPath, [SCRIPT, 'bogus'], { encoding: 'utf8' });
      expect(badCmd.status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
