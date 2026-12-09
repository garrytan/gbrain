/** Contract: derivation recording deduplicates repeated input edges and preserves exact frontier identity. */
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const empty of [false,true])parityTest(`derivation edges preserve ${empty?'empty':'duplicate'} input sets`,{methods:['recordDerivationEdges']},async(engine,backend)=>{
 const derived={table:'facts',id:'20'},input={table:'facts',id:'10'};await engine.recordDerivationEdges(derived,'default',empty?[]:[input,input]);await engine.recordDerivationEdges(derived,'default',empty?[]:[input]);const read=(frontier:typeof input[])=>backend==='rust'?(engine as RustEngine).openStore('recordDerivationEdges').brain.listDerivedRows({frontier,limit:10}):engine.listDerivedRows(frontier,10);const rows=await read([input]);expect(rows).toEqual(empty?[]:[{derived_table:'facts',derived_id:'20'}]);expect(await read([{table:'facts',id:'missing'}])).toEqual([]);return rows;
});
