/** Contract: source creation preserves JSON; page-size holds retain source and slug filters. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('source creation preserves configuration and its exclusive lock has no read result', {
  methods: ['insertSource', 'readSourceRow', 'lockSourceForUpdate'],
}, async engine => {
  await engine.insertSource({ id: 'fixture-source', name: 'Fixture Source', local_path: '/fixture/repo', config: { nested: { active: true }, labels: ['fixture'] } });
  const row = await engine.readSourceRow('fixture-source');
  expect(row!.config).toEqual({ nested: { active: true }, labels: ['fixture'] });
  expect(row!.local_path).toBe('/fixture/repo');
  await engine.lockSourceForUpdate('fixture-source');
  await engine.lockSourceForUpdate('missing');
  return row;
});
parityTest('source creation reports duplicate id and name constraints without dropping their SQL fields', {
  methods: ['insertSource'],
}, async engine => {
  await engine.insertSource({ id: 'source-error-a', name: 'Source error A', local_path: null, config: {} });
  const refusal = async (row: { id: string; name: string }) => {
    try {
      await engine.insertSource({ ...row, local_path: null, config: {} });
      return null;
    } catch (error) {
      const e = error as { code?: unknown; constraint?: unknown; constraint_name?: unknown; table?: unknown; table_name?: unknown };
      return { code: e.code, constraint: e.constraint_name ?? e.constraint, table: e.table_name ?? e.table };
    }
  };
  const duplicateId = await refusal({ id: 'source-error-a', name: 'Source error B' });
  const duplicateName = await refusal({ id: 'source-error-b', name: 'Source error A' });
  expect(duplicateId).toEqual({ code: '23505', constraint: 'sources_pkey', table: 'sources' });
  expect(duplicateName).toEqual({ code: '23505', constraint: 'sources_name_key', table: 'sources' });
  return { duplicateId, duplicateName };
});
parityTest('source creation preserves SQL acceptance of source IDs outside the native record grammar', {
  methods: ['insertSource'],
  declines: [{ member: 'insertSource', option: 'a source ID outside the native source-record grammar' }],
}, async (engine, backend) => {
  const row = { id: 'Bad Id', name: 'SQL-only source ID', local_path: null, config: {} };
  if (backend === 'rust') {
    try {
      await engine.insertSource(row);
    } catch (error) {
      expect(error).toMatchObject({
        code: 'engine_capability_missing',
        reason: 'sources',
        detail: 'member=insertSource (a source ID outside the native source-record grammar) capability=sources outcome=none written=nothing',
      });
      throw error;
    }
    throw new Error('expected native source ID grammar refusal');
  }
  await engine.insertSource(row);
  return row.id;
});
parityTest('page embedding holds retain size source and slug filters', {
  methods: ['putPage', 'getPage', 'readPageSizeRows', 'holdPageEmbedding'],
}, async engine => {
  await engine.putPage('notes/size', { type: 'note', title: 'Size fixture', compiled_truth: 'fixture body', timeline: '' });
  const page = (await engine.getPage('notes/size'))!;
  expect(await engine.readPageSizeRows('default', 1000, null)).toEqual([]);
  expect((await engine.readPageSizeRows('default', 1, null)).map(r => r.slug)).toEqual(['notes/size']);
  await engine.holdPageEmbedding(Number(page.id), 'fixture_hold');
  await engine.holdPageEmbedding(Number(page.id), 'fixture_replaced');
  const rows = await engine.readPageSizeRows('default', 1000, ['notes/size']);
  expect(rows.map(r => ({ slug: r.slug, state: r.state, reason: r.reason }))).toEqual([{ slug: 'notes/size', state: 'held', reason: 'fixture_replaced' }]);
  expect(await engine.readPageSizeRows('missing', 1, null)).toEqual([]);
  expect(await engine.readPageSizeRows('default', 1, [])).toEqual([]);
  return rows.map(r => ({ ...r, bytes: Number(r.bytes) }));
});
