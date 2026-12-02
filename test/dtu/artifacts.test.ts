/**
 * Unit tests for DTU artifact recording and digest stability (test/dtu/artifacts.ts).
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { emitDtuArtifact, runDtuScenario, type DtuScenarioOutcome } from './artifacts.ts';

describe('DTU artifact emitter and scenario recorder', () => {
  test('runDtuScenario records failed scenarios in outcomes and totals before rethrowing', async () => {
    const outcomes: DtuScenarioOutcome[] = [];
    await runDtuScenario(outcomes, 'passing-case', () => ({
      httpCalls: 2,
      contractViolations: 0,
      keyAssertions: { ok: true },
    }));

    await expect(
      runDtuScenario(
        outcomes,
        'failing-case',
        () => {
          throw new Error('simulated assertion failure');
        },
        () => ({ httpCalls: 3, contractViolations: 1 }),
      ),
    ).rejects.toThrow('simulated assertion failure');

    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]!.passed).toBe(true);
    expect(outcomes[1]!.passed).toBe(false);
    expect(outcomes[1]!.httpCalls).toBe(3);
    expect(outcomes[1]!.contractViolations).toBe(1);

    const dir = mkdtempSync(join(tmpdir(), 'gbrain-dtu-art-'));
    try {
      const { jsonPath, artifact } = emitDtuArtifact(dir, 'unit-fail-check', outcomes);
      expect(artifact.totals.scenarios).toBe(2);
      expect(artifact.totals.passed).toBe(1);
      expect(artifact.totals.failed).toBe(1);
      const written = JSON.parse(readFileSync(jsonPath, 'utf-8')) as typeof artifact;
      expect(written.totals.failed).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('deterministicDigest ignores elapsed timings and metrics while reflecting stable assertion changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-dtu-digest-'));
    try {
      const runA = emitDtuArtifact(dir, 'digest-a', [
        {
          name: 'retry-case',
          passed: true,
          durationMs: 912,
          httpCalls: 3,
          contractViolations: 0,
          keyAssertions: { ok: true, retries: 2, elapsedMs: 912 },
          metrics: { waitMs: 912 },
        },
      ]);
      const runB = emitDtuArtifact(dir, 'digest-b', [
        {
          name: 'retry-case',
          passed: true,
          durationMs: 1485,
          httpCalls: 3,
          contractViolations: 0,
          keyAssertions: { retries: 2, ok: true, elapsedMs: 1485 },
          metrics: { waitMs: 1485 },
        },
      ]);
      const runC = emitDtuArtifact(dir, 'digest-c', [
        {
          name: 'retry-case',
          passed: true,
          durationMs: 912,
          httpCalls: 3,
          contractViolations: 0,
          keyAssertions: { ok: true, retries: 3 },
        },
      ]);

      expect(runA.artifact.deterministicDigest).toBe(runB.artifact.deterministicDigest);
      expect(runA.artifact.deterministicDigest).not.toBe(runC.artifact.deterministicDigest);
      expect(runB.artifact.scenarios[0]!.metrics).toEqual({ waitMs: 1485 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
