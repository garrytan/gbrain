import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { checkLinksExtractionLag } from '../src/commands/doctor/checks/extraction-sync.ts';
import { linksExtractionLagEntry } from '../src/commands/doctor/checks/sync-search.ts';
import { runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { SCAN_REPORT_RESERVE_MS } from '../src/commands/doctor/budget.ts';

interface Call { timeoutMs?: number }

function lagEngine(seen: { census: Call[]; heldRead: Call[] }): BrainEngine {
  return {
    kind: 'postgres',
    getConfig: async () => null,
    executeRaw: async (sql: string, _params?: unknown[], opts?: { timeoutMs?: number }) => {
      if (/SELECT slug, source_id, links_extract_failure/.test(sql)) {
        seen.heldRead.push({ timeoutMs: opts?.timeoutMs });
        return [{ slug: 'notes/example', source_id: 'default', code: 'parse_error' }];
      }
      if (/links_extracted/.test(sql)) {
        seen.census.push({ timeoutMs: opts?.timeoutMs });
        return [{ total: 500, stale: 0, attendance_blocked: 0, held: 1 }];
      }
      if (/persistence_brain/.test(sql)) return [{ enabled: false }];
      return [];
    },
  } as unknown as BrainEngine;
}

async function onlyLag(engine: BrainEngine, budgetMs: number | null) {
  const now = Date.now();
  return runDoctorRegistry({
    engine,
    fastMode: false,
    connectionFailed: false,
    tier: 'standard',
    only: new Set(['links_extraction_lag']),
    deadline: { startedAt: now, budgetMs, deadlineAt: budgetMs === null ? null : now + budgetMs, explicit: true },
    progress: { heartbeat: () => {}, finish: () => {} },
  } as never, [linksExtractionLagEntry]);
}

describe('links_extraction_lag reads follow the run budget (#11586)', () => {
  test('--budget-ms 0 puts no statement limit of its own on the census or the held-pages read', async () => {
    const seen = { census: [] as Call[], heldRead: [] as Call[] };
    await onlyLag(lagEngine(seen), null);
    expect(seen.census.map((c) => c.timeoutMs)).toEqual([undefined]);
    expect(seen.heldRead.map((c) => c.timeoutMs)).toEqual([undefined]);
  });

  test('a large --budget-ms lifts the held-pages read above 10s', async () => {
    const seen = { census: [] as Call[], heldRead: [] as Call[] };
    await onlyLag(lagEngine(seen), 600_000);
    expect(seen.heldRead).toHaveLength(1);
    expect(seen.heldRead[0].timeoutMs).toBeGreaterThan(10_000);
    expect(seen.heldRead[0].timeoutMs!).toBeLessThanOrEqual(600_000 - SCAN_REPORT_RESERVE_MS + 50);
  });

  test('without a doctor run behind it, both reads keep the 10s default', async () => {
    const seen = { census: [] as Call[], heldRead: [] as Call[] };
    await checkLinksExtractionLag(lagEngine(seen));
    expect(seen.census[0].timeoutMs).toBe(10_000);
    expect(seen.heldRead[0].timeoutMs).toBe(10_000);
  });
});
