/**
 * extraction_pending pages its `pending` list by offset over a total order: stubs that share a
 * created_at (one extraction run) come newest id first, so every stub is listed exactly once.
 * Fails when: the list orders by created_at alone and an offset page skips or repeats a stub.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const INSERTED = ['07', '02', '11', '00', '09', '04', '13', '06', '01', '10', '03', '12', '05', '08'].map(n => `people/stub-${n}`);
const EXPECTED = [...INSERTED].reverse();

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: extraction_pending over tied created_at`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const list = async (params: Record<string, unknown>) => {
      const ctx = { engine, config: {} as never, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
      const out = await operationsByName.extraction_pending!.handler(ctx, { include: ['pending'], ...params }) as { pending: Array<{ slug: string }> };
      return out.pending.map(row => row.slug);
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      for (const slug of INSERTED) await importFromContent(engine, slug, `---\ntitle: ${slug}\ntype: person\nprovenance: auto-extracted\nstatus: unverified\n---\n\nStub for ${slug}.\n`, { noEmbed: true });
      await engine.executeRaw(`UPDATE pages SET created_at = '2026-01-15T12:00:00Z'`);
    }, 120_000);
    afterAll(async () => { await close(); });

    test('the whole list is newest id first within the tie', async () => {
      expect(await list({ limit: 100 })).toEqual(EXPECTED);
    });

    test('offset pages concatenate to the whole list', async () => {
      for (const size of [3, 5]) {
        const walked: string[] = [];
        for (let offset = 0; offset < INSERTED.length; offset += size) walked.push(...await list({ limit: size, offset }));
        expect(walked).toEqual(EXPECTED);
      }
    });

    test('rewriting rows between two pages neither skips nor repeats a stub', async () => {
      const first = await list({ limit: 7 });
      await engine.executeRaw(`UPDATE pages SET title = title WHERE slug = ANY($1::text[])`, [EXPECTED.slice(0, 4)]);
      expect([...first, ...await list({ limit: 7, offset: 7 })]).toEqual(EXPECTED);
    });
  });
}
