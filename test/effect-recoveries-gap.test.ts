/** EMBER-5b-effect-recoveries-gap: recovery worktree state must refuse, never report an invented empty scan. */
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

test('the legacy recovery caller refuses before its raw scan on Rust', async () => {
  const engine = { capabilities: new Set() } as unknown as BrainEngine;
  try {
    await selectEffectRecoveries(engine, 'e5000000-0000-4000-8000-000000000001', 10);
    throw new Error('expected listEffectRecoveries to refuse');
  } catch (error) {
    expect(exact(error, 'raw_sql')).toEqual({ code: 'engine_capability_missing', reason: 'raw_sql',
      detail: 'member=listEffectRecoveries capability=raw_sql outcome=none written=nothing' });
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
