/** Contract: token lifetime totals count explicit fixture requests and filter token names. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function seed(engine:BrainEngine,backend:string,token:string,at:string){
  if(backend==='rust') await (engine as RustEngine).openStore('readMcpLifetimeUsage').brain.logMcpRequest({token_name:token,operation:'fixture',status:'success',created_at:at});
  else await engine.executeRaw('INSERT INTO mcp_request_log(token_name,operation,status,created_at) VALUES ($1,$2,$3,$4)',[token,'fixture','success',at]);
}
parityTest('lifetime usage returns no rows for missing tokens or empty filters',{methods:['readMcpLifetimeUsage']},async engine=>{
  expect(await engine.readMcpLifetimeUsage([])).toEqual([]);
  expect(await engine.readMcpLifetimeUsage(['fixture-missing'])).toEqual([]);
  return [];
});
parityTest('lifetime usage totals selected tokens and returns newest request time',{methods:['readMcpLifetimeUsage']},async (engine,backend)=>{
  await seed(engine,backend,'fixture-b','2025-01-01T00:00:00Z');
  await seed(engine,backend,'fixture-a','2025-01-02T00:00:00Z');
  await seed(engine,backend,'fixture-b','2025-01-03T00:00:00Z');
  const rows=await engine.readMcpLifetimeUsage(['fixture-b','fixture-a']);
  expect(rows.map(r=>[r.token_name,r.requests])).toEqual([['fixture-a',1],['fixture-b',2]]);
  expect((rows[1]!.last_used_at as Date).toISOString()).toBe('2025-01-03T00:00:00.000Z');
  expect((await engine.readMcpLifetimeUsage(['fixture-a'])).map(r=>r.requests)).toEqual([1]);
  return rows;
});
