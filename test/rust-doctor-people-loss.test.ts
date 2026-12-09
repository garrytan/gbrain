import { expect, test } from 'bun:test';
import { peoplePromotionsPendingCheck } from '../src/commands/doctor/checks/people-promotions.ts';
import { capabilityRefusal, capabilityUnknownCheck } from '../src/commands/doctor/budget.ts';
import { openRustBrain, removeBrainDir } from './engine-parity/rust-arm.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

test('the reference doctor reports healthy empty receipts, not the Rust unknown result', async () => {
  const engine = new PGLiteEngine();
  try {
    await engine.connect({ engine: 'pglite' });
    await engine.initSchema();
    expect(await peoplePromotionsPendingCheck(engine)).toEqual({
      name: 'people_promotions_pending', status: 'ok',
      details: { pending: 0, receipts: [], docs: 'docs/guides/people-from-chats.md#unsettled-promotes' },
      message: 'Every people promote settled.',
    });
  } finally { await engine.disconnect(); }
}, 120_000);

test('unported native people receipts report a typed refusal and health unknown, never healthy zero', async () => {
  const { engine, dir } = await openRustBrain();
  try {
    let error: unknown;
    try { await peoplePromotionsPendingCheck(engine); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: 'engine_capability_missing' });
    const refusal = capabilityRefusal(error);
    expect(refusal).not.toBeNull();
    if (!refusal) throw new Error('expected the same typed refusal that the doctor registry handles');
    const health = capabilityUnknownCheck('people_promotions_pending', refusal);
    expect(health.status).toBe('warn');
    expect(health.message).toStartWith('Health unknown:');
    expect(health.details?.health).toBe('unknown');
    expect(health.details?.pending).not.toBe(0);
  } finally {
    try { await engine.disconnect(); } finally { removeBrainDir(dir); }
  }
}, 120_000);
