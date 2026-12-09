/** Contract: effect claims stamp tokens, owner JSON and attempts on the selected effect without inventing missing rows. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = 'a1000000-0000-4000-8000-000000000001';
const token = 'b1000000-0000-4000-8000-000000000001';
parityTest('effect claim stamps the selected row token owner and attempt count', {
  methods: ['stampEffectClaim','insertWriteRequestGroup','insertRemirrorEffects'],
}, async (engine, backend) => {
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-effects']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-effects']);
  }
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: id, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-effects'], items: [{
      requestId: id, pageId: null, slug: 'notes/effects', digest: 'fixture', intent: { kind: 'put' }, intentBytes: 10,
      terminalReservation: 1000, clientRequestId: null }] };
  const [row] = await engine.insertWriteRequestGroup(group);
  await engine.insertRemirrorEffects(row.id,'default',{});
  const effect = backend === 'rust'
    ? await (engine as RustEngine).openStore('stampEffectClaim').brain.selectClaimableEffect(id,[])
    : (await engine.executeRaw<{ id:string }>('SELECT id::text AS id FROM persistence_effects WHERE request_id=$1::uuid ORDER BY id LIMIT 1',[row.id]))[0];
  expect(effect).not.toBeNull();
  const claimed = await engine.stampEffectClaim({ id:effect.id, token, ownerJson:'{"fixture":true}' });
  expect(claimed?.state).toBe('running');
  expect(claimed?.execution_token).toBe(token);
  expect(claimed?.claim_owner).toEqual({ fixture:true });
  expect(claimed?.updated_at).toBeInstanceOf(Date);expect(claimed?.claim_expires_at).toBeInstanceOf(Date);expect(claimed?.next_attempt_at).toBeInstanceOf(Date);
  expect(Number(claimed?.attempts)).toBe(1);
  const states = backend === 'rust' ? await (engine as RustEngine).openStore('stampEffectClaim').brain.readRequestEffects(row.id,null) : await engine.readRequestEffects(row.id);
  expect(states.some((r: { state:string }) => r.state === 'running')).toBe(true);
  return { state:claimed!.state, token:claimed!.execution_token, attempts:Number(claimed!.attempts) };
});
parityTest('effect claim returns no row for a missing effect ID', {
  methods: ['stampEffectClaim'],
}, async engine => {
  expect(await engine.stampEffectClaim({ id:'999999', token, ownerJson:'{}' })).toBeNull();
  return null;
});
