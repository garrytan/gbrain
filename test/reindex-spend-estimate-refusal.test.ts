/**
 * The reindex spend estimate (`estimateReindexSpend`) feeds the cost cap: `requireReindexConsent` refuses a run only when
 * the estimate is a number above the cap. An estimate that fell back to `est_usd: null` whenever its read failed would skip
 * the cap. So an engine that cannot serve the read must refuse, never answer null; and a Rust brain, which serves the
 * typed `readReindexSpendInputs` read, must answer with a number.
 *
 * Protects: no read failure caused by a missing engine capability turns into an unknown cost. Fails when the estimate
 * answers null on a capability refusal, or on a Rust brain. Seams: the real Rust store; a stub engine that refuses.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { openRustBrain, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { estimateReindexSpend } from '../src/core/reindex-consent.ts';
import type { BrainEngine } from '../src/core/engine.ts';

let brain: RustBrainDir;
beforeAll(async () => { brain = await openRustBrain(); });
afterAll(async () => { resetGateway(); await brain.engine.disconnect(); rmSync(brain.dir, { recursive: true, force: true }); });
beforeEach(() => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-fake-estimate-refusal' } });
});

describe('reindex spend estimate', () => {
  test('a Rust brain is estimated from its typed read, not left unknown', async () => {
    const plan = await estimateReindexSpend(brain.engine, { type: null, target: 3 });
    expect(plan.pages).toBe(3);
    expect(typeof plan.est_usd).toBe('number');
  });

  test('an engine that refuses the read refuses the estimate instead of answering an unknown cost', async () => {
    const refusing = {
      readReindexSpendInputs: async () => { throw capabilityMissing('chunks', 'readReindexSpendInputs'); },
      executeRaw: async () => { throw capabilityMissing('raw_sql', 'executeRaw'); },
    } as unknown as BrainEngine;
    await expect(estimateReindexSpend(refusing, { type: null, target: 3 })).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });

  test('another read failure still leaves the cost unknown', async () => {
    const broken = {
      readReindexSpendInputs: async () => { throw new Error('synthetic read failure'); },
      executeRaw: async () => { throw new Error('synthetic read failure'); },
    } as unknown as BrainEngine;
    expect(await estimateReindexSpend(broken, { type: null, target: 3 })).toEqual({ pages: 3, est_usd: null });
  });
});
