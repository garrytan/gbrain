/** Contract: generation reads fail closed for absent keys and validate repair instants before scanning. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const liveKey = { sourceId: 'default', kind: 'fixture-positive', ownerKey: 'owner-live' };
const heldKey = { sourceId: 'default', kind: 'fixture-positive', ownerKey: 'owner-tie' };
const otherHeldKey = { sourceId: 'default', kind: 'fixture-positive', ownerKey: 'other-tie' };
async function seedGenerationRows(engine: import('../../src/core/engine.ts').BrainEngine, backend: string) {
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('readLiveGenerationRow').brain;
    await brain.activateGenerationRows(liveKey, null, { generation: 4, operationId: 'fixture-live', inputPin: 'pin', inputSize: 9, completeness: '{}', setHash: 'set', restoreOf: 1, locator: 'fixture://live' }, [{ item_key: 'notes/live', identity_hash: 'identity', action: 'published' }]);
    await brain.recordHeldGenerationRow(heldKey, { holdId: 'hold-tie', runId: 'fixture-run', inputPin: 'held-pin', setHash: 'held-set', reason: 'tie', context: '{}', proposal: '[]', proposalBytes: 2 });
    await brain.recordHeldGenerationRow(otherHeldKey, { holdId: 'hold-other', setHash: 'held-set', reason: 'tie', context: '{}', proposal: '[]', proposalBytes: 2 });
  } else {
    const [live] = await engine.executeRaw<{ id: number }>(`INSERT INTO derived_generations(source_id,kind,owner_key,generation,state,operation_id,input_pin,input_size,completeness,item_set_hash,restore_of,locator)
      VALUES ('default',$1,$2,4,'live','fixture-live','pin',9,'{}','set',1,'fixture://live') RETURNING id`, [liveKey.kind, liveKey.ownerKey]);
    await engine.executeRaw(`INSERT INTO derived_generation_items(generation_id,item_key,identity_hash,action) VALUES ($1,'notes/live','identity','published')`, [live.id]);
    await engine.executeRaw(`INSERT INTO derived_generations(source_id,kind,owner_key,state,operation_id,hold_id,run_id,input_pin,completeness,item_set_hash,held_reason,held_context,proposal,proposal_bytes,attempts)
      VALUES ('default',$1,$2,'held','held:hold-tie','hold-tie','fixture-run','held-pin','{}','held-set','tie','{}','[]',2,1),
      ('default',$1,$3,'held','held:hold-other','hold-other',NULL,NULL,'{}','held-set','tie','{}','[]',2,1)`, [heldKey.kind, heldKey.ownerKey, otherHeldKey.ownerKey]);
  }
}
parityTest('generation reads and tie cleanup do not invent ledger rows', {
  methods: ['readLiveGenerationRow', 'readGenerationRestored', 'clearTieHeldGenerationRows', 'listHeldGenerationRows'],
}, async engine => {
  const key = { sourceId: 'default', kind: 'fixture', ownerKey: 'fixture-owner' };
  expect(await engine.readLiveGenerationRow(key)).toBeNull();
  expect(await engine.readGenerationRestored(key)).toBe(false);
  expect(await engine.listHeldGenerationRows(['default'], 'fixture', {})).toEqual([]);
  await engine.clearTieHeldGenerationRows('default', 'fixture', 'fixture-');
  expect(await engine.listHeldGenerationRows([], 'fixture', {})).toEqual([]);
  return { live: await engine.readLiveGenerationRow(key), restored: await engine.readGenerationRestored(key) };
});
parityTest('generation held filters validate zoned instants on every engine', {
  methods: ['listHeldGenerationRows'],
}, async engine => {
  await expect(engine.listHeldGenerationRows(['default'], 'fixture', { since: 'yesterday' })).rejects.toThrow('since must be an ISO 8601 instant');
  await expect(engine.listHeldGenerationRows(['default'], 'fixture', { since: '2026-02-30T00:00:00Z' })).rejects.toThrow('since must be an ISO 8601 instant');
  const rows = await engine.listHeldGenerationRows(['default'], 'fixture', { since: '2026-03-01T00:00:00-08:00', ownerKey: 'fixture', id: 1 });
  expect(rows).toEqual([]);
  return rows;
});
parityTest('generation reads and tie cleanup return populated live and held rows', {
  methods: ['readLiveGenerationRow', 'readGenerationRestored', 'listHeldGenerationRows', 'clearTieHeldGenerationRows'],
}, async (engine, backend) => {
  await seedGenerationRows(engine, backend);
  const live = await engine.readLiveGenerationRow(liveKey);
  expect(live).toMatchObject({ generation: 4, input_pin: 'pin', input_size: 9, locator: 'fixture://live', items: [{ item_key: 'notes/live', identity_hash: 'identity' }] });
  expect(await engine.readGenerationRestored(liveKey)).toBe(true);
  const held = await engine.listHeldGenerationRows(['default'], heldKey.kind, { ownerKey: heldKey.ownerKey });
  expect(held).toHaveLength(1);
  expect(held[0]).toMatchObject({ source_id: 'default', owner_key: heldKey.ownerKey, held_reason: 'tie', hold_id: 'hold-tie', attempts: 1 });
  await engine.clearTieHeldGenerationRows('default', heldKey.kind, 'owner-');
  expect(await engine.listHeldGenerationRows(['default'], heldKey.kind, { ownerKey: heldKey.ownerKey })).toEqual([]);
  expect(await engine.listHeldGenerationRows(['default'], heldKey.kind, { ownerKey: otherHeldKey.ownerKey })).toHaveLength(1);
  return { live: { generation: live!.generation, items: live!.items }, restored: true, held: 1, cleared: true, retainedOther: 1 };
});
