/** Contract: fact fingerprints retain input order and normalization; page titles retain source filtering. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('fact fingerprints normalize ASCII whitespace and retain duplicates and order', {
  methods: ['computeFactFingerprints'],
}, async engine => {
  const rows = await engine.computeFactFingerprints([' Fixture claim ', 'fixture\tclaim', 'different', ' Fixture claim ']);
  expect(rows.length).toBe(4);
  expect(rows[0]).toBe(rows[1]);
  expect(rows[3]).toBe(rows[0]);
  expect(rows[2]).not.toBe(rows[0]);
  expect(await engine.computeFactFingerprints([])).toEqual([]);
  return rows;
});
parityTest('live page title lookup is source scoped and omits absent slugs', {
  methods: ['listLivePageTitles', 'putPage'],
}, async engine => {
  await engine.putPage('notes/title', { type: 'note', title: 'Title fixture', compiled_truth: 'body', timeline: '' });
  const rows = await engine.listLivePageTitles('default', ['notes/title', 'notes/missing']);
  expect(rows).toEqual([{ slug: 'notes/title', title: 'Title fixture' }]);
  expect(await engine.listLivePageTitles('missing', ['notes/title'])).toEqual([]);
  expect(await engine.listLivePageTitles('default', [])).toEqual([]);
  return rows;
});
