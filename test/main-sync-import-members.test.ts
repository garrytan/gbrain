import { describe, expect, test } from 'bun:test';
import { readRepairBusyRows } from '../src/core/engine-sql/repair-busy.ts';
import { readWriterDiagnosticRows } from '../src/core/engine-sql/writer-status.ts';
import { CONSUMER_CAPABILITIES, RENEW_CONSUMER_SQL } from '../src/core/engine-sql/persistence-claims.ts';
import { readRepairBusyRows as rustBusy } from '../src/core/rust-engine/store-members/git-holds.ts';
import { readWriterDiagnosticRows as rustDiagnostics } from '../src/core/rust-engine/store-members/writer-status.ts';
import { loadRepairBusySet } from '../src/core/persistence/repair-busy.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { LegacyUnscopedRead } from '../src/core/engine-sql/brands.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';

describe('master import behavior through typed engine members', () => {
  test('SQL renewals advertise all four supported consumer capabilities', () => {
    expect(CONSUMER_CAPABILITIES).toEqual(['refresh_barrier_1', 'refresh_barrier_import_1', 'fast_import_head_1', 'head_pin_1']);
    for (const capability of CONSUMER_CAPABILITIES) expect(RENEW_CONSUMER_SQL).toContain(`'${capability}'`);
  });

  test('repair busy binds exclusions and the queued-request filter', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const exec = { executeRaw: async (sql: string, params: unknown[]) => { calls.push({ sql, params }); return []; } };
    const id = '10000000-0000-4000-8000-000000000001';
    await readRepairBusyRows(exec as unknown as LegacyUnscopedRead, 'default', 'incarnation', { excludeIds: [id, id], ignoreNonSyncQueued: true });
    expect(calls[0]!.params).toEqual(['default', [id], true]);
    expect(calls[0]!.sql).toContain('NOT (id = ANY($2::uuid[]))');
    expect(calls[0]!.sql).toContain("operation='submit_job'");
    expect(calls[0]!.sql).toContain("LIKE 'managed_sync_%'");
    expect(calls[0]!.sql).toContain("intent ? 'renameFrom'");
    expect(calls[0]!.sql).toContain('recovery IS NOT NULL');
  });

  test('SQL diagnostics count all active imports and only unsettled pinned Git effects', async () => {
    const statements: string[] = [];
    const engine = { executeRaw: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("operation='fast_import_head'")) return [{ count: 137 }];
      if (sql.includes("e.kind='git'")) return [{ count: 11 }];
      return [];
    } };
    const rows = await readWriterDiagnosticRows(engine as unknown as BrainEngine, null, [], { includeImportCounts: true });
    expect(rows.fast_import_active_count).toBe(137);
    expect(rows.pinned_git_effects_active_count).toBe(11);
    expect(statements.at(-2)).not.toContain('LIMIT');
    expect(statements.at(-1)).toContain("NOT (e.data ? 'settled')");
    expect(statements.at(-1)).toContain("e.data ? 'head_pin' OR e.data ? 'head_pins'");
  });

  test('Rust refuses unsupported filters and exact diagnostic counts before reading the store', async () => {
    const brain = {} as StoreBrain;
    for (const opts of [{ excludeIds: ['10000000-0000-4000-8000-000000000001'] }, { ignoreNonSyncQueued: true }]) {
      await expect(rustBusy(brain, 'default', 'incarnation', opts)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    }
    await expect(rustDiagnostics(brain, null, [], { includeImportCounts: true })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    const engine = { readRepairBusyRows: (...args: [string, string, { ignoreNonSyncQueued?: boolean }]) => rustBusy(brain, ...args) };
    await expect(loadRepairBusySet(engine as unknown as BrainEngine, 'default', 'incarnation', { ignoreNonSyncQueued: true }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
  });
});
