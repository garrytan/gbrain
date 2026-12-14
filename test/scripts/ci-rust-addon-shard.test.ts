import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  computeOrderSha256,
  mergeWeights,
  partitionLanes,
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

  test('verifyManifests accepts exact 4/4 disjoint cover and rejects missing, duplicate, failed, or mismatched-order shards', () => {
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
  });

  test('mergeWeights smooths retained lanes and prunes deleted lanes', () => {
    expect(mergeWeights({ kept: 10000, deleted: 5000 }, { kept: 14000, added: 3000 })).toEqual({
      added: 3000,
      kept: 12000,
    });
  });

  test('CLI select -> write-manifest -> verify-manifests round-trips end to end', () => {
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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
