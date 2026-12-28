/** Contract: typed MCP log writes contribute to exact token lifetime usage and preserve fixed timestamps. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const token of ['fixture-token',null])parityTest(`MCP log append counts ${token?'named':'unnamed'} request rows`,{methods:['logMcpRequest']},async engine=>{
 await engine.logMcpRequest({token_name:token,agent_name:'fixture',operation:'recall',latency_ms:3,status:'ok',params:{nested:{value:1}},created_at:new Date('2020-01-01T00:00:00Z')});const rows=await engine.readMcpLifetimeUsage(token?[token]:[]);if(token){expect(Number(rows[0]!.requests)).toBe(1);expect(rows[0]!.last_used_at).toEqual(new Date('2020-01-01T00:00:00Z'));}else expect(rows).toEqual([]);return rows.map(r=>({count:Number(r.requests),last:r.last_used_at}));
});
