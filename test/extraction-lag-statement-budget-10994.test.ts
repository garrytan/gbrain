import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { readExtractionLag } from '../src/core/extraction-lag.ts';
import { checkLinksExtractionLag } from '../src/commands/doctor/checks/extraction-sync.ts';
import { linksExtractionLagEntry } from '../src/commands/doctor/checks/sync-search.ts';
import { runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { SCAN_REPORT_RESERVE_MS } from '../src/commands/doctor/budget.ts';
import { StatementDeadlineError, deadlineBoundEngine, withStatementDeadline } from '../src/core/statement-deadline.ts';
import { readExtractionLagCounts, type ExtractionLagQuery } from '../src/core/engine-sql/entity-reads.ts';

interface RecordedCall {
  timeoutMs?: number;
  deadlineAt?: number;
  hasSignal: boolean;
}

function recordingEngine(
  kind: 'postgres' | 'pglite',
  seen: RecordedCall[],
  onCensus?: (opts?: { timeoutMs?: number; deadlineAt?: number; signal?: AbortSignal }) => Promise<never> | never,
): BrainEngine {
  return {
    kind,
    getConfig: async () => null,
    executeRaw: async (sql: string, _params?: unknown[], opts?: { timeoutMs?: number; deadlineAt?: number; signal?: AbortSignal }) => {
      if (/links_extracted/.test(sql)) {
        seen.push({ timeoutMs: opts?.timeoutMs, deadlineAt: opts?.deadlineAt, hasSignal: opts?.signal !== undefined });
        if (onCensus) await onCensus(opts);
        return [{ total: 10, stale: 0, attendance_blocked: 0, held: 0 }];
      }
      if (/persistence_brain/.test(sql)) return [{ enabled: false }];
      return [];
    },
    // The typed census and managed-mode reads (as the engines run them): the census statement goes out through
    // `this.executeRaw`, so a deadline-bound wrapper bounds it as it bounded the raw statement.
    readExtractionLagCounts(this: Parameters<typeof readExtractionLagCounts>[0], q: ExtractionLagQuery) { return readExtractionLagCounts(this, q); },
    readManagedModeRows: async () => [{ enabled: false }], // an unmanaged brain, as the raw mode read answered
    readMentionLastPass: async () => null, // no mention pass ran, as the raw read's empty answer said
    listAllSources: async () => [], // no source rows, as the raw read's empty answer said
  } as unknown as BrainEngine;
}

describe('links_extraction_lag statement budget (#10994)', () => {
  test('large doctor entry deadline raises Postgres census timeout above 10s (leaving report reserve) through deadlineBoundEngine', async () => {
    const seen: RecordedCall[] = [];
    const bound = deadlineBoundEngine(recordingEngine('postgres', seen));
    const now = Date.now();
    const deadlineAt = now + 120_000;
    const scope = { startedAt: now, deadlineAt, expired: false };

    await withStatementDeadline(scope, async () => {
      const checks = await linksExtractionLagEntry.run({
        engine: bound,
        progress: { heartbeat: () => {}, finish: () => {} },
        entryDeadlineAt: deadlineAt,
      } as never);
      expect(Array.isArray(checks) && checks[0].name).toBe('links_extraction_lag');
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0].timeoutMs).toBeGreaterThan(10_000);
    expect(seen[0].timeoutMs!).toBeLessThanOrEqual(120_000 - SCAN_REPORT_RESERVE_MS + 50);
    expect(seen[0].deadlineAt).toBe(deadlineAt);
    expect(seen[0].hasSignal).toBe(true);
  });

  test('smaller remaining deadline caps the census timeout below that remaining budget', async () => {
    const seen: RecordedCall[] = [];
    const bound = deadlineBoundEngine(recordingEngine('postgres', seen));
    const now = Date.now();
    const deadlineAt = now + 3_000;
    const scope = { startedAt: now, deadlineAt, expired: false };

    await withStatementDeadline(scope, () =>
      checkLinksExtractionLag(bound, { deadlineAt }),
    );

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0].timeoutMs!).toBeLessThanOrEqual(3_000 - SCAN_REPORT_RESERVE_MS + 50);
  });

  test('explicit smaller timeoutMs is respected and standalone read without deadline stays 10s', async () => {
    const seenExplicit: RecordedCall[] = [];
    const bound = deadlineBoundEngine(recordingEngine('postgres', seenExplicit));
    const now = Date.now();
    const deadlineAt = now + 120_000;
    await withStatementDeadline({ startedAt: now, deadlineAt, expired: false }, () =>
      readExtractionLag(bound, { timeoutMs: 4_000, deadlineAt }),
    );
    expect(seenExplicit[0].timeoutMs).toBe(4_000);

    const seenDefault: RecordedCall[] = [];
    await readExtractionLag(recordingEngine('postgres', seenDefault));
    expect(seenDefault[0].timeoutMs).toBe(10_000);
  });

  test('already-expired deadline refuses before running census SQL', async () => {
    const seen: RecordedCall[] = [];
    const raw = recordingEngine('postgres', seen);
    await expect(readExtractionLag(raw, { deadlineAt: Date.now() - 10 })).rejects.toBeInstanceOf(StatementDeadlineError);
    expect(seen).toEqual([]);
  });

  test('standalone census cancellation (57014) is reported honestly as non-ok, never healthy zero backlog', async () => {
    const seen: RecordedCall[] = [];
    const raw = recordingEngine('postgres', seen, () => {
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    });
    const check = await checkLinksExtractionLag(raw);
    expect(check.status).not.toBe('ok');
    expect(check.message).toContain('statement timeout');
  });

  test('registry classifies 57014 when the reserved census deadline is reached as budget-unknown', async () => {
    const seen: RecordedCall[] = [];
    const raw = recordingEngine('postgres', seen, async (opts) => {
      await Bun.sleep(Math.max(5, opts?.timeoutMs ?? 5));
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    });
    const now = Date.now();
    const checks = await runDoctorRegistry({
      engine: raw,
      fastMode: false,
      connectionFailed: false,
      tier: 'standard',
      only: new Set(['links_extraction_lag']),
      deadline: { startedAt: now, budgetMs: 80, deadlineAt: now + 80, explicit: true },
      progress: { heartbeat: () => {}, finish: () => {} },
    } as never, [linksExtractionLagEntry]);
    expect(checks).toHaveLength(1);
    expect(checks[0].name).toBe('links_extraction_lag');
    expect(checks[0].status).toBe('warn');
    expect(checks[0].details).toMatchObject({ health: 'unknown', reason: 'budget' });
  });

  test('early or operator-requested 57014 cancellation preserves the cancellation cause instead of reporting budget expiry', async () => {
    const seenEarly: RecordedCall[] = [];
    const earlyRaw = recordingEngine('postgres', seenEarly, () => {
      throw Object.assign(new Error('canceling statement due to user request'), { code: '57014' });
    });
    const now = Date.now();
    const earlyChecks = await runDoctorRegistry({
      engine: earlyRaw,
      fastMode: false,
      connectionFailed: false,
      tier: 'standard',
      only: new Set(['links_extraction_lag']),
      deadline: { startedAt: now, budgetMs: 120_000, deadlineAt: now + 120_000, explicit: true },
      progress: { heartbeat: () => {}, finish: () => {} },
    } as never, [linksExtractionLagEntry]);
    expect(earlyChecks).toHaveLength(1);
    expect(earlyChecks[0].message).toContain('user request');
    expect((earlyChecks[0].details as { reason?: string } | undefined)?.reason).not.toBe('budget');

    const seenMidBudget: RecordedCall[] = [];
    const midBudgetRaw = recordingEngine('postgres', seenMidBudget, () => {
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    });
    await expect(readExtractionLag(midBudgetRaw, { deadlineAt: Date.now() + 120_000 }))
      .rejects.not.toBeInstanceOf(StatementDeadlineError);
  });
});
