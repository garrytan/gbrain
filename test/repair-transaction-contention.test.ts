/**
 * With multi-user on, a repair whose page write loses to concurrent writers after its retries reports failed with the
 * resume command, instead of skipped. The page write ends `revision_conflict` with reason `transaction_contention`
 * (rust-engine/optimistic-transaction.ts `contentionExhausted`, served/errors.ts `servedTransactionContention`); every
 * other `revision_conflict` (the page changed since it was read) still counts as skipped, unchanged.
 *
 * The page write is a stub handler here, so the run is the real repair core on PGLite and the error is the exact one
 * the Rust engine throws. test/engine-parity/repair-history-kinds.test.ts pins that a real page write that meets a
 * plain revision_conflict counts as skipped the same way on PGLite, Postgres and the Rust engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, rustMultiuserResolution } from './engine-parity/rust-arm.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { opError } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { resolveRepairScope, runRepair, type RepairHandler, type RepairItem } from '../src/core/repair/core.ts';
import { isContentionReceipt, isTransactionContention } from '../src/core/repair/transaction-contention.ts';
import { repairSpec } from '../src/core/repair/registry.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-repair-contention-'));
const quiet = { info() {}, warn() {}, error() {} };

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(dataDir, { recursive: true, force: true }); });

const CONTENTION = 'The transaction lost to concurrent writers 9 times in a row, so nothing it wrote was kept.';
const contention = () => opError('revision_conflict', CONTENTION, 'Retry the call later.',
  { reason: 'transaction_contention', detail: 'member=transaction attempts=9 written=nothing', retryable: true });
const plain = () => opError('revision_conflict', 'notes/example changed since it was read (expected revision 1, found 2).', 'Read it again.');

/** Applies one approved item whose page write throws `error`; answers the result. */
async function applyOne(error: () => Error, fixedBrainId?: string, target: BrainEngine = engine) {
  return withEnv({ GBRAIN_HOME: mkdtempSync(join(dataDir, 'home-')) }, async () => {
    const item: RepairItem = { cursor: { phase: 0, id: 1 }, source_id: 'default', slug: 'notes/example', chars: 1, action: 'restore one row' };
    const handler: RepairHandler = { kind: 'redacted-facts', embeds: false,
      async plan() { return { items: [item], residuals: {}, preview_hash: 'h' }; },
      async apply() { throw error(); } };
    const ctx = { engine: target, sourceId: 'default', remote: false as const, config: { engine: 'pglite', embedding_disabled: true }, dryRun: false, logger: quiet } as never;
    const scope = await resolveRepairScope(target);
    if (fixedBrainId) scope.brain_id = fixedBrainId;
    return runRepair(ctx, handler, scope, { apply: true, explicit: true, spec: repairSpec('redacted-facts'), embed: false, expect: 'h' });
  });
}

describe('a repair page write that lost to concurrent writers', () => {
  test('multi-user off preserves every repair output byte from the pre-fix baseline', async () => {
    await withEnv({ GBRAIN_RUST_MULTIUSER: '0' }, async () => {
      // Captured from 0d354f91c2 (also verified on its forcing-test-only successor 7e54714500).
      // Fix only the scope's test identity before running the repair. Do not normalize or omit any output field.
      const baseline = '{"kind":"redacted-facts","mode":"apply","scope":{"brain_id":"repair-byte-baseline","source_ids":["default"]},"affected":1,"sample":["default:notes/example"],"residuals":{},"cost":{"lifetime_ids":1,"receipt_bytes":16384,"embedding_pages":0,"embedding_usd":null},"capacity":[],"resumed_from":null,"applied":0,"skipped":1,"failed":[],"complete":true,"apply_command":"gbrain repair redacted-facts --apply --expect h"}';
      const result = await applyOne(plain, 'repair-byte-baseline');
      expect(Buffer.from(JSON.stringify(result))).toEqual(Buffer.from(baseline));
    });
  }, 60_000);

  const rustTest = existsSync(rustArmAddonPath()) || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' ? test : test.skip;
  rustTest('single-user Rust preserves every repair output byte from the pre-fix baseline', async () => {
    await withEnv({ GBRAIN_RUST_MULTIUSER: '0' }, async () => {
      const brain = await openRustBrain();
      try {
        expect(rustMultiuserResolution(brain.engine)).toBe('off');
        const result = await applyOne(plain, 'repair-byte-baseline', brain.engine);
        const reference = await applyOne(plain, 'repair-byte-baseline');
        expect(Buffer.from(JSON.stringify(result))).toEqual(Buffer.from(JSON.stringify(reference)));
      } finally {
        await disposePersistenceConsumer(brain.engine);
        await brain.engine.disconnect();
        removeBrainDir(brain.dir);
      }
    });
  }, 60_000);

  test('a plain revision_conflict still counts as skipped, with no failure', async () => {
    const result = await applyOne(plain);
    expect(result).toMatchObject({ applied: 0, skipped: 1, failed: [] });
    expect(result.outcomes?.failed).toBeUndefined();
  }, 60_000);

  test('a transaction_contention revision_conflict reports failed with the resume command', async () => {
    const result = await applyOne(contention);
    expect(result).toMatchObject({ applied: 0, skipped: 0 });
    expect(result.failed).toHaveLength(1);
    const message = JSON.stringify(result.failed[0]);
    expect(message).toContain(CONTENTION);
    expect(message).toContain(`Rerun \`${result.apply_command}\` to resume`);
    expect(result.apply_command).toBe('gbrain repair redacted-facts --apply --expect h');
    expect(result.outcomes?.failed).toBe(1);
    expect(result.outcome_items?.[0]).toMatchObject({ item: 'default:notes/example', outcome: 'failed', reason: 'revision_conflict' });
  }, 60_000);

  test('only the contention reason is contention, on an error and on a write receipt', () => {
    expect(isTransactionContention(contention())).toBe(true);
    expect(isTransactionContention(plain())).toBe(false);
    expect(isTransactionContention(Object.assign(new Error(CONTENTION), { code: 'revision_conflict', reason: 'transaction_contention' }))).toBe(false);
    expect(isContentionReceipt('revision_conflict', CONTENTION)).toBe(true);
    expect(isContentionReceipt('revision_conflict', plain().message)).toBe(false);
    expect(isContentionReceipt('write_conflict', CONTENTION)).toBe(false);
    expect(isContentionReceipt('revision_conflict', null)).toBe(false);
  });
});
