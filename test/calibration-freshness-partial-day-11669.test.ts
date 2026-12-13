/**
 * #11669: calibration_freshness floored the age to whole days before the
 * seven-day test, so a profile 180 hours old (7.5 days) still graded fresh.
 */
import { describe, test, expect } from 'bun:test';
import { checkCalibrationFreshness } from '../src/commands/doctor/checks/calibration.ts';
import type { BrainEngine } from '../src/core/engine.ts';

function engineWithProfileAt(generatedAt: Date): BrainEngine {
  return {
    kind: 'pglite',
    async getConfig() { return null; },
    async executeRaw<T>(sql: string): Promise<T[]> {
      if (sql.includes('MAX(generated_at)')) return [{ generated_at: generatedAt } as unknown as T];
      return [] as T[];
    },
  } as unknown as BrainEngine;
}

const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000);

describe('calibration_freshness compares the exact age with the seven-day limit (#11669)', () => {
  test('a profile 180 hours old warns', async () => {
    const out = await checkCalibrationFreshness(engineWithProfileAt(hoursAgo(180)));
    expect(out.status).toBe('warn');
    expect(out.message).toContain('stale at >7d');
  });

  test('a profile 166 hours old stays fresh', async () => {
    const out = await checkCalibrationFreshness(engineWithProfileAt(hoursAgo(166)));
    expect(out.status).toBe('ok');
  });
});
