/** #13034: a classic sync keeps the pages of `storage.db_only` folders when their files leave Git or the disk. PGLite, and Postgres when DATABASE_URL is set. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { scanMissingRecordedFiles } from '../src/core/persistence/detached-pages.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...a], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
const note = (title: string) => `---\ntitle: ${title}\ntype: note\n---\nThe text of ${title}.\n`;
const put = (repo: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); }
};
const commit = (repo: string, message: string) => { git(repo, 'add', '-A'); git(repo, 'commit', '-qm', message); };
const declare = (...dirs: string[]) => `storage:\n  db_only:\n${dirs.map(dir => `    - "${dir}"\n`).join('')}`;

for (const backend of testBackends()) describe(`[${backend}] a classic sync and storage.db_only folders`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  let count = 0;
  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-db-only-kept-')));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else { engine = new PGLiteEngine(); close = () => engine.disconnect(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => { await close(); rmSync(home, { recursive: true, force: true }); });

  /** A synced classic source in `folder` of a new repository; its pages stay `live`. */
  async function source(files: Record<string, string>, folder = '') {
    const id = `source-${++count}`, repo = join(home, id), root = folder ? join(repo, folder) : repo;
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    put(repo, files); commit(repo, 'notes');
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [id, root]);
    const sync = async (extra: Record<string, unknown> = {}) => {
      const said: string[] = [];
      const spies = (['error', 'warn'] as const).map(kind => spyOn(console, kind).mockImplementation((...line: unknown[]) => { said.push(line.map(String).join(' ')); }));
      const write = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => { said.push(String(chunk)); return true; }) as typeof process.stderr.write);
      try {
        const result = await withEnv({ GBRAIN_HOME: home }, () => performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1, ...extra } as never));
        return { result, said: said.join('\n') };
      } finally { for (const spy of [...spies, write]) spy.mockRestore(); }
    };
    const live = async () => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [id])).map(row => row.slug);
    await sync();
    return { id, repo, sync, live };
  }
  const many = (folder: string, n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${folder}/n${i}.md`, note(`${folder} ${i}`)]));

  test('folders taken out of Git keep their pages, in a plain and a full sync; another removed note goes', async () => {
    const { id, repo, sync, live } = await source({ 'people/alice-example.md': note('Alice'), 'people/gone.md': note('Gone'), 'meetings/m1.md': note('M1'), 'meetings/m2.md': note('M2'), 'Meeting Notes/m3.md': note('M3'), 'Réunions/m4.md': note('M4') });
    put(repo, { 'gbrain.yml': declare('meetings/', 'Meeting Notes/', 'Réunions/') }); commit(repo, 'declare');
    await sync();
    git(repo, 'rm', '-rq', '--cached', 'meetings', 'Meeting Notes', 'Réunions', 'people/gone.md'); rmSync(join(repo, 'people/gone.md')); rmSync(join(repo, 'meetings/m1.md')); git(repo, 'commit', '-qm', 'untrack');
    const kept = ['meeting-notes/m3', 'meetings/m1', 'meetings/m2', 'people/alice-example', 'reunions/m4'];
    expect((await sync({ dryRun: true })).result.deleted).toBe(1);
    const { result, said } = await sync();
    expect(result.deleted).toBe(1);
    expect(said).toContain('Kept 4 page(s) of storage.db_only folders');
    expect(await live()).toEqual(kept);
    expect((await scanMissingRecordedFiles(engine, id))!.pages).toEqual([]);
    await sync({ full: true });
    expect(await live()).toEqual(kept);
    expect(existsSync(join(repo, 'meetings/m1.md'))).toBe(false);
  }, 60_000);

  test.each([[false, ''], [true, ''], [false, 'brain'], [true, 'brain']])('a note made private just before its folder leaves Git is read once more (full: %p, folder: %p)', async (full, folder) => {
    const at = folder && `${folder}/`;
    const { id, repo, sync } = await source({ [`${at}gbrain.yml`]: declare('meetings/'), [`${at}meetings/m1.md`]: note('M1'), [`${at}meetings/m2.md`]: note('M2') }, folder);
    const texts = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; text: string; visibility: string | null }>("SELECT slug, compiled_truth AS text, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id = $1 AND deleted_at IS NULL", [id]))
      .map(row => [row.slug.split('/').pop(), [row.text.trim(), row.visibility]]));
    await engine.executeRaw("UPDATE pages SET compiled_truth = 'Only in the brain.' WHERE source_id = $1 AND slug LIKE '%m2'", [id]);
    put(repo, { [`${at}meetings/m1.md`]: note('M1').replace('type: note', 'type: note\nvisibility: private').replace('The text', 'The new text') });
    git(repo, 'commit', '-qam', 'private now');
    put(repo, { '.gitignore': 'meetings/\n' });
    git(repo, 'rm', '-rq', '--cached', `${at}meetings`); git(repo, 'add', '.gitignore'); git(repo, 'commit', '-qm', 'untrack');
    await sync({ full });
    expect(await texts()).toMatchObject({ m1: ['The new text of M1.', 'private'], m2: ['Only in the brain.', null] });
  }, 60_000);

  test('the kept pages count neither as missing nor as present for the delete limits', async () => {
    const { repo, sync, live } = await source({ ...many('drafts', 40), ...many('people', 24) });
    put(repo, { 'gbrain.yml': declare('drafts/') }); commit(repo, 'declare');
    await sync();
    rmSync(join(repo, 'drafts'), { recursive: true }); rmSync(join(repo, 'people/n0.md'));
    const first = await sync({ workingTree: true });
    expect(first.said).not.toContain('refusing to delete');
    expect((await live()).length).toBe(63);
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'gone');
    await sync({ full: true });
    expect((await live()).length).toBe(63);
    git(repo, 'rm', '-q', ...Array.from({ length: 20 }, (_, i) => `people/n${i + 1}.md`)); git(repo, 'commit', '-qm', 'most people');
    await engine.executeRaw('UPDATE sources SET last_commit = NULL WHERE local_path = $1', [repo]);
    expect((await sync({ full: true })).said).toContain('refusing to reconcile-delete 20 of 23');
    expect((await live()).length).toBe(63);
  }, 90_000);

  test('while gbrain.yml is invalid nothing whose file is gone is deleted; once fixed, a full sync deletes the rest', async () => {
    const { repo, sync, live } = await source({ 'meetings/m1.md': note('M1'), 'people/alice-example.md': note('Alice'), 'people/gone.md': note('Gone') });
    put(repo, { 'gbrain.yml': 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n' }); commit(repo, 'overlap');
    git(repo, 'rm', '-rq', 'meetings', 'people/gone.md'); git(repo, 'commit', '-qm', 'gone');
    const { said } = await sync();
    expect(said).toContain("gbrain.yml can't be read as written");
    expect(await live()).toEqual(['meetings/m1', 'people/alice-example', 'people/gone']);
    put(repo, { 'gbrain.yml': declare('meetings/') }); commit(repo, 'fixed');
    await sync({ full: true });
    expect(await live()).toEqual(['meetings/m1', 'people/alice-example']);
  }, 60_000);

  test.each([['the source itself', 'brain/gbrain.yml', 'meetings/'], ['the repository', 'gbrain.yml', 'brain/meetings/']])('a source in a folder of its repository: the gbrain.yml of %s counts, and no sibling is covered', async (_what, file, dir) => {
    const { repo, sync, live } = await source({ 'brain/meetings/m1.md': note('M1'), 'brain/other/meetings/m2.md': note('M2'), 'brain/people/alice-example.md': note('Alice') }, 'brain');
    put(repo, { [file]: declare(dir) }); commit(repo, 'declare');
    await sync();
    git(repo, 'rm', '-rq', 'brain/meetings', 'brain/other'); git(repo, 'commit', '-qm', 'gone');
    await sync();
    const kept = await live();
    expect(kept).toHaveLength(2);
    expect(kept[0]).toEndWith('meetings/m1');
    await sync({ full: true });
    expect(await live()).toEqual(kept);
  }, 60_000);

  test('a page whose own address is in the folder, though its file was elsewhere, is kept too', async () => {
    const { repo, sync, live } = await source({ 'inbox/card.md': note('Card'), 'people/alice-example.md': note('Alice') });
    await engine.executeRaw("UPDATE pages SET slug = 'library/card' WHERE slug = 'inbox/card'"); // as after a move of the page
    put(repo, { 'gbrain.yml': declare('library/') }); commit(repo, 'declare');
    await sync();
    git(repo, 'rm', '-rq', 'inbox'); git(repo, 'commit', '-qm', 'gone');
    expect((await sync()).result.deleted).toBe(0);
    await sync({ full: true });
    expect(await live()).toEqual(['library/card', 'people/alice-example']);
  }, 60_000);
});
