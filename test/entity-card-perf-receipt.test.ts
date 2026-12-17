import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSide, loadReceiptDir } from '../scripts/ci-executed-counts.ts';
import {
  ENTITY_CARD_PERF_RECEIPT_FILENAME,
  computeAttemptMetrics,
  resolvePerfReceiptDir,
  writeEntityCardPerfReceipt,
  type EntityCardPerfReceipt,
} from './helpers/perf-receipt.ts';

const REPO = join(import.meta.dir, '..');

function sampleReceipt(): EntityCardPerfReceipt {
  const attempt1 = computeAttemptMetrics(1, [
    { cpu: 12.4, wall: 15.1 },
    { cpu: 28.9, wall: 34.2 },
    { cpu: 64.5, wall: 70.0 },
  ]);
  const attempt2 = computeAttemptMetrics(2, [
    { cpu: 10.1, wall: 12.0 },
    { cpu: 22.0, wall: 25.5 },
    { cpu: 41.2, wall: 48.0 },
  ]);
  const attempt3 = computeAttemptMetrics(3, [
    { cpu: 11.2, wall: 13.4 },
    { cpu: 24.5, wall: 28.0 },
    { cpu: 52.3, wall: 55.6 },
  ]);
  return {
    schema_version: 1,
    file: 'test/entity-card-perf.slow.test.ts',
    generated_at: new Date().toISOString(),
    budget_multiplier: 1,
    corpus: { pages: 20_000, links: 100_000, aliases: 30_000, facts: 40_000 },
    gates: {
      entity_recall_ordinary: {
        gate: 'entity_recall_ordinary',
        suite: 'entity verb with referenced_by (entity recall)',
        sample_count: 200,
        passes: 3,
        cpu_p50_ms: 22,
        cpu_p95_ms: 39.5,
        cpu_p99_ms: 41.2,
        wall_p50_ms: 25.5,
        wall_p95_ms: 45,
        wall_p99_ms: 48,
        attempts: [attempt1, attempt2, attempt3],
        threshold_ms: 100,
        passed: true,
      },
      context_pack: {
        gate: 'context_pack',
        suite: 'context_pack p99 latency gate (v0.45.7 ambient recall)',
        sample_count: 34,
        passes: 3,
        cpu_p50_ms: 180,
        cpu_p95_ms: 410,
        cpu_p99_ms: 1050,
        wall_p50_ms: 195,
        wall_p95_ms: 430,
        wall_p99_ms: 1120,
        all_passes_wall_p50_ms: 210,
        all_passes_wall_p95_ms: 480,
        all_passes_wall_p99_ms: 1200,
        attempts: [attempt1, attempt2, attempt3],
        threshold_ms: 1000,
        wall_threshold_ms: 2000,
        ratio_observed: 2.3,
        ratio_ceiling: 4,
        passed: false,
      },
    },
  };
}

describe('entity-card-perf JSON receipt emission', () => {
  test('writes entity-card-perf-p99.json atomically when GBRAIN_TEST_RECEIPT_DIR is set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-perf-receipt-'));
    try {
      const receipt = sampleReceipt();
      const outPath = writeEntityCardPerfReceipt(receipt, { GBRAIN_TEST_RECEIPT_DIR: dir });
      expect(outPath).toBe(join(dir, ENTITY_CARD_PERF_RECEIPT_FILENAME));
      expect(existsSync(outPath!)).toBe(true);
      expect(readdirSync(dir)).toEqual([ENTITY_CARD_PERF_RECEIPT_FILENAME]);

      const parsed = JSON.parse(readFileSync(outPath!, 'utf8')) as EntityCardPerfReceipt;
      expect(parsed.schema_version).toBe(1);
      expect(parsed.file).toBe('test/entity-card-perf.slow.test.ts');
      expect(Object.keys(parsed.gates).sort()).toEqual(['context_pack', 'entity_recall_ordinary']);

      const recall = parsed.gates.entity_recall_ordinary!;
      expect(recall.sample_count).toBe(200);
      expect(recall.threshold_ms).toBe(100);
      expect(recall.passed).toBe(true);
      expect(recall.cpu_p50_ms).toBe(22);
      expect(recall.cpu_p95_ms).toBe(39.5);
      expect(recall.cpu_p99_ms).toBe(41.2);
      expect(recall.attempts).toHaveLength(3);
      expect(recall.attempts.map(a => a.cpu_p99_ms)).toEqual([64.5, 41.2, 52.3]);

      const pack = parsed.gates.context_pack!;
      expect(pack.sample_count).toBe(34);
      expect(pack.threshold_ms).toBe(1000);
      expect(pack.wall_threshold_ms).toBe(2000);
      expect(pack.passed).toBe(false);
      expect(pack.attempts).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('computeAttemptMetrics sorts numerically on unsorted/empty inputs and sequential writes replace atomically', () => {
    const unsorted = computeAttemptMetrics(1, [
      { cpu: 100, wall: 120 },
      { cpu: 9, wall: 12 },
      { cpu: 25, wall: 30 },
    ]);
    expect(unsorted.sample_count).toBe(3);
    expect(unsorted.cpu_p50_ms).toBe(25);
    expect(unsorted.cpu_p99_ms).toBe(100);
    expect(unsorted.wall_p50_ms).toBe(30);
    expect(unsorted.wall_p99_ms).toBe(120);

    const empty = computeAttemptMetrics(2, []);
    expect(empty).toEqual({
      attempt: 2,
      sample_count: 0,
      cpu_p50_ms: 0,
      cpu_p95_ms: 0,
      cpu_p99_ms: 0,
      wall_p50_ms: 0,
      wall_p95_ms: 0,
      wall_p99_ms: 0,
    });

    const dir = mkdtempSync(join(tmpdir(), 'gbrain-perf-overwrite-'));
    try {
      const first = sampleReceipt();
      delete first.gates.context_pack;
      writeEntityCardPerfReceipt(first, { GBRAIN_TEST_RECEIPT_DIR: dir });
      expect(Object.keys(JSON.parse(readFileSync(join(dir, ENTITY_CARD_PERF_RECEIPT_FILENAME), 'utf8')).gates)).toEqual([
        'entity_recall_ordinary',
      ]);

      const second = sampleReceipt();
      writeEntityCardPerfReceipt(second, { GBRAIN_TEST_RECEIPT_DIR: dir });
      expect(readdirSync(dir)).toEqual([ENTITY_CARD_PERF_RECEIPT_FILENAME]);
      expect(
        Object.keys(JSON.parse(readFileSync(join(dir, ENTITY_CARD_PERF_RECEIPT_FILENAME), 'utf8')).gates).sort(),
      ).toEqual(['context_pack', 'entity_recall_ordinary']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('skips cleanly and writes nothing when receipt env vars are unset', () => {
    expect(resolvePerfReceiptDir({})).toBeNull();
    expect(resolvePerfReceiptDir({ GBRAIN_TEST_RECEIPT_DIR: '   ' })).toBeNull();
    expect(writeEntityCardPerfReceipt(sampleReceipt(), {})).toBeNull();
  });

  test('run-with-receipt.sh forwards perf receipt dir without leaking GBRAIN_TEST_RECEIPT_DIR, and loadReceiptDir ignores .json', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-perf-wrapper-'));
    try {
      mkdirSync(join(root, 'scripts/lib'), { recursive: true });
      mkdirSync(join(root, 'test/helpers'), { recursive: true });
      copyFileSync(join(REPO, 'scripts/run-with-receipt.sh'), join(root, 'scripts/run-with-receipt.sh'));
      copyFileSync(join(REPO, 'scripts/lib/test-env.sh'), join(root, 'scripts/lib/test-env.sh'));
      copyFileSync(join(REPO, 'test/helpers/perf-receipt.ts'), join(root, 'test/helpers/perf-receipt.ts'));
      writeFileSync(
        join(root, 'test/perf-probe.test.ts'),
        `import { expect, test } from 'bun:test';
import { computeAttemptMetrics, writeEntityCardPerfReceipt } from './helpers/perf-receipt.ts';

test('writes perf json receipt while keeping GBRAIN_TEST_RECEIPT_DIR hidden', () => {
  expect(process.env.GBRAIN_TEST_RECEIPT_DIR).toBeUndefined();
  expect(process.env.GBRAIN_TEST_RECEIPT_LANE).toBeUndefined();
  const written = writeEntityCardPerfReceipt({
    schema_version: 1,
    file: 'test/entity-card-perf.slow.test.ts',
    generated_at: new Date().toISOString(),
    budget_multiplier: 1,
    corpus: { pages: 1, links: 1, aliases: 1, facts: 1 },
    gates: {
      entity_recall_ordinary: {
        gate: 'entity_recall_ordinary',
        suite: 'entity verb with referenced_by (entity recall)',
        sample_count: 1,
        passes: 3,
        cpu_p50_ms: 1,
        cpu_p95_ms: 1,
        cpu_p99_ms: 1,
        wall_p50_ms: 1,
        wall_p95_ms: 1,
        wall_p99_ms: 1,
        attempts: [
          computeAttemptMetrics(1, [{ cpu: 2, wall: 3 }]),
          computeAttemptMetrics(2, [{ cpu: 1, wall: 2 }]),
          computeAttemptMetrics(3, [{ cpu: 1.5, wall: 2.5 }]),
        ],
        threshold_ms: 100,
        passed: true,
      },
    },
  });
  expect(written).not.toBeNull();
});`,
      );

      const receipts = join(root, 'receipts');
      const r = spawnSync(
        'bash',
        ['scripts/run-with-receipt.sh', 'slow', 'entity-card-perf', '--', 'bun', 'test', '--timeout=60000', 'test/perf-probe.test.ts'],
        { cwd: root, encoding: 'utf8', env: { ...process.env, GBRAIN_NO_SNAPSHOT: '1', GBRAIN_TEST_RECEIPT_DIR: receipts } },
      );
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(readdirSync(receipts).sort()).toEqual([
        ENTITY_CARD_PERF_RECEIPT_FILENAME,
        'slow--entity-card-perf--primary.files',
        'slow--entity-card-perf--primary.junit.xml',
        'slow--entity-card-perf--primary.receipt',
      ]);

      const side = buildSide('local', loadReceiptDir(receipts));
      expect(side.issues).toEqual([]);
      expect([...side.identities.values()].map(i => [i.file, i.status])).toEqual([['test/perf-probe.test.ts', 'pass']]);

      // Nested invocation without GBRAIN_TEST_RECEIPT_DIR must clear any inherited GBRAIN_TEST_PERF_RECEIPT_DIR.
      const nestedReceipts = join(root, 'nested-should-not-exist');
      writeFileSync(
        join(root, 'test/nested-probe.test.ts'),
        `import { expect, test } from 'bun:test';
test('nested wrapper clears inherited perf receipt dir', () => {
  expect(process.env.GBRAIN_TEST_RECEIPT_DIR).toBeUndefined();
  expect(process.env.GBRAIN_TEST_PERF_RECEIPT_DIR).toBeUndefined();
});`,
      );
      const nestedEnv: NodeJS.ProcessEnv = { ...process.env, GBRAIN_NO_SNAPSHOT: '1', GBRAIN_TEST_PERF_RECEIPT_DIR: nestedReceipts };
      delete nestedEnv.GBRAIN_TEST_RECEIPT_DIR;
      const nested = spawnSync(
        'bash',
        ['scripts/run-with-receipt.sh', 'slow', 'nested', '--', 'bun', 'test', '--timeout=60000', 'test/nested-probe.test.ts'],
        { cwd: root, encoding: 'utf8', env: nestedEnv },
      );
      expect(nested.status, nested.stdout + nested.stderr).toBe(0);
      expect(existsSync(nestedReceipts)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('run-slow-tests.sh forwards perf receipt dir without leaking GBRAIN_TEST_RECEIPT_DIR', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-slow-wrapper-'));
    try {
      mkdirSync(join(root, 'scripts/lib'), { recursive: true });
      mkdirSync(join(root, 'test'), { recursive: true });
      copyFileSync(join(REPO, 'scripts/run-slow-tests.sh'), join(root, 'scripts/run-slow-tests.sh'));
      copyFileSync(join(REPO, 'scripts/lib/test-env.sh'), join(root, 'scripts/lib/test-env.sh'));

      const helperPath = join(REPO, 'test/helpers/perf-receipt.ts');
      writeFileSync(
        join(root, 'test/slow-probe.test.ts'),
        `import { expect, test } from 'bun:test';
import { writeEntityCardPerfReceipt } from ${JSON.stringify(helperPath)};
test('slow wrapper perf receipt probe', () => {
  expect(process.env.GBRAIN_TEST_RECEIPT_DIR).toBeUndefined();
  expect(process.env.GBRAIN_TEST_PERF_RECEIPT_DIR).toBeTruthy();
  const written = writeEntityCardPerfReceipt({
    entity_recall_ordinary: {
      best_attempt: 1,
      p50_cpu_ms: 4, p95_cpu_ms: 8, p99_cpu_ms: 11,
      p50_wall_ms: 4.5, p95_wall_ms: 9, p99_wall_ms: 12,
      samples: 200,
      attempts: [{ attempt: 1, p50_cpu_ms: 4, p95_cpu_ms: 8, p99_cpu_ms: 11, p50_wall_ms: 4.5, p95_wall_ms: 9, p99_wall_ms: 12, samples: 200 }],
      threshold_ms: 100, ratio: 0.11, passed: true,
    },
  });
  expect(written).toBeTruthy();
});`,
      );

      const receipts = join(root, 'receipts');
      const run = spawnSync(
        'bash',
        ['scripts/run-slow-tests.sh', 'test/slow-probe.test.ts'],
        { cwd: root, encoding: 'utf8', env: { ...process.env, GBRAIN_NO_SNAPSHOT: '1', GBRAIN_TEST_RECEIPT_DIR: receipts } },
      );
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(existsSync(join(receipts, ENTITY_CARD_PERF_RECEIPT_FILENAME))).toBe(true);

      const nestedReceipts = join(root, 'nested-slow-should-not-exist');
      writeFileSync(
        join(root, 'test/nested-slow-probe.test.ts'),
        `import { expect, test } from 'bun:test';
test('nested slow wrapper clears inherited perf receipt dir', () => {
  expect(process.env.GBRAIN_TEST_RECEIPT_DIR).toBeUndefined();
  expect(process.env.GBRAIN_TEST_PERF_RECEIPT_DIR).toBeUndefined();
});`,
      );
      const nestedEnv: NodeJS.ProcessEnv = { ...process.env, GBRAIN_NO_SNAPSHOT: '1', GBRAIN_TEST_PERF_RECEIPT_DIR: nestedReceipts };
      delete nestedEnv.GBRAIN_TEST_RECEIPT_DIR;
      const nested = spawnSync(
        'bash',
        ['scripts/run-slow-tests.sh', 'test/nested-slow-probe.test.ts'],
        { cwd: root, encoding: 'utf8', env: nestedEnv },
      );
      expect(nested.status, nested.stdout + nested.stderr).toBe(0);
      expect(existsSync(nestedReceipts)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
