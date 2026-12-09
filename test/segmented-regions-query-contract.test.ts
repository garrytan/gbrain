import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { readSegmentRegions } from '../src/core/engine-sql/segmented-regions.ts';
import { segmentRegions } from '../src/core/search/dedup.ts';
import type { SearchResult } from '../src/core/types.ts';

test('segment regions resolve a missing page id once per scoped page', async () => {
  const lookedUp: Array<[string, string]> = [];
  const engine = {
    readLivePageIdBySlug: async (slug: string, source: string) => {
      lookedUp.push([slug, source]);
      return 7;
    },
    readSegmentRegions: async (hits: readonly { page_id: number; chunk_id: number }[]) => {
      expect(hits).toEqual([1, 2, 3].map(chunk_id => ({ page_id: 7, chunk_id })));
      return hits.map(hit => ({ chunk_id: hit.chunk_id, byte_start: hit.chunk_id * 100 }));
    },
  };
  const hits = [1, 2, 3].map(chunk_id => ({ slug: 'notes/shared', source_id: 'other', chunk_id }) as SearchResult);
  expect([...await segmentRegions(engine, hits)]).toEqual([[1, 100], [2, 200], [3, 300]]);
  expect(lookedUp).toEqual([['notes/shared', 'other']]);
});

test('segment regions skip the manifest query when this PostgreSQL role cannot read it', async () => {
  const statements: string[] = [];
  const db: Pick<BrainEngine, 'executeRaw'> = {
    executeRaw: async <T>(sql: string) => {
      statements.push(sql);
      if (sql.includes("has_table_privilege('page_body_manifest'")) return [{ readable: false, segmented: false }] as T[];
      throw new Error('the region query must not name page_body_manifest without its grant');
    },
  };
  const engine = { kind: 'postgres' as const, executeRaw: db.executeRaw } satisfies Pick<BrainEngine, 'kind' | 'executeRaw'>;
  expect(await readSegmentRegions(engine, db, [{ page_id: 1, chunk_id: 2 }])).toEqual([]);
  expect(statements).toHaveLength(1);
});

test('segment regions share the served chunk and live-manifest filters', async () => {
  const statements: string[] = [];
  const db: Pick<BrainEngine, 'executeRaw'> = {
    executeRaw: async <T>(sql: string) => {
      statements.push(sql);
      if (sql.includes("has_table_privilege('page_body_manifest'")) return [{ readable: true, segmented: false }] as T[];
      return [{ chunk_id: 2n, byte_start: 13n }] as T[];
    },
  };
  const engine = { kind: 'postgres' as const, executeRaw: db.executeRaw } satisfies Pick<BrainEngine, 'kind' | 'executeRaw'>;
  expect(await readSegmentRegions(engine, db, [{ page_id: 1, chunk_id: 2 }])).toEqual([{ chunk_id: 2, byte_start: 13 }]);
  expect(statements[1]).toContain('LEFT JOIN page_body_manifest m');
  expect(statements[1]).toContain('p.text_projection_revision = p.knowledge_revision');
  expect(statements[1]).toContain('cc.body_generation <= p.body_generation');
});
