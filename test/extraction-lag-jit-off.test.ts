/**
 * #11243: diagnostic extraction-lag census queries (`readExtractionLag` / `readLagRow`
 * and `heldExtractionReport`) must disable Postgres LLVM JIT compilation (`jitOff: true`)
 * so large brains (~65k pages) do not burn >50% of the statement budget in JIT compile.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { heldExtractionReport, readExtractionLag } from '../src/core/extraction-lag.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { deadlineBoundEngine, withStatementDeadline } from '../src/core/statement-deadline.ts';
import { readExtractionLagCounts as memberReadExtractionLagCounts } from '../src/core/engine-sql/entity-reads.ts';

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
      readManagedModeRows: async () => [{ enabled: false }],
      readMentionLastPass: async () => null,
      listAllSources: async () => [],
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
      readExtractionLagCounts: (q: { sourceId?: string; versionTs: string; attendance: boolean; held: boolean; guests: boolean; wantedProducers?: string[]; timeoutMs?: number }) =>
        memberReadExtractionLagCounts({ executeRaw: engine.executeRaw.bind(engine) } as never, q),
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
      readManagedModeRows: async () => [{ enabled: false }],
      readMentionLastPass: async () => null,
      listAllSources: async () => [],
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
      readExtractionLagCounts: (q: { sourceId?: string; versionTs: string; attendance: boolean; held: boolean; guests: boolean; wantedProducers?: string[]; timeoutMs?: number }) =>
        memberReadExtractionLagCounts({ executeRaw: raw.executeRaw.bind(raw) } as never, q),
    } as unknown as BrainEngine;

    const bound = deadlineBoundEngine(raw);
    const now = Date.now();
    await withStatementDeadline({ startedAt: now, deadlineAt: now + 60_000, expired: false }, () =>
      readExtractionLag(bound, { deadlineAt: now + 60_000 }),
    );

    expect(seenJitOff).toEqual([true, true]);
  });

  test('PostgresEngine.executeRaw with timeoutMs and jitOff pipelines SET LOCAL jit = off directly without an unbounded needsJitOff pool probe', async () => {
    const poolQueries: string[] = [];
    const reservedQueries: string[] = [];
    const fakeReserved = {
      unsafe: (sql: string) => {
        reservedQueries.push(sql);
        const rows = sql.includes('SELECT 1') ? [{ ok: 1 }] : [];
        return {
          simple: () => ({ execute: () => Promise.resolve(rows) }),
          execute: () => Promise.resolve(rows),
        };
      },
      release: () => {},
      discard: () => {},
    };
    const fakePool = {
      unsafe: (sql: string) => {
        poolQueries.push(sql);
        return Promise.resolve([{ jit: 'on' }]);
      },
      reserve: async () => fakeReserved,
    };

    const pg = new PostgresEngine();
    (pg as unknown as { _sql: unknown; _pageTransaction: boolean })._sql = fakePool;
    (pg as unknown as { _pageTransaction: boolean })._pageTransaction = false;

    const rows = await pg.executeRaw<{ ok: number }>('SELECT 1', [], { timeoutMs: 5_000, jitOff: true });
    expect(rows).toEqual([{ ok: 1 }]);
    expect(poolQueries).toEqual([]);
    expect(reservedQueries[0]).toContain('SET LOCAL jit = off');
    expect(reservedQueries[0]).toContain('SET LOCAL statement_timeout = 5000');
  });
});
