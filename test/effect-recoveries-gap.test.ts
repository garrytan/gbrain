/** EMBER-5b-effect-recoveries-gap: the recovery scan reads through its typed member and never reports an invented empty scan. */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { selectEffectRecoveries } from '../src/core/persistence/effect-recovery-scan.ts';
import { mapStoreError } from '../src/core/rust-engine/store-errors.ts';

type Refusal = { code?: unknown; reason?: unknown; detail?: unknown; envelope?: { code?: unknown; detail?: { reason?: unknown; detail?: unknown } } };

function exact(error: unknown, reason: string): { code: unknown; reason: unknown; detail: unknown } {
  const shown = error as Refusal;
  return { code: shown.code ?? shown.envelope?.code, reason: shown.reason ?? shown.envelope?.detail?.reason,
    detail: shown.detail ?? shown.envelope?.detail?.detail };
}

test('the recovery caller reads through the typed member, never raw SQL, and keeps its cursor', async () => {
  const host = 'e5000000-0000-4000-8000-000000000001';
  const calls: unknown[][] = [];
  const pages: Record<string, { id: string }[]> = { start: [{ id: '7' }, { id: '9' }], '9': [] };
  const engine = {
    executeRaw: () => { throw new Error('the recovery scan must not send raw SQL'); },
    listEffectRecoveries: async (hostId: string, after: string | null, limit: number) => {
      calls.push([hostId, after, limit]);
      return pages[after ?? 'start'] ?? [];
    },
  } as unknown as BrainEngine;
  expect((await selectEffectRecoveries(engine, host, 10)).map(row => row.id)).toEqual(['7', '9']);
  // The next pass reads after the last id; an empty page wraps once to the start.
  expect((await selectEffectRecoveries(engine, host, 10)).map(row => row.id)).toEqual(['7', '9']);
  expect(calls).toEqual([[host, null, 10], [host, '9', 10], [host, null, 10]]);
});

test('a refusal of the typed recovery scan surfaces as-is, never as an empty scan', async () => {
  const refusal = Object.assign(new Error('refused'), { code: 'engine_capability_missing', reason: 'persistence_journal',
    detail: 'member=listEffectRecoveries capability=persistence_journal outcome=none written=nothing' });
  const engine = { listEffectRecoveries: async () => { throw refusal; } } as unknown as BrainEngine;
  try {
    await selectEffectRecoveries(engine, 'e5000000-0000-4000-8000-000000000002', 10);
    throw new Error('expected listEffectRecoveries to refuse');
  } catch (error) {
    expect(exact(error, 'persistence_journal')).toEqual({ code: 'engine_capability_missing', reason: 'persistence_journal',
      detail: 'member=listEffectRecoveries capability=persistence_journal outcome=none written=nothing' });
  }
});

test('the native unmodeled recovery-worktree error maps to the exact typed member refusal', () => {
  // Seam: this tests storeCall's mapStoreError path without rebuilding the native addon.
  const error = mapStoreError(Object.assign(new Error('listEffectRecoveries: recovery worktree storage is not modeled'), {
    code: 'unmodeled_input',
  }), { member: 'listEffectRecoveries' });
  expect(exact(error, 'persistence_journal')).toEqual({ code: 'engine_capability_missing', reason: 'persistence_journal',
    detail: 'member=listEffectRecoveries capability=persistence_journal outcome=none written=nothing' });
});
