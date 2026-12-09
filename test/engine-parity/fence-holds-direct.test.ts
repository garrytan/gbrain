/** Contract: fence hold reads preserve source, kind and owner filters; key locks do not invent hold rows. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const key = { sourceId: 'default', kind: 'facts', ownerKey: 'fixture-owner' };
parityTest('fence hold filters preserve empty and missing owner state', {
  methods: ['listFenceHoldRows'],
}, async engine => {
  expect(await engine.listFenceHoldRows([], [])).toEqual([]);
  expect(await engine.listFenceHoldRows(['default'], ['facts'])).toEqual([]);
  expect(await engine.listFenceHoldRows(['default'], ['facts'], 'fixture-owner')).toEqual([]);
  expect(await engine.listFenceHoldRows(['missing'], ['takes'], '')).toEqual([]);
  return [];
});
parityTest('generation key lock leaves hold rows unchanged across repeated acquisitions', {
  methods: ['lockGenerationKey', 'listFenceHoldRows'],
}, async engine => {
  await engine.lockGenerationKey('fixture:default:facts:owner');
  await engine.lockGenerationKey('fixture:default:facts:owner');
  expect(await engine.listFenceHoldRows(['default'], ['facts'], 'owner')).toEqual([]);
  return [];
});
parityTest('fence hold reads return populated matching rows after a generation-key lock', {
  methods: ['lockGenerationKey', 'listFenceHoldRows'],
}, async (engine, backend) => {
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('listFenceHoldRows').brain.recordHeldGenerationRow(key, { holdId: 'fixture-hold', setHash: 'fixture-set', reason: 'fence_absent', context: '{"fixture":true}', proposal: null, proposalBytes: 0 });
  } else {
    await engine.executeRaw(`INSERT INTO derived_generations(source_id,kind,owner_key,state,operation_id,hold_id,completeness,item_set_hash,held_reason,held_context,proposal_bytes,attempts)
      VALUES ('default','facts','fixture-owner','held','held:fixture-hold','fixture-hold','{}','fixture-set','fence_absent','{"fixture":true}',0,1)`);
  }
  await engine.lockGenerationKey('fixture:default:facts:fixture-owner');
  const rows = await engine.listFenceHoldRows(['default'], ['facts'], 'fixture-owner');
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ source_id: 'default', kind: 'facts', owner_key: 'fixture-owner', held_reason: 'fence_absent', held_context: { fixture: true } });
  return { rows: rows.map(row => ({ source: row.source_id, kind: row.kind, owner: row.owner_key, reason: row.held_reason, context: row.held_context })) };
});
