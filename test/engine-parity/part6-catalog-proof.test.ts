/** SQL inventories real constraints; the KV engine must refuse the exact catalog member without changing populated pages. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

parityTest('foreign-key inventory returns real SQL page constraints or the exact KV catalog stop before mutation', {
  methods: ['listCatalogForeignKeys'],
}, async (engine, backend) => {
  const slug = 'notes/catalog-control';
  await engine.putPage(slug, { type: 'note', title: 'Catalog control', compiled_truth: 'Keep this page unchanged.', timeline: '' });
  const before = await engine.getPage(slug, { sourceId: 'default' });
  if (backend === 'rust') {
    try {
      await engine.listCatalogForeignKeys();
    } catch (error) {
      expect(error).toMatchObject({
        code: 'engine_capability_missing',
        reason: 'raw_sql',
        detail: "member=listCatalogForeignKeys (the store checks each family's references in code and keeps no list of them) capability=raw_sql outcome=none written=nothing owner=\"part 6\" due=\"2026-12-22T07:59:59Z\"",
      });
      expect(await engine.getPage(slug, { sourceId: 'default' })).toEqual(before);
      throw error;
    }
    throw new Error('listCatalogForeignKeys must return the documented named KV refusal');
  }
  const rows = await engine.listCatalogForeignKeys();
  expect(rows.some(row => row.child === 'content_chunks' && row.parent === 'pages'
    && row.childColumns.includes('page_id') && row.parentColumns.includes('id'))).toBe(true);
  expect(rows.length).toBeGreaterThan(0);
  expect(await engine.getPage(slug, { sourceId: 'default' })).toEqual(before);
  return { pageForeignKeyPresent: true };
});
