/** Contract: English lexical helpers preserve stems, empty inputs and 1-based term positions. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('word lexemes stem English words and preserve empty or stopword entries',{methods:['wordLexemes']},async engine=>{
 expect(await engine.wordLexemes([])).toEqual(new Map());
 const rows=await engine.wordLexemes(['running','cats','the','']);
 expect(rows.get('running')).toEqual(['run']);expect(rows.get('cats')).toEqual(['cat']);
 expect(rows.get('the')).toEqual([]);expect(rows.get('')).toEqual([]);
 return [...rows];
});
parityTest('head stem matches use query term positions and retain unmatched heads',{methods:['matchHeadStems']},async engine=>{
 expect(await engine.matchHeadStems([],['running'])).toEqual([]);
 const rows=await engine.matchHeadStems(['running cats','unrelated'],['cat','run','dog']);
 expect(rows).toEqual([{h:'running cats',i:[1,2]},{h:'unrelated',i:[]}]);
 expect(await engine.matchHeadStems(['running'],[])).toEqual([{h:'running',i:[]}]);
 return rows;
});
