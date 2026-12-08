/**
 * #11243: diagnostic extraction-lag census queries (`readExtractionLag` / `readLagRow`
 * and `heldExtractionReport`) must disable Postgres LLVM JIT compilation (`jitOff: true`)
 * so large brains (~65k pages) do not burn >50% of the statement budget in JIT compile.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { heldExtractionReport, readExtractionLag } from '../src/core/extraction-lag.ts';
import { deadlineBoundEngine, withStatementDeadline } from '../src/core/statement-deadline.ts';

interface RawOpts {
  timeoutMs?: number;
  deadlineAt?: number;
  signal?: AbortSignal;
  jitOff?: boolean;
}

describe('extraction-lag census disables Postgres JIT (#11243)', () => {
  test('readExtractionLag and heldExtractionReport pass jitOff: true alongside timeoutMs', async () => {
    const calls: Array<{ sql: string; opts: RawOpts | undefined }> = [];
    const engine = {
      kind: 'postgres',
      getConfig: async () => null,
      executeRaw: async (sql: string, _params?: unknown[], opts?: RawOpts) => {
        if (/links_extracted/.test(sql)) {
          calls.push({ sql, opts });
          if (/ORDER BY/.test(sql)) {
            return [{ slug: 'notes/a', source_id: 'source-a', code: 'extract_failed' }];
          }
          return [{ total: 100, stale: 12, attendance_blocked: 0, held: 1 }];
        }
        if (/persistence_brain/.test(sql)) return [{ enabled: false }];
        return [];
      },
    } as unknown as BrainEngine;

    const lag = await readExtractionLag(engine);
    expect(lag.total).toBe(100);
    expect(lag.held).toBe(1);

    const held = await heldExtractionReport(engine, 1);
    expect(held.note).toContain('source-a:notes/a');

    expect(calls).toHaveLength(2);
    expect(calls[0]!.opts?.jitOff).toBe(true);
    expect(calls[0]!.opts?.timeoutMs).toBe(10_000);
    expect(calls[1]!.opts?.jitOff).toBe(true);
    expect(calls[1]!.opts?.timeoutMs).toBe(10_000);
  });

  test('jitOff: true survives deadlineBoundEngine wrapper and schema-fallback retry', async () => {
    const seenJitOff: Array<boolean | undefined> = [];
    let attempt = 0;
    const raw = {
      kind: 'postgres',
      getConfig: async () => null,
      executeRaw: async (sql: string, _params?: unknown[], opts?: RawOpts) => {
        if (/links_extracted/.test(sql)) {
          seenJitOff.push(opts?.jitOff);
          attempt += 1;
          if (attempt === 1) {
            throw Object.assign(new Error('column "links_extract_failure" does not exist'), { code: '42703' });
          }
          return [{ total: 50, stale: 5, attendance_blocked: 0, held: 0 }];
        }
        if (/persistence_brain/.test(sql)) return [{ enabled: false }];
        return [];
      },
    } as unknown as BrainEngine;

    const bound = deadlineBoundEngine(raw);
    const now = Date.now();
    await withStatementDeadline({ startedAt: now, deadlineAt: now + 60_000, expired: false }, () =>
      readExtractionLag(bound, { deadlineAt: now + 60_000 }),
    );

    expect(seenJitOff).toEqual([true, true]);
  });
});
