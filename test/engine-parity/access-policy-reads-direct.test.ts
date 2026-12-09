/** Contract: policy readers preserve source scope, rule order, revision selectors and fresh-state answers. */
import {expect} from 'bun:test';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('fresh policy reads return empty state and exact missing-operation marks',{methods:['listAccessRules','readAccessPolicyRevisions','listAccessCoverage','readAccessStateUnreadable','hasAccessPolicyState','readAccessPolicyMarks']},async engine=>{
 expect(await engine.listAccessRules('default')).toEqual([]);expect(await engine.readAccessPolicyRevisions({by:'latest',sourceId:'default'})).toEqual([]);expect(await engine.listAccessCoverage('default')).toEqual([]);expect(await engine.readAccessStateUnreadable()).toBe(false);expect(await engine.hasAccessPolicyState('default')).toBe(false);const marks=await engine.readAccessPolicyMarks('default','missing');expect(marks).toEqual({applied:null,approved:null,operation:null});return marks;
});
parityTest('policy reads preserve populated rule order and source state',{methods:['listAccessRules','listAccessCoverage','hasAccessPolicyState']},async(engine,backend)=>{
 if(backend==='rust'){
  const brain=(engine as RustEngine).openStore('listAccessRules').brain;await brain.ensureAccessPolicyState('default');await brain.applyAccessRuleChanges('default',{remove:[],insert:[{rule_id:'fixture-z',prefix:'notes/z',readable_by:['world'],covers_derived:false},{rule_id:'fixture-a',prefix:'notes/a',readable_by:['world'],covers_derived:true}],pending:['notes/z'],revision:2,actor:'fixture'});
 }else{
  await engine.executeRaw('INSERT INTO access_policy_state(source_id) VALUES($1)',['default']);
  for(const [id,prefix,covers] of [['fixture-z','notes/z',false],['fixture-a','notes/a',true]])await engine.executeRaw('INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision,created_by,covers_derived) VALUES($1,$2,$3,$4::text[],2,$5,$6)',['default',id,prefix,['world'],'fixture',covers]);
  await engine.executeRaw("INSERT INTO access_pending_coverage(source_id,prefix,reason,revision) VALUES($1,$2,'pending',2)",['default','notes/z']);
 }
 const rows=await engine.listAccessRules('default');expect(rows).toEqual([{rule_id:'fixture-a',prefix:'notes/a',readable_by:['world'],covers_derived:true},{rule_id:'fixture-z',prefix:'notes/z',readable_by:['world'],covers_derived:false}]);expect(await engine.listAccessRules('missing')).toEqual([]);expect(await engine.hasAccessPolicyState('default')).toBe(true);expect(await engine.hasAccessPolicyState('missing')).toBe(false);const coverage=await engine.listAccessCoverage('default');expect(coverage.map(r=>({prefix:r.prefix,reason:r.reason,revision:Number(r.revision)}))).toEqual([{prefix:'notes/z',reason:'pending',revision:2}]);return rows;
});
