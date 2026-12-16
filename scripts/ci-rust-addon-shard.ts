#!/usr/bin/env bun
/**
 * Deterministic LPT sharding and fail-closed manifest verification for
 * .github/workflows/rust-addon-required.yml.
 *
 * Subcommands:
 *   select --pool <dir> --shard <1..K> --total <K> [--weights <json>]
 *     Reads <pool>/order.txt plus <pool>/<id>.{name,file}, verifies that all K
 *     shards form an exact disjoint cover of order.txt, and prints the selected
 *     lane ids (longest-first within the shard) to stdout.
 *
 *   write-manifest --pool <dir> --shard <1..K> --total <K> --assigned <file>
 *     --passed <file> --failed <file> --wall-s <n> --out <json>
 *     Writes a per-shard verification manifest including the canonical
 *     order_sha256 of the full lane table and per-lane measured durations.
 *
 *   verify-manifests --dir <dir> --total <K> [--existing-weights <json>] [--weights-out <json>]
 *     Verifies that all K manifests exist, agree on total_lanes and order_sha256,
 *     had zero failures, passed every assigned lane, and form a pairwise-disjoint
 *     exact cover of 001..total_lanes. Optionally writes updated lane weights.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface LaneEntry {
  id: string;
  name: string;
  file: string;
}

export interface ShardManifest {
  schema_version: 1;
  shard: number;
  total_shards: number;
  total_lanes: number;
  order_sha256: string;
  assigned_ids: string[];
  passed_ids: string[];
  failed_ids: string[];
  lane_durations_ms: Record<string, number>;
  wall_s: number;
}

export interface PartitionResult {
  buckets: LaneEntry[][];
  loads: number[];
  orderSha256: string;
}

export function computeOrderSha256(entries: LaneEntry[]): string {
  const hash = createHash('sha256');
  for (const e of entries) hash.update(`${e.id}\t${e.name}\t${e.file}\n`);
  return hash.digest('hex');
}

export function readPoolEntries(poolDir: string): LaneEntry[] {
  const orderPath = join(poolDir, 'order.txt');
  const ids = readFileSync(orderPath, 'utf8')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) throw new Error('order.txt is empty');
  const seen = new Set<string>();
  const entries: LaneEntry[] = [];
  for (const id of ids) {
    if (seen.has(id)) throw new Error(`duplicate lane id ${id} in order.txt`);
    seen.add(id);
    const name = readFileSync(join(poolDir, `${id}.name`), 'utf8').trim();
    const file = readFileSync(join(poolDir, `${id}.file`), 'utf8').trim();
    if (!name || !file) throw new Error(`lane ${id} is missing name or file`);
    entries.push({ id, name, file });
  }
  return entries;
}

export function loadWeightsJson(weightsPath?: string): Record<string, number> {
  if (!weightsPath || !existsSync(weightsPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(weightsPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function partitionLanes(
  entries: LaneEntry[],
  totalShards: number,
  weights: Record<string, number> = {},
  fileSizeFn: (file: string) => number = (file) => {
    try {
      return statSync(file).size;
    } catch {
      return 1000;
    }
  },
): PartitionResult {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new Error(`invalid totalShards: ${totalShards}`);
  }
  if (entries.length === 0) throw new Error('cannot partition zero lanes');
  const weighted = entries.map((entry) => {
    const cached = weights[entry.name];
    const w = typeof cached === 'number' && Number.isFinite(cached) && cached > 0
      ? cached
      : Math.max(1000, fileSizeFn(entry.file));
    return { entry, w };
  });
  // Deterministic LPT order: heaviest first, tie-broken by lane id.
  weighted.sort((a, b) => b.w - a.w || a.entry.id.localeCompare(b.entry.id));

  const buckets: LaneEntry[][] = Array.from({ length: totalShards }, () => []);
  const loads: number[] = Array(totalShards).fill(0);
  for (const item of weighted) {
    let minIdx = 0;
    for (let i = 1; i < totalShards; i++) {
      if (loads[i]! < loads[minIdx]!) minIdx = i;
    }
    buckets[minIdx]!.push(item.entry);
    loads[minIdx]! += item.w;
  }
  // Verify exact disjoint cover before returning.
  const covered = new Set<string>();
  for (const b of buckets) {
    for (const e of b) {
      if (covered.has(e.id)) throw new Error(`internal partition error: duplicate ${e.id}`);
      covered.add(e.id);
    }
  }
  if (covered.size !== entries.length) {
    throw new Error(`internal partition error: covered ${covered.size} of ${entries.length}`);
  }
  return { buckets, loads, orderSha256: computeOrderSha256(entries) };
}

export function verifyManifests(
  manifests: ShardManifest[],
  expectedTotalShards: number,
): {
  ok: boolean;
  reason?: string;
  totalLanes: number;
  orderSha256: string;
  maxWallS: number;
  sumWallS: number;
  mergedDurationsMs: Record<string, number>;
} {
  const fail = (reason: string) => ({
    ok: false,
    reason,
    totalLanes: 0,
    orderSha256: '',
    maxWallS: 0,
    sumWallS: 0,
    mergedDurationsMs: {},
  });
  if (!Number.isInteger(expectedTotalShards) || expectedTotalShards < 1) {
    return fail(`invalid expectedTotalShards: ${expectedTotalShards}`);
  }
  if (manifests.length !== expectedTotalShards) {
    return fail(`expected ${expectedTotalShards} shard manifests, found ${manifests.length}`);
  }
  const byShard = new Map<number, ShardManifest>();
  for (const m of manifests) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return fail('manifest entry is not an object');
    if (m.schema_version !== 1) return fail(`unsupported manifest schema_version ${String(m.schema_version)}`);
    if (m.total_shards !== expectedTotalShards) {
      return fail(`shard ${String(m.shard)} reports total_shards=${String(m.total_shards)}, expected ${expectedTotalShards}`);
    }
    if (!Number.isInteger(m.shard) || m.shard < 1 || m.shard > expectedTotalShards) {
      return fail(`out-of-range shard index ${String(m.shard)}`);
    }
    if (byShard.has(m.shard)) return fail(`duplicate manifest for shard ${m.shard}`);
    byShard.set(m.shard, m);
  }
  for (let s = 1; s <= expectedTotalShards; s++) {
    if (!byShard.has(s)) return fail(`missing manifest for shard ${s} of ${expectedTotalShards}`);
  }

  const first = byShard.get(1)!;
  const totalLanes = first.total_lanes;
  const orderSha256 = first.order_sha256;
  if (!Number.isInteger(totalLanes) || totalLanes <= 0) {
    return fail(`invalid total_lanes ${String(totalLanes)}`);
  }
  if (typeof orderSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(orderSha256)) {
    return fail(`invalid order_sha256 ${String(orderSha256)}`);
  }

  const isStringIdList = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);

  const allPassed = new Set<string>();
  const mergedDurationsMs: Record<string, number> = {};
  let maxWallS = 0;
  let sumWallS = 0;

  for (let s = 1; s <= expectedTotalShards; s++) {
    const m = byShard.get(s)!;
    if (m.total_lanes !== totalLanes) {
      return fail(`shard ${s} reports total_lanes=${String(m.total_lanes)}, shard 1 reports ${totalLanes}`);
    }
    if (typeof m.order_sha256 !== 'string' || m.order_sha256 !== orderSha256) {
      return fail(`shard ${s} order_sha256 (${typeof m.order_sha256 === 'string' ? m.order_sha256.slice(0, 12) : String(m.order_sha256)}) differs from shard 1 (${orderSha256.slice(0, 12)})`);
    }
    if (!Array.isArray(m.failed_ids) || m.failed_ids.length > 0) {
      return fail(`shard ${s} had ${Array.isArray(m.failed_ids) ? m.failed_ids.length : 'invalid'} failed lane(s)`);
    }
    if (!isStringIdList(m.assigned_ids)) return fail(`shard ${s} has invalid assigned_ids`);
    if (!isStringIdList(m.passed_ids)) return fail(`shard ${s} has invalid passed_ids`);
    const assignedSet = new Set(m.assigned_ids);
    const passedSet = new Set(m.passed_ids);
    if (assignedSet.size !== m.assigned_ids.length) return fail(`shard ${s} has duplicate assigned_ids`);
    if (passedSet.size !== m.passed_ids.length) return fail(`shard ${s} has duplicate passed_ids`);
    if (assignedSet.size !== passedSet.size) {
      return fail(`shard ${s} passed ${passedSet.size} of ${assignedSet.size} assigned lanes`);
    }
    for (const id of assignedSet) {
      if (!passedSet.has(id)) return fail(`shard ${s} assigned lane ${id} did not pass`);
      if (allPassed.has(id)) return fail(`lane ${id} was executed by more than one shard`);
      allPassed.add(id);
    }
    const wall = Number.isFinite(m.wall_s) && m.wall_s >= 0 ? m.wall_s : 0;
    maxWallS = Math.max(maxWallS, wall);
    sumWallS += wall;
    if (m.lane_durations_ms && typeof m.lane_durations_ms === 'object' && !Array.isArray(m.lane_durations_ms)) {
      for (const [laneName, ms] of Object.entries(m.lane_durations_ms)) {
        if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
          mergedDurationsMs[laneName] = Math.round(ms);
        }
      }
    }
  }

  if (allPassed.size !== totalLanes) {
    return fail(`union of passed lanes has ${allPassed.size} entries, expected ${totalLanes}`);
  }
  for (let i = 1; i <= totalLanes; i++) {
    const expectedId = String(i).padStart(3, '0');
    if (!allPassed.has(expectedId)) {
      return fail(`lane id ${expectedId} missing from shard union`);
    }
  }

  return { ok: true, totalLanes, orderSha256, maxWallS, sumWallS, mergedDurationsMs };
}

export function mergeWeights(
  existing: Record<string, number>,
  measured: Record<string, number>,
): Record<string, number> {
  // Keep only lanes present in the current run (automatic pruning of deleted lanes).
  const out: Record<string, number> = {};
  for (const name of Object.keys(measured).sort()) {
    const cur = measured[name]!;
    const prev = existing[name];
    // Smooth with 0.5/0.5 EWMA so a single noisy run doesn't thrash shard balance.
    out[name] = typeof prev === 'number' && Number.isFinite(prev) && prev > 0
      ? Math.round(prev * 0.5 + cur * 0.5)
      : Math.round(cur);
  }
  return out;
}

function readIdList(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) throw new Error(`unexpected argument ${arg}`);
    const val = argv[++i];
    if (val === undefined) throw new Error(`flag ${arg} requires a value`);
    out[arg.slice(2)] = val;
  }
  return out;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  if (cmd === 'select') {
    const pool = flags.pool;
    const shard = Number(flags.shard);
    const total = Number(flags.total);
    if (!pool || !Number.isInteger(shard) || !Number.isInteger(total) || shard < 1 || shard > total) {
      console.error('usage: ci-rust-addon-shard.ts select --pool <dir> --shard <1..K> --total <K> [--weights <json>]');
      process.exit(2);
    }
    const entries = readPoolEntries(pool);
    const weights = loadWeightsJson(flags.weights);
    const { buckets } = partitionLanes(entries, total, weights);
    const mine = buckets[shard - 1]!;
    if (entries.length >= total && mine.length === 0) {
      console.error(`shard ${shard}/${total} received 0 lanes out of ${entries.length}`);
      process.exit(1);
    }
    for (const e of mine) console.log(e.id);
  } else if (cmd === 'write-manifest') {
    const pool = flags.pool;
    const shard = Number(flags.shard);
    const total = Number(flags.total);
    const outPath = flags.out;
    if (!pool || !outPath || !flags.assigned || !flags.passed || !flags.failed || !Number.isInteger(shard) || !Number.isInteger(total) || total < 1 || shard < 1 || shard > total) {
      console.error('usage: ci-rust-addon-shard.ts write-manifest --pool <dir> --shard <1..K> --total <K> --assigned <file> --passed <file> --failed <file> --wall-s <n> --out <json>');
      process.exit(2);
    }
    const entries = readPoolEntries(pool);
    const assigned = readIdList(flags.assigned!);
    const passed = readIdList(flags.passed!);
    const failed = readIdList(flags.failed!);
    const laneDurationsMs: Record<string, number> = {};
    for (const id of passed) {
      const name = readFileSync(join(pool, `${id}.name`), 'utf8').trim();
      const rcPath = join(pool, `${id}.rc`);
      if (existsSync(rcPath)) {
        const parts = readFileSync(rcPath, 'utf8').trim().split(/\s+/);
        const secs = Number(parts[1]);
        if (Number.isFinite(secs) && secs >= 0) laneDurationsMs[name] = Math.max(500, Math.round(secs * 1000));
      }
    }
    const manifest: ShardManifest = {
      schema_version: 1,
      shard,
      total_shards: total,
      total_lanes: entries.length,
      order_sha256: computeOrderSha256(entries),
      assigned_ids: assigned,
      passed_ids: passed,
      failed_ids: failed,
      lane_durations_ms: laneDurationsMs,
      wall_s: Number(flags['wall-s'] ?? 0),
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`wrote shard ${shard}/${total} manifest (${passed.length}/${assigned.length} passed, ${failed.length} failed, order_sha256=${manifest.order_sha256.slice(0, 12)})`);
  } else if (cmd === 'verify-manifests') {
    const dir = flags.dir;
    const total = Number(flags.total);
    if (!dir || !Number.isInteger(total) || total < 1) {
      console.error('usage: ci-rust-addon-shard.ts verify-manifests --dir <dir> --total <K> [--existing-weights <json>] [--weights-out <json>]');
      process.exit(2);
    }
    const files: string[] = [];
    const walk = (d: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && /^rust-addon-shard-\d+\.json$/.test(entry.name)) files.push(full);
      }
    };
    if (existsSync(dir)) walk(dir);
    files.sort();
    const manifests: ShardManifest[] = [];
    for (const f of files) {
      try {
        manifests.push(JSON.parse(readFileSync(f, 'utf8')) as ShardManifest);
      } catch (err) {
        console.error(`::error::RUST_ADDON_SHARDS verification failed: invalid JSON in ${f}: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    }
    const verdict = verifyManifests(manifests, total);
    if (!verdict.ok) {
      console.error(`::error::RUST_ADDON_SHARDS verification failed: ${verdict.reason}`);
      process.exit(1);
    }
    if (flags['weights-out']) {
      const existing = loadWeightsJson(flags['existing-weights']);
      const merged = mergeWeights(existing, verdict.mergedDurationsMs);
      mkdirSync(dirname(flags['weights-out']), { recursive: true });
      writeFileSync(flags['weights-out'], JSON.stringify(merged, null, 2) + '\n');
    }
    console.log(`RUST_ADDON_SHARDS: verified shards=${total}/${total} lanes=${verdict.totalLanes}/${verdict.totalLanes} passed=${verdict.totalLanes} failed=0 order_sha256=${verdict.orderSha256.slice(0, 12)} max_shard_wall_s=${verdict.maxWallS} sum_shard_wall_s=${verdict.sumWallS}`);
  } else {
    console.error(`unknown subcommand: ${cmd ?? '<none>'}`);
    process.exit(2);
  }
}
