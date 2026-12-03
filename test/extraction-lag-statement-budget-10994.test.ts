import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { readExtractionLag } from '../src/core/extraction-lag.ts';
import { withStatementDeadline } from '../src/core/statement-deadline.ts';

/** An engine stub that answers the census with zero rows and records the options each statement carried. */
function recordingEngine(seen: Array<number | undefined>): BrainEngine {
  return {
    kind: 'pglite',
    getConfig: async () => null,
    executeRaw: async (sql: string, _params?: unknown[], opts?: { timeoutMs?: number }) => {
      if (/links_extracted/.test(sql)) seen.push(opts?.timeoutMs);
      return /persistence_brain/.test(sql) ? [{ enabled: false }] : [];
    },
  } as unknown as BrainEngine;
}

async function censusTimeouts(deadlineMs: number | null): Promise<Array<number | undefined>> {
  const seen: Array<number | undefined> = [];
  const engine = recordingEngine(seen);
  const run = () => readExtractionLag(engine).catch(() => undefined);
  const now = Date.now();
  await withStatementDeadline(deadlineMs === null ? null : { startedAt: now, deadlineAt: now + deadlineMs, expired: false }, run);
  return seen;
}

describe('links_extraction_lag statement budget (#10994)', () => {
  test('a larger doctor deadline raises the census statement bound above 10 s', async () => {
    const seen = await censusTimeouts(120_000);
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.max(...seen.map(n => n ?? 0))).toBeGreaterThan(10_000);
  });

  test('a smaller remaining deadline still caps the bound', async () => {
    const seen = await censusTimeouts(3_000);
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.max(...seen.map(n => n ?? 0))).toBeLessThanOrEqual(3_000);
  });

  test('without a deadline the bound stays 10 s', async () => {
    const seen = await censusTimeouts(null);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(n => n === 10_000)).toBe(true);
  });
});
