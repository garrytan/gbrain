/**
 * #13036: a note whose extension isn't lower case (`plan.MD`) is Markdown for the rest of gbrain, but sync never imported
 * it, and a rename to such a name deleted the page with everything saved on it.
 *
 * PGLite, and Postgres too when DATABASE_URL is set. No embeddings.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', ...args], { stdio: 'pipe' });
const commit = (root: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', 'change'); };
const note = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${body}\n`;
const setup = (root: string) => {
  mkdirSync(join(root, 'notes'));
  writeFileSync(join(root, 'notes', 'plan.md'), note('Plan', 'The plan for widget-co, long enough to be known again after an edit.\n\nIt has two paragraphs.'));
  writeFileSync(join(root, 'notes', 'budget.MD'), note('Budget', 'The budget, saved on Windows. See [the plan](plan.md).'));
  git(root, 'init', '-q');
  commit(root);
};

for (const backend of testBackends()) for (const kind of ['managed', 'classic'] as const) describe(`a note with a capital extension (${kind}, ${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;
  const brain = async (run: (b: { engine: BrainEngine; root: string }) => Promise<void>) => {
    if (kind === 'managed') return managedBrain(run, { databaseUrl, setup: ({ root }) => setup(root) });
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-uppercase-')));
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const root = join(home, 'content');
      mkdirSync(root);
      setup(root);
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => run({ engine, root }));
    } finally { await close(); rmSync(home, { recursive: true, force: true }); }
  };
  const sync = (engine: BrainEngine, root: string, extra: Partial<SyncOpts> = {}) => performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, concurrency: 1, ...extra });
  const pages = async (engine: BrainEngine) => Object.fromEntries((await engine.executeRaw<{ slug: string; id: number; source_path: string; takes: number }>(
    `SELECT slug, id::int AS id, source_path, (SELECT count(*)::int FROM takes t WHERE t.page_id=p.id) AS takes FROM pages p WHERE source_id='default' AND deleted_at IS NULL ORDER BY slug`))
    .map(({ slug, ...page }) => [slug, page]));

  for (const extra of [{}, { full: true }] as const) test(`its page is made, and stays with its file through every rename${'full' in extra ? ', with sync --full' : ''}`, () => brain(async ({ engine, root }) => {
    await sync(engine, root);
    const first = await pages(engine);
    expect(Object.keys(first)).toEqual(['notes/budget', 'notes/plan']);
    const id = first['notes/plan']!.id;
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("INSERT INTO takes(page_id,row_num,claim,kind,holder) VALUES($1,1,'It ships by May','bet','self')", [id]);
    if (kind === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    let at = 'plan.md';
    for (const to of ['plan.MD', 'other.MD', 'other.Md', 'final.md']) {
      git(root, 'mv', `notes/${at}`, `notes/${to}`);
      commit(root);
      await sync(engine, root, extra);
      const slug = `notes/${to.split('.')[0]}`;
      expect(await pages(engine)).toEqual({ 'notes/budget': first['notes/budget']!, [slug]: { id, source_path: `notes/${to}`, takes: 1 } });
      at = to;
    }
    git(root, 'mv', 'notes/final.md', 'notes/final.MD');
    commit(root);
    await sync(engine, root, extra);
    git(root, 'rm', '-q', 'notes/final.MD');
    commit(root);
    await sync(engine, root, extra);
    expect(Object.keys(await pages(engine))).toEqual(['notes/budget']);
  }), 180_000);

  test('a page an earlier version deleted at the rename comes back with what was saved on it', () => brain(async ({ engine, root }) => {
    await sync(engine, root);
    const id = (await pages(engine))['notes/plan']!.id;
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("INSERT INTO takes(page_id,row_num,claim,kind,holder) VALUES($1,1,'It ships by May','bet','self')", [id]);
    await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE id=$1', [id]);
    if (kind === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    git(root, 'mv', 'notes/plan.md', 'notes/plan.MD');
    commit(root);
    await sync(engine, root, { full: true });
    expect((await pages(engine))['notes/plan']).toEqual({ id, source_path: 'notes/plan.MD', takes: 1 });
  }), 180_000);

  test('a second file of the same name but for the capitals leaves the page to the first', () => brain(async ({ engine, root }) => {
    await sync(engine, root);
    const first = await pages(engine);
    const same = async () => {
      commit(root);
      for (const extra of [{}, { full: true }]) { await sync(engine, root, extra); expect(await pages(engine)).toEqual(first); }
      expect((await engine.getPage('notes/plan', { sourceId: 'default' }))!.compiled_truth).toContain('The plan for widget-co');
    };
    writeFileSync(join(root, 'notes', 'plan.MD'), note('Plan', 'Another text.'));
    await same();
    writeFileSync(join(root, 'notes', 'plan.MD'), note('Plan', 'Another text, changed.'));
    await same();
    git(root, 'rm', '-q', 'notes/plan.MD');
    await same();
  }), 180_000);

  test('its links are read', () => brain(async ({ engine, root }) => {
    await sync(engine, root);
    writeFileSync(join(root, 'notes', 'budget.MD'), note('Budget', 'The new budget. See [the plan](plan.md).'));
    commit(root);
    await sync(engine, root, { noExtract: false });
    const links = await engine.executeRaw<{ a: string; b: string }>("SELECT f.slug AS a, t.slug AS b FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id");
    expect(links).toContainEqual({ a: 'notes/budget', b: 'notes/plan' });
  }), 180_000);
});
