/**
 * resolve_slugs breaks equal title similarity by slug, so the five suggestions are the same on
 * every call and on every copy of the same brain.
 * Fails when: the fuzzy query orders by similarity alone and LIMIT 5 keeps whichever tied pages
 * the scan reaches first.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const INSERTED = ['07', '02', '11', '00', '09', '04', '13', '06', '01', '10', '03', '12', '05', '08'].map(n => `notes/tie-${n}`);
const EXPECTED = [...INSERTED].sort().slice(0, 5);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: resolve_slugs over tied similarity`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const resolve = async () => {
      const ctx = { engine, config: {} as never, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
      return await operationsByName.resolve_slugs!.handler(ctx, { partial: 'Quarterly Review' }) as string[];
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      for (const slug of INSERTED) await engine.putPage(slug, { type: 'note', title: 'Quarterly Review', compiled_truth: slug, frontmatter: {} });
    }, 120_000);
    afterAll(async () => { await close(); });

    test('the five suggestions are the first five tied slugs', async () => {
      expect(await resolve()).toEqual(EXPECTED);
    });

    test('rows rewritten between two calls do not change the answer', async () => {
      await engine.executeRaw(`UPDATE pages SET title = title WHERE slug = ANY($1::text[])`, [EXPECTED.slice(0, 3)]);
      expect(await resolve()).toEqual(EXPECTED);
    });
  });
}
