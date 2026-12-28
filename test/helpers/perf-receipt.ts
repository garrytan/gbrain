import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const ENTITY_CARD_PERF_RECEIPT_FILENAME = 'entity-card-perf-p99.json';

export interface LatencySample {
  cpu: number;
  wall: number;
}

export interface PerfAttemptMetrics {
  attempt: number;
  sample_count: number;
  cpu_p50_ms: number;
  cpu_p95_ms: number;
  cpu_p99_ms: number;
  wall_p50_ms: number;
  wall_p95_ms: number;
  wall_p99_ms: number;
}

export interface PerfGateReceipt {
  gate: string;
  suite: string;
  sample_count: number;
  passes: number;
  cpu_p50_ms: number;
  cpu_p95_ms: number;
  cpu_p99_ms: number;
  wall_p50_ms: number;
  wall_p95_ms: number;
  wall_p99_ms: number;
  all_passes_wall_p50_ms?: number;
  all_passes_wall_p95_ms?: number;
  all_passes_wall_p99_ms?: number;
  attempts: PerfAttemptMetrics[];
  threshold_ms: number;
  wall_threshold_ms?: number;
  p99_threshold_ms?: number;
  ratio_observed?: number;
  ratio_ceiling?: number;
  median_ratio_observed?: number;
  median_ratio_ceiling?: number;
  p99_ratio_observed?: number;
  p99_ratio_ceiling?: number;
  wall_ratio_observed?: number;
  wall_ratio_ceiling?: number;
  passed: boolean;
}

export interface EntityCardPerfReceipt {
  schema_version: 1;
  file: 'test/entity-card-perf.slow.test.ts';
  generated_at: string;
  budget_multiplier: number;
  corpus: {
    pages: number;
    links: number;
    aliases: number;
    facts: number;
  };
  gates: Record<string, PerfGateReceipt>;
}

export function roundMs(value: number): number {
  return Number(value.toFixed(3));
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

export function computeAttemptMetrics(
  attempt: number,
  runs: readonly LatencySample[],
): PerfAttemptMetrics {
  const cpus = runs.map(r => r.cpu).sort((a, b) => a - b);
  const walls = runs.map(r => r.wall).sort((a, b) => a - b);
  return {
    attempt,
    sample_count: runs.length,
    cpu_p50_ms: roundMs(percentile(cpus, 50)),
    cpu_p95_ms: roundMs(percentile(cpus, 95)),
    cpu_p99_ms: roundMs(percentile(cpus, 99)),
    wall_p50_ms: roundMs(percentile(walls, 50)),
    wall_p95_ms: roundMs(percentile(walls, 95)),
    wall_p99_ms: roundMs(percentile(walls, 99)),
  };
}

/**
 * Resolve the perf-receipt output directory.
 * Direct invocations pass GBRAIN_TEST_RECEIPT_DIR; invocations wrapped by
 * scripts/run-with-receipt.sh unset GBRAIN_TEST_RECEIPT_DIR to protect nested
 * runners and forward the directory via GBRAIN_TEST_PERF_RECEIPT_DIR.
 */
export function resolvePerfReceiptDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const raw = env.GBRAIN_TEST_RECEIPT_DIR?.trim() || env.GBRAIN_TEST_PERF_RECEIPT_DIR?.trim() || '';
  return raw.length > 0 ? raw : null;
}

/**
 * Atomically write `<dir>/entity-card-perf-p99.json` when a receipt directory
 * is configured; returns the written path, or `null` when skipped cleanly.
 */
export function writeEntityCardPerfReceipt(
  receipt: EntityCardPerfReceipt,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const dir = resolvePerfReceiptDir(env);
  if (!dir) return null;
  mkdirSync(dir, { recursive: true });
  const target = join(dir, ENTITY_CARD_PERF_RECEIPT_FILENAME);
  const tmp = join(dir, `.${ENTITY_CARD_PERF_RECEIPT_FILENAME}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
  return target;
}
