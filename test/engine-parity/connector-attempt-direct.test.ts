/** Contract: connector attempts preserve the first attempt and existing state fields per source incarnation. */
import {expect} from 'bun:test';
import {connectorStateKey,CONNECTOR_STATE_OP} from '../../src/core/engine-sql/connector-attempts.ts';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('connector attempt initializes state once and preserves the first timestamp',{methods:['recordConnectorSyncAttempt']},async engine=>{
 const source=(await engine.readSourceCheckoutRoot('default',null))!;
 const first='2025-01-01T00:00:00Z';
 expect(await engine.recordConnectorSyncAttempt('default',first,[{first_attempt_at:first,fixture:'kept'}])).toBe(true);
 expect(await engine.recordConnectorSyncAttempt('default','2025-02-01T00:00:00Z',[{fixture:'replaced'}])).toBe(true);
 const row=await engine.readOpCheckpointRecord(CONNECTOR_STATE_OP,connectorStateKey('default',source.incarnation!));
 expect(row!.completed_keys).toEqual([{first_attempt_at:first,fixture:'kept'}]);return row!.completed_keys;
});
parityTest('connector attempt fills an absent timestamp without replacing state and rejects missing sources',{methods:['recordConnectorSyncAttempt']},async(engine,backend)=>{
 await createSource(engine,backend,'work');const source=(await engine.readSourceCheckoutRoot('work',null))!;
 expect(await engine.recordConnectorSyncAttempt('work','2025-01-01T00:00:00Z',[{fixture:'kept'}])).toBe(true);
 expect(await engine.recordConnectorSyncAttempt('work','2025-02-01T00:00:00Z',[])).toBe(true);
 expect(await engine.recordConnectorSyncAttempt('missing','2025-02-01T00:00:00Z',[])).toBe(false);
 const row=await engine.readOpCheckpointRecord(CONNECTOR_STATE_OP,connectorStateKey('work',source.incarnation!));
 expect(row!.completed_keys).toEqual([{fixture:'kept',first_attempt_at:'2025-02-01T00:00:00Z'}]);return row!.completed_keys;
});
