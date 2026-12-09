/** The Rust hold codec must preserve SQL's explicit null for an unbound page id. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

const required = process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
const enabled = rustArmRequested() || required;

describe.skipIf(!enabled)('Rust write-gate hold codec', () => {
  let engine: BrainEngine;
  let dir = '';

  beforeAll(async () => {
    const opened = await openRustBrain();
    engine = opened.engine as unknown as BrainEngine;
    dir = opened.dir;
  }, 120_000);

  afterAll(async () => {
    await engine?.disconnect();
    if (dir) removeBrainDir(dir);
  });

  test('an unbound hold reads page_id as explicit null', async () => {
    const common = {
      kind: 'fact' as const, source_id: 'default', detector_version: 1, tier: 'agent_written',
      reason_families: ['prompt_injection'], reasons: ['test'], detector_error: false, payload: { fact: 'held' }, write_origin: null, request_id: null,
    };
    const unboundId = await engine.upsertWriteGateHold({ ...common, slug: 'notes/unbound', fingerprint: 'unbound' });
    const unbound = await engine.getWriteGateHoldRow(unboundId);
    expect(unbound).toMatchObject({ id: unboundId, page_id: null, page_candidates: null });
  });
});
