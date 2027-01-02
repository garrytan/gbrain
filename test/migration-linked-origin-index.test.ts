/**
 * v368: the index of the pages that name a page with a link in `derived_from`. Before a private page is purged, the pages
 * that link to it are looked for (repair/private-labels.ts `dependentsSql('remove')`), and a link can be written in many ways.
 *
 * The migration is found by its name, never by its number: the number is confirmed at landing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { dependentsSql } from '../src/core/repair/private-labels.ts';
import { MIGRATIONS } from '../src/core/schema-migrations/registry.generated.ts';
import { LINKED_ORIGIN_INDEX } from '../src/core/search/declared-origins.ts';
import { readHonorAliases, withoutCallerAccess } from '../src/core/search/private-visibility.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const migration = MIGRATIONS.find(m => m.name === 'pages_linked_origin_index')!;
const NAME = LINKED_ORIGIN_INDEX.name;

test('it is built outside a transaction, and stays unrecorded while another session builds it', async () => {
  expect(migration).toMatchObject({ idempotent: true, transaction: false, sql: '' });
  const engine = { kind: 'postgres', executeRaw: async (sql: string) => sql.includes('pg_stat_progress_create_index') ? [{ valid: false, building: true }] : [] } as unknown as BrainEngine;
  await expect(migration.handler!(engine)).rejects.toThrow(`${NAME} is being built by another session`);
});

for (const backend of testBackends()) describe(`the index of derived_from links (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const state = async () => (await engine.executeRaw<{ oid: string; valid: boolean }>('SELECT i.indexrelid::text AS oid, i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass($1)', [NAME]))[0];
  const found = () => withoutCallerAccess(async () => {
    await readHonorAliases(engine);
    const params = [[1], ['default'], ['memos/plan'], ['']];
    const rows = await engine.executeRaw<{ id: number }>(dependentsSql('remove'), params, { jitOff: true });
    const plan = JSON.stringify(await engine.executeRaw(`EXPLAIN ${dependentsSql('remove')}`, params, { jitOff: true }));
    return { ids: rows.map(row => Number(row.id)), isUsed: plan.includes(NAME) };
  });
  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw(`INSERT INTO pages (id, source_id, slug, type, title, compiled_truth, frontmatter)
      SELECT g, 'default', CASE g WHEN 1 THEN 'memos/plan' ELSE 'digests/d-' || g END, 'note', 'P' || g, 'x',
        CASE WHEN g = 1 THEN '{"visibility":"private"}'::jsonb WHEN g = 2 THEN '{"derived_from":["[[memos/plan|The plan]]"]}' WHEN g = 3 THEN '{"derived_from":[["memos/plan"]]}'
          WHEN g = 4 THEN '{"derived_from":"[The plan](../memos/plan.md)"}' WHEN g = 5 THEN '{"derived_from":["[[memos/other]]"]}' ELSE jsonb_build_object('derived_from', jsonb_build_array('digests/d-' || g + 1)) END
      FROM generate_series(1, 4000) g`);
    await engine.executeRaw('ANALYZE pages');
  }, 240_000);
  afterAll(async () => { await close?.(); });

  test('a new brain has it, a valid one is left alone, a missing or broken one is built, and the answer is the same without it', async () => {
    const first = await state();
    expect(first?.valid).toBe(true);
    await migration.handler!(engine);
    expect(await state()).toEqual(first!);
    expect(await found()).toEqual({ ids: [2, 3, 4], isUsed: true });
    await engine.executeRaw(`DROP INDEX ${NAME}`);
    expect(await found()).toEqual({ ids: [2, 3, 4], isUsed: false });
    await migration.handler!(engine);
    expect((await state())?.valid).toBe(true);
    if (backend === 'postgres') {
      await engine.executeRaw('UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)', [NAME]);
      await migration.handler!(engine);
      expect((await state())?.valid).toBe(true);
    }
    expect(await found()).toEqual({ ids: [2, 3, 4], isUsed: true });
  });
});
