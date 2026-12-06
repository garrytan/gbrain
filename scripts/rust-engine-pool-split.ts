#!/usr/bin/env bun
/**
 * Split the Rust engine workflow's pool of test lanes across its parallel jobs.
 *
 * .github/workflows/rust-engine.yml (job `addon`) runs the macOS engine tests as two jobs, each a pool of Bun
 * processes over about half of the lanes; Linux runs every lane in one job. Both jobs build the same full lane
 * list (pool/all-order.txt, written by the workflow's lane() helper), then this script keeps the lanes of one
 * part in pool/order.txt, the file the pool reads.
 *
 *   bun scripts/rust-engine-pool-split.ts <pool-dir> <k/n>
 *
 * The split is longest-processing-time first on the lane weights in scripts/rust-engine-pool-weights.tsv: lanes
 * go heaviest first, each to the part with the least weight so far (a tie goes to the lower part). A lane that
 * is not in the table gets DEFAULT_WEIGHT and is still assigned. The result depends only on the lane names and
 * their order, so every job computes the same split, and each lane lands in exactly one part. Within a part the
 * lanes keep the order of the full list (longest first), which is the order xargs starts them in.
 *
 * Exit: 0 split written; 1 bad input (a malformed part or weight table, a lane with no name, a repeated name).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_WEIGHT = 30;

export type Lane = { id: string; name: string };

export function parsePart(part: string): { k: number; n: number } {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(part);
  if (!m || Number(m[1]) > Number(m[2])) throw new Error(`pool part "${part}" is not k/n with 1 <= k <= n`);
  return { k: Number(m[1]), n: Number(m[2]) };
}

export function parseWeights(text: string): Map<string, number> {
  const weights = new Map<string, number>();
  for (const [i, line] of text.split('\n').entries()) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const m = /^([^\t]+)\t([0-9]+)$/.exec(line);
    if (!m) throw new Error(`weight table line ${i + 1} is not "<lane name><TAB><seconds>": ${line}`);
    if (weights.has(m[1]!)) throw new Error(`weight table lists ${m[1]} twice`);
    weights.set(m[1]!, Number(m[2]));
  }
  return weights;
}

/** The part index (0-based) of every lane, in the order of `lanes`. */
export function assignParts(lanes: Lane[], weights: Map<string, number>, n: number): number[] {
  const names = new Set<string>();
  for (const lane of lanes) {
    if (!lane.name) throw new Error(`lane ${lane.id} has no name`);
    if (names.has(lane.name)) throw new Error(`lane name ${lane.name} repeats`);
    names.add(lane.name);
  }
  const weight = (lane: Lane) => weights.get(lane.name) ?? DEFAULT_WEIGHT;
  const heaviestFirst = lanes.map((_, index) => index).sort((a, b) => weight(lanes[b]!) - weight(lanes[a]!) || a - b);
  const load = new Array<number>(n).fill(0);
  const part = new Array<number>(lanes.length).fill(0);
  for (const index of heaviestFirst) {
    let least = 0;
    for (let p = 1; p < n; p++) if (load[p]! < load[least]!) least = p;
    part[index] = least;
    load[least]! += weight(lanes[index]!);
  }
  return part;
}

if (import.meta.main) {
  const [poolDir, partArg] = process.argv.slice(2);
  if (!poolDir || !partArg) {
    console.error('usage: bun scripts/rust-engine-pool-split.ts <pool-dir> <k/n>');
    process.exit(1);
  }
  try {
    const { k, n } = parsePart(partArg);
    const weights = parseWeights(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'rust-engine-pool-weights.tsv'), 'utf8'));
    const ids = readFileSync(join(poolDir, 'all-order.txt'), 'utf8').split('\n').filter(Boolean);
    const lanes = ids.map(id => ({ id, name: readFileSync(join(poolDir, `${id}.name`), 'utf8').replace(/\n$/, '') }));
    const part = assignParts(lanes, weights, n);
    const kept = lanes.filter((_, i) => part[i] === k - 1);
    writeFileSync(join(poolDir, 'order.txt'), kept.map(l => `${l.id}\n`).join(''));
    const sums = new Array<number>(n).fill(0);
    lanes.forEach((l, i) => { sums[part[i]!]! += weights.get(l.name) ?? DEFAULT_WEIGHT; });
    const unknown = lanes.filter(l => !weights.has(l.name)).map(l => l.name);
    console.log(`pool part ${k}/${n}: ${kept.length} of ${lanes.length} lanes, weight ${sums[k - 1]} s (all parts: ${sums.join(' s, ')} s)`);
    if (unknown.length) console.log(`lanes without a weight, counted at ${DEFAULT_WEIGHT} s: ${unknown.join(' ')}`);
  } catch (e) {
    console.error(`::error::${(e as Error).message}`);
    process.exit(1);
  }
}
