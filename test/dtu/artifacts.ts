/**
 * Repeatable JSON + Markdown run artifact emitter for headless DTU E2E runs.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DtuScenarioOutcome {
  name: string;
  passed: boolean;
  durationMs: number;
  httpCalls: number;
  contractViolations: number;
  keyAssertions: Record<string, string | number | boolean>;
  /** Volatile timing or throughput measurements kept in the artifact but excluded from deterministicDigest. */
  metrics?: Record<string, number>;
  /** Diagnostic error message for failed scenarios, kept in the artifact but excluded from deterministicDigest. */
  error?: string;
}

export interface DtuRunArtifact {
  schemaVersion: 'dtu-artifact/v1';
  surface: string;
  generatedAt: string;
  deterministicDigest: string;
  totals: {
    scenarios: number;
    passed: number;
    failed: number;
    httpCalls: number;
    contractViolations: number;
    totalDurationMs: number;
  };
  scenarios: DtuScenarioOutcome[];
}

const VOLATILE_ASSERTION_KEY_RE = /(?:Ms|Duration|Timestamp|Latency)$/i;

function stableAssertionsForDigest(
  assertions: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(assertions).sort()) {
    if (VOLATILE_ASSERTION_KEY_RE.test(key)) continue;
    out[key] = assertions[key]!;
  }
  return out;
}

/**
 * Run one DTU scenario, recording its outcome in `outcomes` on both success and
 * failure (before rethrowing so the test runner still fails the test).
 */
export async function runDtuScenario(
  outcomes: DtuScenarioOutcome[],
  name: string,
  fn: () =>
    | Promise<Omit<DtuScenarioOutcome, 'name' | 'passed' | 'durationMs'>>
    | Omit<DtuScenarioOutcome, 'name' | 'passed' | 'durationMs'>,
  onFailureStats?: () => { httpCalls: number; contractViolations: number },
): Promise<void> {
  const t0 = Date.now();
  try {
    const detail = await fn();
    outcomes.push({
      name,
      passed: true,
      durationMs: Date.now() - t0,
      ...detail,
    });
  } catch (err) {
    const stats = onFailureStats ? onFailureStats() : { httpCalls: 0, contractViolations: 0 };
    const message = err instanceof Error ? err.message : String(err);
    outcomes.push({
      name,
      passed: false,
      durationMs: Date.now() - t0,
      httpCalls: stats.httpCalls,
      contractViolations: stats.contractViolations,
      keyAssertions: { failed: true },
      error: message.slice(0, 200),
    });
    throw err;
  }
}

export function emitDtuArtifact(
  outDir: string,
  surface: string,
  scenarios: DtuScenarioOutcome[],
): { jsonPath: string; mdPath: string; artifact: DtuRunArtifact } {
  mkdirSync(outDir, { recursive: true });
  const digestPayload = scenarios.map((s) => ({
    name: s.name,
    passed: s.passed,
    contractViolations: s.contractViolations,
    keyAssertions: stableAssertionsForDigest(s.keyAssertions),
  }));
  const deterministicDigest = createHash('sha256')
    .update(JSON.stringify(digestPayload))
    .digest('hex')
    .slice(0, 16);

  const artifact: DtuRunArtifact = {
    schemaVersion: 'dtu-artifact/v1',
    surface,
    generatedAt: new Date().toISOString(),
    deterministicDigest,
    totals: {
      scenarios: scenarios.length,
      passed: scenarios.filter((s) => s.passed).length,
      failed: scenarios.filter((s) => !s.passed).length,
      httpCalls: scenarios.reduce((a, s) => a + s.httpCalls, 0),
      contractViolations: scenarios.reduce((a, s) => a + s.contractViolations, 0),
      totalDurationMs: scenarios.reduce((a, s) => a + s.durationMs, 0),
    },
    scenarios,
  };

  const jsonPath = join(outDir, `${surface}.artifact.json`);
  const mdPath = join(outDir, `${surface}.artifact.md`);
  writeFileSync(jsonPath, JSON.stringify(artifact, null, 2) + '\n', 'utf-8');

  const lines = [
    `# Headless DTU E2E Artifact: ${surface}`,
    '',
    `- **Digest:** \`${artifact.deterministicDigest}\``,
    `- **Result:** ${artifact.totals.passed}/${artifact.totals.scenarios} scenarios passed, ${artifact.totals.httpCalls} real loopback HTTP calls, ${artifact.totals.contractViolations} contract violations`,
    `- **Duration:** ${artifact.totals.totalDurationMs} ms`,
    '',
    '| Scenario | Pass | HTTP Calls | Contract Violations | Duration (ms) | Assertions |',
    '|---|---:|---:|---:|---:|---|',
    ...scenarios.map((s) =>
      `| ${s.name} | ${s.passed ? 'PASS' : 'FAIL'} | ${s.httpCalls} | ${s.contractViolations} | ${s.durationMs} | ${Object.entries(s.keyAssertions).map(([k, v]) => `${k}=${String(v)}`).join(', ')} |`,
    ),
    '',
  ];
  writeFileSync(mdPath, lines.join('\n'), 'utf-8');
  return { jsonPath, mdPath, artifact };
}
