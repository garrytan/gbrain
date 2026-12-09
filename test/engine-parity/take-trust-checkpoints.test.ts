/**
 * BrainEngine parity — the two 8.5-owned typed take/checkpoint members.
 *
 * The full later `take-proposals` parity suite is intentionally not copied here:
 * its proposal APIs are an 8.6 provider family absent from this cut. These
 * direct cases cover only the already-served 8.5 members.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine, TakeBatchInput } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const take = (pageId: number): TakeBatchInput => ({
  page_id: pageId,
  row_num: 1,
  claim: 'The checkpoint fixture has a typed trust reference.',
  kind: 'take',
  holder: 'world',
  weight: 0.5,
});

async function takeId(engine: BrainEngine, pageId: number): Promise<number> {
  const [row] = await engine.listTakes({ page_id: pageId });
  expect(row).toBeDefined();
  return Number(row!.id);
}

describe('engine parity: take trust reference and checkpoint documents', () => {
  parityTest('readTakeTrustRef returns a live take with its source and returns null for an unknown take', {
    methods: ['putPage', 'addTakesBatch', 'listTakes', 'readTakeTrustRef'],
  }, async (engine) => {
    const page = await engine.putPage('notes/take-trust-reference', {
      type: 'note', title: 'Take trust reference', compiled_truth: 'body', timeline: '',
    });
    await engine.addTakesBatch([take(page.id)]);
    const ref = await engine.readTakeTrustRef(await takeId(engine, page.id));
    const missing = await engine.readTakeTrustRef(987654321);
    expect(ref).toEqual({
      id: ref!.id,
      source_id: 'default',
      claim: 'The checkpoint fixture has a typed trust reference.',
      trust_tier: 'unknown',
      write_origin: null,
      active: true,
      quarantined: false,
      needs_rederive: false,
    });
    expect(missing).toBeNull();
    return { ref: { ...ref!, id: 'take' }, missing };
  });

  parityTest('writeOpCheckpointDoc replaces one checkpoint document and readOpCheckpointDoc preserves JSON values', {
    methods: ['readOpCheckpointDoc', 'writeOpCheckpointDoc'],
  }, async (engine) => {
    const op = 'strict-85-checkpoint';
    const key = 'fixed-key';
    const missing = await engine.readOpCheckpointDoc(op, key);
    await engine.writeOpCheckpointDoc(op, key, { cursor: 3, nested: { b: true, a: ['x', 2] } });
    const first = await engine.readOpCheckpointDoc(op, key);
    await engine.writeOpCheckpointDoc(op, key, { cursor: 4, replacement: null });
    const second = await engine.readOpCheckpointDoc(op, key);
    expect(missing).toBeNull();
    expect(first).toEqual({ cursor: 3, nested: { b: true, a: ['x', 2] } });
    expect(second).toEqual({ cursor: 4, replacement: null });
    return { missing, first, second };
  });
});
