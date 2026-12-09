import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { readSegmentRegions } from '../src/core/engine-sql/segmented-regions.ts';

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
