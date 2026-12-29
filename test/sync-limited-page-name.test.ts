/**
 * A page that is private or names its readers, and that has no file, keeps its readers when a file of its source gets its
 * name: sync holds an open file, leaves the page as it is and says so, for a new file and a renamed one, in an incremental
 * and a full sync. The file is imported once the name is free, or once it names the same readers.
 *
 * Classic sources on PGLite, and on Postgres too when DATABASE_URL is set. No embeddings. Made-up names.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const NAME = 'people/alice-example';
const note = (label = '', text = 'Alice runs the design team.') => `---\ntitle: Alice\ntype: person\n${label}---\n${text}\n`;
const home = mkdtempSync(join(tmpdir(), 'gbrain-limited-name-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

for (const kind of testBackends()) describe(`[${kind}] a limited page without a file`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
  }, 120_000);
  afterAll(() => close());

  const world = async (label: string, files: Record<string, string>) => {
    const id = `team-${randomUUID().slice(0, 8)}`, root = join(home, id);
    mkdirSync(root);
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', ...args], { stdio: 'pipe' });
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    const commit = () => { git('add', '-A'); git('commit', '-qm', 'notes'); };
    git('init', '-q');
    for (const [path, text] of Object.entries(files)) write(path, text);
    commit();
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{"federated": false}')`, [id, root]);
    await importFromContent(engine, NAME, note(label, 'Alice is leaving in May.'), { sourceId: id, noEmbed: true });
    const page = async (slug = NAME) => (await engine.getPage(slug, { sourceId: id }));
    const sync = (extra: Partial<SyncOpts> = {}) => withEnv({ GBRAIN_HOME: home }, () => performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra }));
    const held = async () => (await readGitSourceHolds(engine, { sourceIds: [id] })).flatMap(source => source.holds.map(hold => [hold.path, hold.meta.reason]));
    return { id, git, write, commit, page, sync, held };
  };
  const text = async (page: Promise<{ compiled_truth: string } | null>) => (await page)?.compiled_truth.trim();
  const HELD = [[`${NAME}.md`, 'page_name_taken']];

  test.each([['visibility: private\n', false], ['visibility: private\n', true], ['readable_by: [bob-example]\n', false]])('keeps its readers when an open file gets its name (%p, full: %p)', async (label, full) => {
    const { id, write, commit, page, sync, held } = await world(label, { 'people/bob-example.md': note() });
    await sync();
    const before = await page();
    write(`${NAME}.md`, note()); commit();
    expect(await sync({ full, dryRun: true })).toMatchObject({ would_hold_count: 1 });
    for (const again of [full, false, true]) {
      await sync({ full: again });
      expect(await page()).toMatchObject({ id: before!.id, frontmatter: before!.frontmatter, compiled_truth: before!.compiled_truth });
      expect(await held()).toEqual(HELD);
    }
    write(`${NAME}.md`, note(label, 'Saved over it.')); commit();
    await sync({ full });
    expect([await text(page()), await held()]).toEqual(['Saved over it.', []]);
    write('people/dora-example.md', note()); commit();
    expect(await sync()).toMatchObject({ added: 1 });
    await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [id]);
  }, 60_000);

  test.each([false, true])('stays when the file with its name cannot be read or has a first line gbrain does not know, and the other files are synced (full: %p)', async full => {
    for (const [i, broken] of ['--- draft\n\nAlice runs the design team.\n', null].entries()) {
      const { id, write, commit, page, sync } = await world('visibility: private\n', { 'people/bob-example.md': note(), 'folder/readme.md': note() });
      await sync();
      if (broken) write(`${NAME}.md`, broken);
      else symlinkSync('../folder', join(home, id, `${NAME}.md`));
      write('people/dora-example.md', note()); commit();
      await sync({ full });
      expect([i, await text(page()), await text(page('people/dora-example'))]).toEqual([i, 'Alice is leaving in May.', 'Alice runs the design team.']);
    }
  }, 60_000);

  test('keeps its readers when a file larger than sync reads here gets its name, in a full sync too', async () => {
    const { write, commit, page, sync, held } = await world('visibility: private\n', { 'people/bob-example.md': note() });
    await sync();
    write(`${NAME}.md`, note('', 'Alice runs the design team.\n'.repeat(900_000))); commit();
    for (const full of [false, true]) {
      await sync({ full });
      expect([await text(page()), (await page())!.frontmatter.visibility, await held()]).toEqual(['Alice is leaving in May.', 'private', HELD]);
    }
  }, 120_000);

  test('is there before the folder: the first sync holds the file too, and imports it once the page is gone', async () => {
    const { page, sync, held, id } = await world('visibility: private\n', { [`${NAME}.md`]: note() });
    await sync();
    expect([await text(page()), await held()]).toEqual(['Alice is leaving in May.', HELD]);
    await engine.softDeletePage(NAME, { sourceId: id });
    await sync();
    expect([await text(page()), await held()]).toEqual(['Alice runs the design team.', []]);
  }, 60_000);

  test.each([false, true])('keeps them when a file is renamed onto its name, and the renamed page moves once the name is free (full: %p)', async full => {
    const { id, git, commit, page, sync, held } = await world('visibility: private\n', { 'people/alice.md': note() });
    await sync();
    const moved = await page('people/alice');
    git('mv', 'people/alice.md', `${NAME}.md`); commit();
    for (const again of [full, false, true]) {
      await sync({ full: again });
      expect([await text(page()), (await page('people/alice'))?.id, await held()]).toEqual(['Alice is leaving in May.', moved!.id, HELD]);
    }
    await engine.softDeletePage(NAME, { sourceId: id });
    await sync({ full });
    expect([(await page())?.id, await text(page()), await page('people/alice'), await held()]).toEqual([moved!.id, 'Alice runs the design team.', null, []]);
  }, 60_000);

  test('an open page without a file is written over as before, and so is a private one by a private file', async () => {
    for (const [label, file] of [['', note()], ['', note('visibility: private\n')], ['visibility: private\n', note('visibility: private\n')]] as const) {
      const { write, commit, page, sync, held } = await world(label, { 'people/bob-example.md': note() });
      await sync();
      write(`${NAME}.md`, file); commit();
      await sync();
      expect([await text(page()), await held()]).toEqual(['Alice runs the design team.', []]);
    }
  }, 60_000);
});
