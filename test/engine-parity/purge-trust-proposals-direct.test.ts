/** Contract: purge trust cleanup matches page, fact and take references inside exactly one source. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
async function seed(engine:BrainEngine,backend:string,sourceId:string,table:'pages'|'facts'|'takes',id:number,action:'confirm'|'lower_page' = 'confirm') {
  const spec = {action,sourceId,target:{table,id},before:{},proposer:'fixture'};
  return backend === 'rust' ? (engine as RustEngine).openStore('deletePurgedPageTrustProposals').brain.insertTrustProposal(spec) : engine.insertTrustProposal(spec);
}
async function present(engine:BrainEngine,backend:string,id:number) {
  return backend === 'rust' ? (engine as RustEngine).openStore('deletePurgedPageTrustProposals').brain.getTrustProposal(id) : engine.getTrustProposal(id);
}
parityTest('purge trust cleanup deletes selected target rows and keeps other sources', {methods:['deletePurgedPageTrustProposals']}, async (engine,backend) => {
  await createSource(engine,backend,'work');
  const page = await seed(engine,backend,'default','pages',101);
  const fact = await seed(engine,backend,'default','facts',102);
  const take = await seed(engine,backend,'default','takes',103);
  const other = await seed(engine,backend,'work','pages',101,'lower_page');
  expect(await engine.deletePurgedPageTrustProposals('default',101,[102],[103])).toBe(3);
  for (const row of [page,fact,take]) expect(await present(engine,backend,row.id)).toBeNull();
  expect(await present(engine,backend,other.id)).not.toBeNull();
  return true;
});
parityTest('purge trust cleanup leaves unrelated proposals and is repeatable', {methods:['deletePurgedPageTrustProposals']}, async (engine,backend) => {
  const kept = await seed(engine,backend,'default','pages',201);
  expect(await engine.deletePurgedPageTrustProposals('default',999,[],[])).toBe(0);
  expect(await present(engine,backend,kept.id)).not.toBeNull();
  expect(await engine.deletePurgedPageTrustProposals('default',201,[],[])).toBe(1);
  expect(await engine.deletePurgedPageTrustProposals('default',201,[],[])).toBe(0);
  return true;
});
