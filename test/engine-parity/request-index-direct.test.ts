/** Contract: installed healthy request indexes report ready in caller order, including repeated names; no names returns no rows. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('request index diagnostics report actual healthy installed indexes in requested order', {
  methods: ['readRequestIndexStates'],
}, async engine => {
  const names = ['persistence_requests_principal','persistence_requests_pending','persistence_requests_recovery'];
  const rows = await engine.readRequestIndexStates(names);
  expect(rows).toEqual(names.map(name => ({ name, valid:true, phase:null, blocks_done:null, blocks_total:null })));
  return rows;
});
parityTest('request index diagnostics preserve repeated healthy index names and accept an empty list', {
  methods: ['readRequestIndexStates'],
}, async engine => {
  expect(await engine.readRequestIndexStates([])).toEqual([]);
  const names = ['persistence_requests_pending','persistence_requests_pending'];
  const rows = await engine.readRequestIndexStates(names);
  expect(rows).toEqual(names.map(name => ({ name, valid:true, phase:null, blocks_done:null, blocks_total:null })));
  return rows;
});
