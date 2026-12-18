/**
 * list_pages sort=created_desc is a total order: pages that share a created_at (a bulk import
 * stamps one now() per transaction) come newest id first, so offset paging returns every
 * page exactly once.
 * Fails when: created_desc orders by created_at alone and tied rows come back in heap order,
 * which changes with any row update and with LIMIT/OFFSET.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

// Insertion order is neither ascending nor descending, so heap order cannot pass for the tie-break.
const INSERTED = ['07', '02', '11', '00', '09', '04', '13', '06', '01', '10', '03', '12', '05', '08'].map(n => `notes/tie-${n}`);
const EXPECTED = [...INSERTED].reverse();

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: list_pages created_desc over tied created_at`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const list = async (params: Record<string, unknown>) => {
      const ctx = { engine, config: {} as never, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
      const rows = await operationsByName.list_pages!.handler(ctx, { sort: 'created_desc', ...params }) as Array<{ slug: string }>;
      return rows.map(row => row.slug);
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      for (const slug of INSERTED) await engine.putPage(slug, { type: 'note', title: 'Tie', compiled_truth: slug, frontmatter: {} });
      await engine.executeRaw(`UPDATE pages SET created_at = '2026-01-15T12:00:00Z'`);
    }, 120_000);
    afterAll(async () => { await close(); });

    test('the whole listing is newest id first within the tie', async () => {
      expect(await list({ limit: 100 })).toEqual(EXPECTED);
    });

    test('offset pages concatenate to the whole listing', async () => {
      for (const size of [3, 5]) {
        const walked: string[] = [];
        for (let offset = 0; offset < INSERTED.length; offset += size) walked.push(...await list({ limit: size, offset }));
        expect(walked).toEqual(EXPECTED);
      }
    });

    test('rewriting rows between two pages neither skips nor repeats a page', async () => {
      const first = await list({ limit: 7 });
      await engine.executeRaw(`UPDATE pages SET title = title WHERE slug = ANY($1::text[])`, [EXPECTED.slice(0, 4)]);
      expect([...first, ...await list({ limit: 7, offset: 7 })]).toEqual(EXPECTED);
    });
  });
}
