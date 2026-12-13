/**
 * Managed `gbrain import` of two files whose names give one slug.
 *
 * 1. Protects: the refusal names both files and says what to do, as the unmanaged
 *    import's slug_collision warning does; the page keeps the first file's text.
 * 2. Fails when: the managed path answers only "The imported path no longer names
 *    the accepted page.", on every retry, with nothing to act on.
 * 3. Runs on PGLite, and on Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { testBackends, requirePostgresTestDatabase } from './helpers/test-backends.ts';

for (const backend of testBackends()) describe(`[${backend}] managed import slug collision`, () => {
  test('the refused file is reported with the file that holds the page and a way out', () => managedBrain(async ({ engine, root }) => {
    const folder = join(root, '..', 'incoming');
    mkdirSync(folder);
    const run = () => runImport(engine, [folder, '--no-embed', '--source', 'default', '--allow-noncanonical-root']);
    writeFileSync(join(folder, 'project plan.md'), '---\ntype: note\n---\n\nThe first file.\n');
    expect((await run()).failures).toEqual([]);
    await settleManagedGitEffects(engine);

    writeFileSync(join(folder, 'project-plan.md'), '---\ntype: note\n---\n\nThe second file.\n');
    const { failures } = await run();

    expect(failures.map(f => f.path)).toEqual(['project-plan.md']);
    expect(failures[0]!.error).toContain('project plan.md and project-plan.md both map to project-plan');
    expect(failures[0]!.error).toContain('Rename');
    const page = await engine.getPage('project-plan', { sourceId: 'default' });
    expect(page!.compiled_truth).toContain('The first file.');
  }, backend === 'postgres' ? { databaseUrl: requirePostgresTestDatabase() } : {}), 120_000);
});
