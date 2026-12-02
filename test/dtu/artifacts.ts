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
    keyAssertions: s.keyAssertions,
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
