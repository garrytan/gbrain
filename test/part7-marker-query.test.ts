import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pageHoldsSql } from '../src/core/secret-store/marker-sql.ts';
import { listSecretHoldingPages } from '../src/core/engine-sql/secret-store.ts';

const root = resolve(import.meta.dir, '..');
const expected = `SELECT p.id, p.slug, p.body_storage = 'segmented' AS segmented, ${pageHoldsSql('p', '$3')} AS holds FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) FOR SHARE OF p`;

test('holding-page SQL uses the restored master helper through a finished-query leaf', () => {
  const source = readFileSync(resolve(root, 'src/core/engine-sql/secret-store.ts'), 'utf8');
  expect(source).toContain("import { HOLDING_PAGES_SQL } from '../secret-store/holding-pages-sql.ts'");
  expect(source).not.toContain('const HOLDING_PAGES_SQL =');
  const leaf = readFileSync(resolve(root, 'src/core/secret-store/holding-pages-sql.ts'), 'utf8');
  expect(leaf).toContain("import { pageHoldsSql } from './marker-sql.ts'");
  expect(leaf).toContain("${pageHoldsSql('p', '$3')}");
});

test('holding-page member preserves master SQL, binds, locks and normalized results', async () => {
  const calls: unknown[] = [];
  const slugs = ['notes/a', 'notes/a', 'notes/b'];
  const rows = await listSecretHoldingPages({ executeRaw: async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return [{ id: '42', slug: 'notes/a', segmented: true, holds: false }, { id: 43, slug: 'notes/b', segmented: false, holds: true }] as never;
  } }, 'source-a', slugs, 'ss_example');
  expect(calls).toEqual([{ sql: expected, params: ['source-a', slugs, 'ss_example'] }]);
  expect(expected.length).toBe(1330);
  expect(expected.match(/\$3/g)).toHaveLength(6);
  expect(rows).toEqual([{ id: 42, slug: 'notes/a', segmented: true, holds: false }, { id: 43, slug: 'notes/b', segmented: false, holds: true }]);
  expect(slugs).toEqual(['notes/a', 'notes/a', 'notes/b']);
});
