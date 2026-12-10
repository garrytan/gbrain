/** Contract: rule changes preserve source scope; coverage replacement retains pending entries. Restamp contention is not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('rule mutation and invalid coverage replacement preserve pending coverage',{methods:['applyAccessRuleChanges','replaceAccessInvalidCoverage']},async engine=>{
 await engine.ensureAccessPolicyState('default');await engine.applyAccessRuleChanges('default',{remove:[],insert:[{rule_id:'fixture',prefix:'notes/',readable_by:['world'],covers_derived:true}],pending:['notes/'],revision:1,actor:'fixture'});
 expect((await engine.listAccessRules('default')).length).toBe(1);await engine.replaceAccessInvalidCoverage('default',['other/'],{reason:'fixture'});expect((await engine.listAccessCoverage('default')).map(r=>[r.reason,r.prefix])).toEqual([['invalid','other/'],['pending','notes/']]);await engine.replaceAccessInvalidCoverage('default',[],null);expect((await engine.listAccessCoverage('default')).map(r=>r.reason)).toEqual(['pending']);await engine.applyAccessRuleChanges('default',{remove:['fixture'],insert:[],pending:[],revision:2,actor:'fixture'});expect(await engine.listAccessRules('default')).toEqual([]);return true;
});
parityTest('empty restamp window and final pass clear pending prefixes without inventing pages',{methods:['restampAccessWindow','finishAccessRestamp','applyAccessRuleChanges']},async engine=>{
 await engine.ensureAccessPolicyState('default');await engine.applyAccessRuleChanges('default',{remove:[],insert:[],pending:['notes/'],revision:1,actor:'fixture'});expect(await engine.restampAccessWindow('default',0,10)).toEqual({last:null,scanned:0,changed:0});expect(await engine.finishAccessRestamp('default')).toBe(0);expect(await engine.listAccessCoverage('default')).toEqual([]);return true;
});
