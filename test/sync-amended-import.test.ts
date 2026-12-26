import { afterAll, beforeAll, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverManagedSync } from '../src/core/persistence/sync-discovery.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { git, note, OPTS } from './helpers/moving-head-pass.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';

let db: Awaited<ReturnType<typeof isolatedSharedSkillsEngine>>;
beforeAll(async () => { db = await isolatedSharedSkillsEngine(); }, 120_000);
afterAll(async () => { await db?.close(); });

test('a managed pass withdraws a note imported by a partial pass when its commit is amended', () =>
  managedBrain(async ({ engine, root }) => {
    const sync = () => performManagedSync(engine, OPTS);
    expect((await sync()).status).toBe('first_sync');
    for (const name of ['draft', 'later']) writeFileSync(join(root, name + '.md'), note(name, name));
    git(root, 'add', 'draft.md', 'later.md');
    git(root, 'commit', '-qm', 'add two notes');

    expect(await performManagedSync(engine, OPTS, { maxPages: 1, maxMs: 120_000 }))
      .toMatchObject({ status: 'partial', filesImported: 1 });
    const page = (slug: string) => engine.getPage(slug, { sourceId: OPTS.sourceId });
    expect((await page('draft'))?.slug).toBe('draft');
    git(root, 'rm', '-q', 'draft.md');
    git(root, 'commit', '--amend', '--no-edit', '-q');

    const preview = await discoverManagedSync(engine, { ...OPTS, full: true, dryRun: true });
    expect(preview.entries.filter(entry => entry.action === 'delete').map(entry => entry.path)).toEqual(['draft.md']);
    await sync();
    expect(await page('draft')).toBeNull();
    expect((await page('later'))?.slug).toBe('later');
    expect((await sync()).status).toBe('up_to_date');
  }, {
    open: async () => ({ engine: db.engine, close: async () => {} }),
    setup: ({ root }) => {
      git(root, 'init', '-q');
      writeFileSync(join(root, 'kept.md'), note('Kept', 'Stays in both commits.'));
      git(root, 'add', 'kept.md');
      git(root, 'commit', '-qm', 'seed');
    },
  }), 120_000);
