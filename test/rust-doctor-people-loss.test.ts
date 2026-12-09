import { expect, test } from 'bun:test';
import { peoplePromotionsPendingCheck } from '../src/commands/doctor/checks/people-promotions.ts';
import { capabilityRefusal, capabilityUnknownCheck } from '../src/commands/doctor/budget.ts';
import { openRustBrain, removeBrainDir } from './engine-parity/rust-arm.ts';
import { readFileSync } from 'node:fs';

const pin = JSON.parse(readFileSync(new URL('./fixtures/rust-loss-pins/people-promotions.json', import.meta.url), 'utf8'));

test('unported native people receipts report a typed refusal and health unknown, never healthy zero', async () => {
  expect(pin.owner).toBe('9.4 receipt storage -> 5b slice 5b-07 (C1=false doctor)');
  expect(pin.followUp).toContain('native receipt storage');
  expect(Date.now()).toBeLessThanOrEqual(Date.parse(pin.expiresAt));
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
    // This is a named loss, not matching PGLite doctor bytes or a reference refusal.
    expect(pin.mergeBlockedUntilReferenceBytesMatch).toBe(true);
  } finally {
    try { await engine.disconnect(); } finally { removeBrainDir(dir); }
  }
}, 120_000);
