/** SQL inventories real constraints; the KV engine must refuse the exact catalog member without changing populated pages. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

parityTest('foreign-key inventory returns real SQL page constraints or the exact KV catalog stop before mutation', {
  methods: ['listCatalogForeignKeys'],
}, async (engine) => {
  const slug = 'notes/catalog-control';
  await engine.putPage(slug, { type: 'note', title: 'Catalog control', compiled_truth: 'Keep this page unchanged.', timeline: '' });
  const before = await engine.getPage(slug, { sourceId: 'default' });
  const rows = await engine.listCatalogForeignKeys();
  expect(rows.some(row => row.child === 'content_chunks' && row.parent === 'pages'
    && row.childColumns.includes('page_id') && row.parentColumns.includes('id'))).toBe(true);
  expect(rows.length).toBeGreaterThan(0);
  expect(await engine.getPage(slug, { sourceId: 'default' })).toEqual(before);
  return { pageForeignKeyPresent: true };
});
