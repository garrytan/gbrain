/** Contract: retained-source probes do not invent recovery bindings for unbound sources. */
import {expect} from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest} = parityArms(testBackends());
const worktree = 'd0000000-0000-4000-8000-000000000091';
const principal = 'd0000000-0000-4000-8000-000000000092';
parityTest('retained source probe returns no rows for empty input',{methods:['readRetainedSources']},async engine => {
  const rows = await engine.readRetainedSources([]);
  expect(rows).toEqual([]);
  return rows;
});
parityTest('retained source probe does not invent recovery state for existing or missing sources',{methods:['readRetainedSources']},async (engine,backend) => {
  await createSource(engine,backend,'work');
  const rows = await engine.readRetainedSources(['work','default','missing','work']);
  expect(rows).toEqual([]);
  return rows;
});
parityTest('retained source probe returns a bound source with a real recovery record',{methods:['insertWriteRequestGroup','readRetainedSources']},async (engine,backend) => {
  await createSource(engine,backend,'work');
  let incarnation: string;
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('readRetainedSources').brain;
    incarnation = (await brain.readSourceState('work')).incarnation;
    await brain.insertWorktree({ id: worktree, ownerHostId: principal });
    await brain.insertSourceBinding({ sourceId: 'work', incarnation, worktreeId: worktree, topologyGeneration: 1 });
    await brain.lockPersistenceCounters(['retained-fixture']);
  } else {
    incarnation = (await engine.readSourceMembership('work'))!.incarnation;
    await engine.executeRaw('INSERT INTO persistence_worktrees(id,owner_host_id) VALUES ($1::uuid,$2::uuid)',[worktree,principal]);
    await engine.executeRaw('INSERT INTO persistence_source_bindings(source_id,source_incarnation,worktree_id,topology_generation) VALUES ($1,$2::uuid,$3::uuid,1)',['work',incarnation,worktree]);
    await engine.lockPersistenceCounters(['retained-fixture']);
  }
  const group: WriteRequestGroupInsert = { principalKind:'local_cli',principalId:principal,operation:'put',sourceId:'work',sourceIncarnation:incarnation,worktreeId:worktree,topologyGeneration:1,
    authority:{fixture:'retained'},admitterVersion:'fixture',admitterHostId:null,counterKeys:['retained-fixture'],items:[{requestId:'d0000000-0000-4000-8000-000000000093',pageId:null,slug:'notes/retained',digest:'retained-fixture',intent:{fixture:'retained'},intentBytes:10,terminalReservation:100,clientRequestId:null}] };
  const [request] = await engine.insertWriteRequestGroup(group);
  const token = 'd0000000-0000-4000-8000-000000000094';
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('readRetainedSources').brain;
    await brain.stampWriteClaim({ id: request.id, token, leaseMs: 60_000, phaseJson: '{}' });
    await brain.publicationJournalWrite({ kind:'record_recovery',id:request.id,executionToken:token,recovery:{fixture:'retained'},bytes:1,keys:['retained-fixture'],checked:true });
  } else {
    await engine.stampWriteClaim(request.id,token,60_000,'{}');
    expect(await (await engine.publicationJournalStore()).recordRecovery({ id:request.id,executionToken:token,recovery:{ version: 1, path: 'notes/retained.md', root: '/fixture', before: null, beforeHash: 'fixture', afterHash: null, mode: null, ownerEpoch: '1', attempt: 'fixture' },bytes:1,keys:['retained-fixture'] },true)).toBe(true);
  }
  expect(await engine.readRetainedSources(['default','work','work','missing'])).toEqual(['work']);
  return { retained:await engine.readRetainedSources(['work']), absent:await engine.readRetainedSources(['default','missing']) };
});
