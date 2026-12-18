/**
 * list_pages keyset paging over several sources: slugs are unique per source only, so the
 * continuation carries the last row's source_id (`updated_after_source_id`) next to its
 * updated_at and slug. Following `next` from the response returns every page exactly once
 * when pages in two sources share a slug and an updated_at, wherever a page boundary falls.
 * Fails when: the keyset compares (updated_at, slug) alone, so a boundary between two
 * same-slug pages skips the second one, or `next` omits the source.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { listingTruncatedNotice, type ListPagesPagination } from '../src/core/ops/list-pages-pagination.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

type Row = { slug: string; source_id: string; updated_at_iso: string };
const SLUGS = ['notes/a', 'notes/b', 'notes/c'];
const EXPECTED = SLUGS.flatMap(slug => [`beta:${slug}`, `default:${slug}`]);
const keys = (rows: Row[]) => rows.map(row => `${row.source_id}:${row.slug}`);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: list_pages keyset over same-slug pages in two sources`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const call = async (params: Record<string, unknown>) => {
      let pagination: ListPagesPagination | undefined;
      const ctx = { engine, config: {} as never, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: 'default',
        emitResponseMeta: (key: string, value: unknown) => { if (key === 'pagination') pagination = value as ListPagesPagination; } } as unknown as OperationContext;
      const rows = await operationsByName.list_pages!.handler(ctx, { source_id: '__all__', ...params }) as Row[];
      return { rows, pagination: pagination! };
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES ('beta', 'beta', '{}')`);
      for (const sourceId of ['default', 'beta']) {
        for (const slug of SLUGS) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${sourceId} ${slug}`, frontmatter: {} }, { sourceId });
      }
      await engine.executeRaw(`UPDATE pages SET updated_at = '2026-01-15T12:00:00.123456Z'`);
    }, 120_000);
    afterAll(async () => { await close(); });

    for (const limit of [1, 2, 3, 4, 5]) {
      test(`following next with limit ${limit} returns every page once`, async () => {
        const walked: string[] = [];
        let params: Record<string, unknown> = { sort: 'updated_asc', limit };
        for (let calls = 0; calls < 20; calls++) {
          const { rows, pagination } = await call(params);
          walked.push(...keys(rows));
          if (!pagination.truncated) break;
          params = { ...params, ...pagination.next };
        }
        expect(walked).toEqual(EXPECTED);
      });
    }

    test('the listing_truncated notice continues after the last row, source included', async () => {
      const { rows, pagination } = await call({ sort: 'updated_asc', limit: 3 });
      const last = rows[rows.length - 1]!;
      expect(listingTruncatedNotice(pagination, { source_id: '__all__', limit: 3 })?.fix?.mcp?.arguments).toEqual({
        source_id: '__all__', limit: 3, sort: 'updated_asc',
        updated_after: '2026-01-15T12:00:00.123456Z', updated_after_slug: last.slug, updated_after_source_id: last.source_id,
      });
    });

    test('a cursor without a source id keeps the slug-only comparison', async () => {
      const { rows } = await call({ limit: 10, updated_after: '2026-01-15T12:00:00.123456Z', updated_after_slug: 'notes/b' });
      expect(keys(rows)).toEqual(['beta:notes/c', 'default:notes/c']);
    });

    test('a source id without the slug and time is refused', async () => {
      await expect(call({ limit: 10, updated_after_source_id: 'beta' })).rejects.toThrow(/updated_after_slug/);
    });
  });
}
