/** Contract: revision writes support exact lookup, bounded application and exact approval. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('revision insertion preserves JSON and revision selector order',{methods:['insertAccessPolicyRevision']},async engine=>{
 await engine.ensureAccessPolicyState('default');
 for(const revision of [1,2])await engine.insertAccessPolicyRevision({source_id:'default',revision,rules:[{prefix:'notes/',readable_by:['world']}],digest:'fixture-'+revision,change_kind:'unchanged',origin:'fixture',operation_id:'fixture-op-'+revision,proposed_by:null,approved_by:null,approved:false});
 const rows=await engine.readAccessPolicyRevisions({by:'recent',sourceId:'default',limit:2});expect(rows.map(r=>Number(r.revision))).toEqual([2,1]);expect(rows[0]!.rules).toEqual([{prefix:'notes/',readable_by:['world']}]);expect(rows[0]!.created_at).toBeInstanceOf(Date);const exact=await engine.readAccessPolicyRevisions({by:'operation',operationId:'fixture-op-1'});expect(exact.map(r=>Number(r.revision))).toEqual([1]);return rows.map(r=>({revision:Number(r.revision),rules:r.rules}));
});
parityTest('revision application bound and exact approval update only selected marks',{methods:['insertAccessPolicyRevision','markAccessRevisionsApplied','approveAccessPolicyRevision']},async engine=>{
 await engine.ensureAccessPolicyState('default');
 for(const revision of [1,2])await engine.insertAccessPolicyRevision({source_id:'default',revision,rules:[],digest:'fixture-'+revision,change_kind:'unchanged',origin:'fixture',operation_id:revision===2?'fixture-marks':null,proposed_by:null,approved_by:null,approved:false});
 await engine.markAccessRevisionsApplied('default',1);await engine.approveAccessPolicyRevision('default',2,'fixture');expect(await engine.readAccessPolicyMarks('default')).toEqual({applied:1,approved:2});const operation=await engine.readAccessPolicyMarks('default','fixture-marks');expect(operation.operation?.applied_at).toBeNull();expect(operation.operation?.approved_at).toBeInstanceOf(Date);await engine.markAccessRevisionsApplied('default');expect(await engine.readAccessPolicyMarks('default')).toEqual({applied:2,approved:2});return await engine.readAccessPolicyMarks('default');
});
