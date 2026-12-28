/** Contract: fence retirement selects before-state rows absent from the incoming fence at the same row, claim and visibility. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('fence retirement keeps matching rows and returns replaced row preimages', {
  methods: ['listFenceRetireCandidates', 'insertFacts'],
}, async engine => {
  for (const [row_num, fact] of [[1,'Keep this claim'],[2,'Replace this claim']] as const) {
    await engine.insertFacts([{ fact, row_num, source:'fence', source_markdown_slug:'notes/fence', entity_slug:'notes/fence', visibility:'private' }], { source_id:'default' });
  }
  const rows = await engine.listFenceRetireCandidates({ sourceId:'default', slug:'notes/fence', incoming:JSON.stringify([{ row_num:1, fact:'Keep this claim', visibility:'private' },{ row_num:2, fact:'New claim', visibility:'private' }]) });
  expect(rows.map(r => ({ row_num:r.row_num, fact:r.fact, visibility:r.visibility }))).toEqual([{ row_num:2, fact:'Replace this claim', visibility:'private' }]);
  return rows.map(r => ({ row_num:r.row_num, fact:r.fact, visibility:r.visibility }));
});
parityTest('fence retirement excludes other pages, sources and unclaimed extractor rows', {
  methods: ['listFenceRetireCandidates', 'insertFacts'],
}, async engine => {
  await engine.insertFacts([{ fact:'Extractor claim', row_num:3, source:'cli:extract-conversation-facts:fixture', source_markdown_slug:'notes/fence', entity_slug:'notes/fence' }], { source_id:'default' });
  expect(await engine.listFenceRetireCandidates({ sourceId:'default', slug:'notes/fence', incoming:'[]' })).toEqual([]);
  expect(await engine.listFenceRetireCandidates({ sourceId:'other', slug:'notes/fence', incoming:'[]' })).toEqual([]);
  expect(await engine.listFenceRetireCandidates({ sourceId:'default', slug:'notes/absent', incoming:'[]' })).toEqual([]);
  return [];
});
