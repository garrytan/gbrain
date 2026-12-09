/** Contract: diagnostics distinguish live and removed members and stored feedback without changing them. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('access diagnostics report readable state and exclude removed members unless requested', {methods:['isAccessStateUnreadable','listAccessMemberRows']}, async (engine, backend) => {
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('listAccessMemberRows').brain;
    await brain.insertAccessMember({ id: 'live-member', displayName: 'Live', email: null, kind: 'person', groups: [], bindTokenId: null });
    await brain.insertAccessMember({ id: 'removed-member', displayName: 'Removed', email: null, kind: 'person', groups: [], bindTokenId: null });
    await brain.tombstoneAccessMember('removed-member');
  } else {
    await engine.executeRaw("INSERT INTO access_members(id,display_name,kind) VALUES('live-member','Live','person'),('removed-member','Removed','person')");
    await engine.executeRaw("UPDATE access_members SET tombstoned_at=now() WHERE id='removed-member'");
  }
  expect(await engine.isAccessStateUnreadable()).toBe(false);
  const live = await engine.listAccessMemberRows(false);
  const all = await engine.listAccessMemberRows(true);
  expect(live.map(row => row.id)).toEqual(['live-member']);
  expect(all.map(row => row.id).sort()).toEqual(['live-member', 'removed-member']);
  return { live: live.map(row => row.id), all: all.map(row => row.id).sort() };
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
