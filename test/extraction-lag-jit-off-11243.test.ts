import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { heldExtractionReport, readExtractionLag } from '../src/core/extraction-lag.ts';

type Opts = { timeoutMs?: number; jitOff?: boolean } | undefined;

describe('links_extraction_lag census JIT (#11243)', () => {
  test('lag census and held sample run with jit off', async () => {
    const seen: Opts[] = [];
    const engine = {
      kind: 'postgres',
      getConfig: async () => null,
      executeRaw: async (sql: string, _p?: unknown[], opts?: Opts) => {
        if (/links_extracted/.test(sql)) {
          seen.push(opts);
          return [{ total: 10, stale: 0, attendance_blocked: 0, held: 1 }];
        }
        if (/persistence_brain/.test(sql)) return [{ enabled: false }];
        return [];
      },
    } as unknown as BrainEngine;
    await readExtractionLag(engine);
    await heldExtractionReport(engine, 1);
    expect(seen.length).toBe(2);
    expect(seen.map(o => o?.jitOff)).toEqual([true, true]);
  });
});
