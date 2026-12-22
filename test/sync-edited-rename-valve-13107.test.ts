/**
 * #13107: files renamed and edited in one commit keep their pages, and a real mass deletion is still withheld.
 *
 * 1. Protects: the mass-delete valve counts a deleted file only when its page really goes. A file moved and edited at once
 *    (Git pairs it and its identity is confirmed), or respelled at the same slug (`Note.md` to `note.md`), is one page that
 *    moves: same id, new content, no duplicate, however many move together.
 * 2. Fails when: such a sync leaves old copies beside the new pages, drops the edits, replaces the pages (new ids), or when
 *    a deletion escapes the valve because other files moved, new unrelated files arrived, or its new file did not land.
 * 3. Existing coverage: test/sync-inexact-rename-6729.test.ts pins which edited renames are confirmed; exact renames and
 *    plain mass deletions have their own suites (sync-pass-completion-6712, sync-reconcile-mass-delete).
 * 4. Real seams: performSync on a managed Git checkout, PGLite and Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { performSync } from '../src/commands/sync.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const EDIT = 'One more line.';
const body = (i: number, title = `Note ${i}`) => `---\ntitle: ${title}\ntype: note\n---\n${title} of acme-example. ${'Some text. '.repeat(30)}\n`;
const file = (root: string, name: string) => join(root, 'notes', name);
const sync = (engine: BrainEngine, root: string, extra = {}) => performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, concurrency: 1, ...extra } as never) as Promise<{
  status: string; renamed: number; added: number; deleted: number; deletes_withheld?: { count: number } }>;
const pages = async (engine: BrainEngine) => (await engine.executeRaw<{ id: number; slug: string; edited: boolean }>(
  `SELECT id::int AS id, slug, compiled_truth LIKE '%${EDIT}%' AS edited FROM pages WHERE source_id = 'default' AND deleted_at IS NULL AND slug LIKE 'notes/%' ORDER BY slug`));
const ids = async (engine: BrainEngine) => (await pages(engine)).map(p => p.id).sort((a, b) => a - b);
const move = (root: string, from: string, to: string) => {
  const text = readFileSync(file(root, from), 'utf8');
  renameSync(file(root, from), file(root, to)); writeFileSync(file(root, to), `${text}${EDIT}\n`);
};
const commit = (root: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', 'change'); };

for (const backend of testBackends()) describe(`[${backend}] renames with edits and the mass-delete valve (#13107)`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  /** `count` synced notes; `cap` lowers sync.max_deletes so a few deletions trip the valve. */
  const brain = (count: number, run: (b: { engine: BrainEngine; root: string }) => Promise<void>, cap?: number) => managedBrain(async ({ engine, root }) => {
    if (cap !== undefined) await engine.setConfig('sync.max_deletes', String(cap));
    await sync(engine, root);
    await run({ engine, root });
  }, { databaseUrl, setup: ({ root }) => {
    mkdirSync(join(root, 'notes'), { recursive: true });
    for (let i = 0; i < count; i++) writeFileSync(file(root, `Note${i}.md`), body(i));
    durableGitRepo(root, ['.']);
  } });

  test('a whole folder renamed and edited in one commit keeps every page', () => brain(25, async ({ engine, root }) => {
    const before = await ids(engine);
    for (let i = 0; i < 25; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
    commit(root);
    expect(await sync(engine, root)).toMatchObject({ status: 'synced', renamed: 25, added: 0, deleted: 0 });
    expect(await ids(engine)).toEqual(before);
    expect((await pages(engine)).every(p => p.edited && p.slug.startsWith('notes/moved-'))).toBe(true);
    expect((await sync(engine, root)).status).toBe('up_to_date');
  }), 240_000);

  test('files respelled and edited keep their pages and take the edits, also with no synced commit to compare', () => brain(6, async ({ engine, root }) => {
    const before = await ids(engine);
    for (let i = 0; i < 6; i++) move(root, `Note${i}.md`, `note${i}.md`);
    commit(root);
    await sync(engine, root);
    expect(await ids(engine)).toEqual(before);
    expect((await pages(engine)).every(p => p.edited)).toBe(true);

    for (let i = 0; i < 6; i++) { renameSync(file(root, `note${i}.md`), file(root, `NOTE${i}.md`)); writeFileSync(file(root, `NOTE${i}.md`), body(i)); }
    commit(root);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`UPDATE sources SET last_commit = NULL WHERE id = 'default'`), TEST_WRITE_ATTRIBUTION));
    await sync(engine, root);
    expect(await ids(engine)).toEqual(before);
    expect((await pages(engine)).some(p => p.edited)).toBe(false);
  }, 2), 240_000);

  test('staged edited renames keep their pages in a working-tree sync', () => brain(6, async ({ engine, root }) => {
    const before = await ids(engine);
    for (let i = 0; i < 6; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
    git(root, 'add', '-A');
    await sync(engine, root, { workingTree: true });
    expect(await ids(engine)).toEqual(before);
    expect((await pages(engine)).every(p => p.edited && p.slug.startsWith('notes/moved-'))).toBe(true);
  }, 2), 240_000);

  test('a mass deletion is withheld, alone, beside edited renames and beside unrelated new files', () => brain(12, async ({ engine, root }) => {
    const before = await ids(engine);
    for (let i = 0; i < 4; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
    for (let i = 4; i < 8; i++) rmSync(file(root, `Note${i}.md`));
    commit(root);
    expect(await sync(engine, root)).toMatchObject({ renamed: 4, deleted: 0, deletes_withheld: { count: 4 } });
    expect(await ids(engine)).toEqual(before);

    for (let i = 8; i < 12; i++) { rmSync(file(root, `Note${i}.md`)); writeFileSync(file(root, `other-${i}.md`), `---\ntitle: Other ${i}\ntype: note\n---\nSomething else entirely about fund-a, number ${i}.\n`); }
    commit(root);
    expect(await sync(engine, root)).toMatchObject({ added: 4, deleted: 0, deletes_withheld: { count: 8 } });
    expect(await ids(engine)).toEqual(expect.arrayContaining(before));
  }, 2), 240_000);

  test.each([0, 6])('an edited rename whose new name another page already has still counts as a deletion (%d of 8 at the same slug)', same => brain(8, async ({ engine, root }) => {
    const before = await ids(engine);
    // `same` targets land on a slug a page without a file holds; the others on the fold of one, which is only seen when the batch is built.
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      for (let i = 0; i < 8; i++) {
        await tx.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', $1, 'note', $2, 'Written by hand.', '', '{}'::jsonb)`,
          [i < same ? `notes/moved-${i}` : `notes/moved--${i}`, `Taken ${i}`]);
      }
    }, TEST_WRITE_ATTRIBUTION));
    for (let i = 0; i < 8; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
    commit(root);
    const result = await sync(engine, root);
    expect(result.deleted).toBe(0);
    expect(result.deletes_withheld?.count).toBe(8);
    expect(await ids(engine)).toEqual(expect.arrayContaining(before));
  }, 2), 240_000);
});
