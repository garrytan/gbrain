/** Contract: diagnostics describe fresh access state and stored feedback without changing them. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('access diagnostics report a readable empty member store', {methods:['isAccessStateUnreadable','listAccessMemberRows','readFeedbackStatus']}, async engine => {
  expect(await engine.isAccessStateUnreadable()).toBe(false);
  expect(await engine.listAccessMemberRows(false)).toEqual([]);
  expect(await engine.listAccessMemberRows(true)).toEqual([]);
  const status = await engine.readFeedbackStatus();
  expect(status.events).toBe(0);
  expect(status.ratings_explicit).toBe(0);
  expect(status.lowest).toEqual([]);
  expect(status.highest).toEqual([]);
  return status;
});
parityTest('feedback diagnostics count a stored event and explicit rating', {methods:['readFeedbackStatus']}, async engine => {
  await engine.putPage('notes/page',{type:'note',title:'Fixture',compiled_truth:'fixture'});
  await engine.insertRetrievalEvents([{id:'fixture-diagnostic',client_id:'fixture-client',op:'query',pages:[],links:[]}]);
  await engine.applyRetrievalRatings({eventId:'fixture-diagnostic',clientId:'fixture-client',signal:'explicit',alpha:0.5,targets:[{kind:'page',source_id:'default',key:'notes/page',rating:5,content_hash:null}]});
  const status = await engine.readFeedbackStatus();
  expect(status.events).toBe(1);
  expect(status.ratings_explicit).toBe(1);
  expect(status.weights_total).toBe(1);
  expect(status.highest).toEqual([{source_id:'default',slug:'notes/page',weight:0.75}]);
  expect(status.last_rating_at).toBeInstanceOf(Date);
  const {last_rating_at,...stable} = status;
  return stable;
});
