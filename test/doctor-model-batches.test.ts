/**
 * model_batches_stuck doctor check (#9820): an unconfirmed send, a
 * quarantined batch, an expired batch nobody collected and answers left
 * unapplied for 3 days each warn; a brain that never batched is ok.
 *
 * PGLite in-memory ($0).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { modelBatchesStuckEntry } from '../src/commands/doctor/checks/model-batches.ts';
import { categorizeCheck } from '../src/core/doctor-categories.ts';
import type { Check } from '../src/commands/doctor.ts';
import * as ledger from '../src/core/ai/batch/ledger.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

const run = async () => ((await modelBatchesStuckEntry.run({ engine } as never)) as Check[])[0]!;
const batch = (id: string) => ({ id, phase: 'extract_atoms' as const, source_id: 'default', source_incarnation: null, model: 'anthropic:claude-haiku-5-5', scope_fingerprint: 'f', request_count: 1, manifest_hash: 'm', reserved_usd: 0.01 });

describe('model_batches_stuck', () => {
  test('a brain that never batched is ok, in the brain category', async () => {
    const check = await run();
    expect(check.status).toBe('ok');
    expect(categorizeCheck('model_batches_stuck')).toBeDefined();
  });

  test('unconfirmed, quarantined and expired batches warn with a read-only fix; a healthy in-flight batch does not', async () => {
    await ledger.insertBatch(engine, batch('b-unknown'));
    await ledger.setBatchState(engine, 'b-unknown', 'unknown_submission');
    await ledger.insertBatch(engine, batch('b-quarantined'));
    await ledger.setBatchState(engine, 'b-quarantined', 'quarantined', { last_error: 'result for an unknown custom_id' });
    await ledger.insertBatch(engine, batch('b-expired'));
    await ledger.setBatchState(engine, 'b-expired', 'in_progress', { provider_batch_id: 'msgbatch_x', expires_at: new Date(Date.now() - 3600_000).toISOString() });
    await ledger.insertBatch(engine, batch('b-fine'));
    await ledger.setBatchState(engine, 'b-fine', 'in_progress', { provider_batch_id: 'msgbatch_y', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    const check = await run();
    expect(check.status).toBe('warn');
    expect(check.message).toContain('b-unknown (default, unknown_submission');
    expect(check.message).toContain('b-quarantined (default, quarantined: result for an unknown custom_id');
    expect(check.message).toContain('b-expired (default, expired, never collected');
    expect(check.message).not.toContain('b-fine');
    expect(check.fix?.argv).toEqual(['gbrain', 'batch', 'status', '--json']);
    expect(check.fix?.consent).toEqual([]);
  });

  test('stored answers left unapplied for over 3 days warn per source', async () => {
    const id = await ledger.enqueueItem(engine, 'extract_atoms', 'default', { kind: 'page', key: '1' }, 'h');
    await engine.executeRaw(`UPDATE model_batch_items SET state='succeeded', result_body='{}', updated_at = now() - interval '4 days' WHERE id=$1`, [id]);
    const check = await run();
    expect(check.status).toBe('warn');
    expect(check.message).toContain('1 stored answer(s) on default unapplied for over 3 days');
  });
});
