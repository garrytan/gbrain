/**
 * #13036 / #12407: every Markdown file sync accepts is imported, read for links and kept through a rename, whatever the
 * case of its extension. `.MD` files used to be skipped in silence, and renaming `x.md` to `x.MD` soft-deleted the page.
 * Classic and managed sync, on PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { findBacklinkGaps } from '../src/commands/backlinks.ts';
import { resolveSlug, runExtract, runExtractCore, walkMarkdownFiles } from '../src/commands/extract.ts';
import { extractTakesFromFs } from '../src/core/cycle/extract-takes.ts';
import { extractEntityRefs, extractMarkdownLinks } from '../src/core/link-extraction.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { isMarkdownFilePath, isNestedSkipMetafile, isSyncMetafile, isSyncable } from '../src/core/sync.ts';
import { sanitizeRecordedSourcePath } from '../src/core/write-through.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'content'); };
const write = (root: string, path: string, body: string) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), body); };
const note = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${body}\n`;
const takes = (claim: string) => `## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 1 | ${claim} | take | brain | 0.7 | 2026-01 | note |\n<!--- gbrain:takes:end -->`;

const temps: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-13036-')); temps.push(dir); return dir; };
afterAll(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

describe('which files are Markdown', () => {
  test('the case of the extension does not matter; other names are unchanged', () => {
    for (const path of ['a.md', 'a.MD', 'a.Md', 'a.mdx', 'a.MDX', 'notes/_index.MD']) expect([path, isMarkdownFilePath(path), isSyncable(path)]).toEqual([path, true, true]);
    for (const path of ['a.mdown', 'a.txt', 'MD', 'a.md.bak']) expect([path, isMarkdownFilePath(path)]).toEqual([path, false]);
  });

  test('scaffolding keeps its meaning under an uppercase extension, and only its extension folds', () => {
    for (const path of ['README.MD', 'notes/README.Md', 'index.MD', 'log.MD', 'AGENTS.MD', 'CLAUDE.Md']) expect([path, isSyncMetafile(path)]).toEqual([path, true]);
    for (const path of ['readme.md', 'readme.MD', 'README.mdx', 'README.MDX', 'docs/AGENTS.MD']) expect([path, isSyncMetafile(path)]).toEqual([path, false]);
    expect(isNestedSkipMetafile('notes/index.MD')).toBe(true);
    expect(isNestedSkipMetafile('index.MD')).toBe(false);
  });
});

test('a page made from a .mdx or .MD file is saved back to that file', () => {
  for (const path of ['notes/a.md', 'notes/a.mdx', 'notes/a.MD', 'notes/a.MDX']) expect(sanitizeRecordedSourcePath(path)).toBe(path);
  for (const path of ['notes/a.txt', '../a.mdx', '/a.mdx']) expect(sanitizeRecordedSourcePath(path)).toBeNull();
});

describe('reading files for links', () => {
  test('the link walk emits every Markdown file sync accepts', () => {
    const root = temp();
    for (const path of ['a.md', 'b.MD', 'c.mdx', 'd.MDX', '_index.md', 'sub/_part.mdx', 'README.MD', 'e.txt']) write(root, path, note(path, 'Body.'));
    expect(walkMarkdownFiles(root).map(file => file.relPath).sort()).toEqual(['_index.md', 'a.md', 'b.MD', 'c.mdx', 'd.MDX', 'sub/_part.mdx']);
  });

  test('a link target may carry any Markdown extension', () => {
    const slugs = new Set(['docs/guide', 'docs/plan']);
    for (const target of ['guide.md', 'guide.mdx', 'guide.MD', 'guide.MDX']) {
      expect([target, resolveSlug('docs', target, slugs)]).toEqual([target, 'docs/guide']);
      expect(extractMarkdownLinks(`[G](${target})`)).toEqual([{ name: 'G', relTarget: target }]);
      expect(extractMarkdownLinks(`[[docs/${target}]]`)[0]!.relTarget).toBe(`docs/${target}`);
      expect(extractEntityRefs(`[G](docs/${target})`)[0]!.slug).toBe('docs/guide');
      expect(extractEntityRefs(`[G](./${target})`)[0]!.slug).toBe('guide');
      expect(extractEntityRefs(`[[people/${target}]]`)[0]!.slug).toBe('people/guide');
    }
  });

  test('check-backlinks reads .MD and .mdx pages on both sides of a link and names the real file', () => {
    const root = temp();
    write(root, 'people/alice.MD', '# Alice\n');
    write(root, 'people/bob.mdx', '# Bob\n');
    write(root, 'meetings/standup.MDX', '# Standup\n\n[Alice](../people/alice.MD) and [Bob](../people/bob.mdx)\n');
    expect(findBacklinkGaps(root).map(gap => [gap.sourcePage, gap.targetPage])).toEqual([['meetings/standup.MDX', 'people/alice.MD'], ['meetings/standup.MDX', 'people/bob.mdx']]);
    write(root, 'people/bob.mdx', '# Bob\n\n- Referenced in [Standup](../meetings/standup)\n');
    expect(findBacklinkGaps(root).map(gap => gap.targetPage)).toEqual(['people/alice.MD']);
  });
});

for (const kind of testBackends()) describe(`Markdown extension case (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  const home = temp();
  const env: Record<string, string | undefined> = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home };
  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      ({ engine, close } = pg);
      env.DATABASE_URL = env.GBRAIN_DATABASE_URL = pg.databaseUrl; // sync's import workers open their own connections
    }
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1').catch(() => undefined);
    if (close) await close(); else await engine.disconnect();
  });

  type Mode = 'classic' | 'managed';
  async function source(mode: Mode, files: Record<string, string>) {
    const id = `${mode[0]}${randomUUID().replace(/-/g, '').slice(0, 14)}`, root = join(home, id);
    mkdirSync(root, { recursive: true }); git(root, 'init', '-q', '-b', 'main');
    for (const [path, body] of Object.entries(files)) write(root, path, body);
    commit(root);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, root]);
    if (mode === 'managed') {
      await claimWorktree(engine, id, root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
    const sync = (extra: Record<string, unknown> = {}) => mode === 'managed' ? performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, ...extra })
      : performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, ...extra });
    const pages = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; source_path: string }>(
      'SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug', [id])).map(row => [row.slug, row.source_path]));
    const page = async (slug: string) => (await engine.executeRaw<{ id: number; source_path: string; deleted: boolean; body: string; takes: number }>(
      `SELECT p.id, p.source_path, p.deleted_at IS NOT NULL AS deleted, p.compiled_truth AS body, (SELECT count(*)::int FROM takes t WHERE t.page_id=p.id AND t.active) AS takes
        FROM pages p WHERE source_id=$1 AND slug=$2`, [id, slug]))[0]!;
    const links = async (from: string) => (await engine.executeRaw<{ slug: string }>(
      'SELECT DISTINCT t.slug FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id WHERE f.source_id=$1 AND f.slug=$2', [id, from])).map(row => row.slug).sort();
    const dbTake = async (slug: string) => {
      // A take that lives only in the database: a page that is deleted and re-created would lose it.
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`INSERT INTO takes(page_id,row_num,claim,kind,holder,weight) SELECT id,1,'only in the database','take','brain',0.5 FROM pages WHERE source_id=$1 AND slug=$2`, [id, slug]);
      if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    };
    const dbPage = async (slug: string) => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.putPage(slug, { type: 'note', title: 'Saved', compiled_truth: 'Saved without a file.' }, { sourceId: id });
      if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    };
    const held = async () => (await readGitSourceHolds(engine, { sourceIds: [id] })).flatMap(source => source.holds).map(hold => `${hold.path} ${hold.meta.reason ?? hold.code}`).sort();
    return { id, root, sync, pages, page, links, dbTake, dbPage, held };
  }

  /** Puts `s` in the state gbrain left before the fix: the bookmark is current, but no `.MD` file was ever visited. */
  async function asBeforeTheFix(mode: Mode, s: Awaited<ReturnType<typeof source>>) {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`DELETE FROM pages WHERE source_id=$1 AND source_path ~ '\\.M'`, [s.id]);
    if (mode === 'classic') await engine.setConfig(`sync.metafile_pages.applied.${s.id}`, 'typed');
    else {
      // What master cd52d6ce stamps for a source with default settings: the pass must see it as another level.
      await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys, '{0,obligations,converged,selection_fp}', '"314a670b1aad5f901b349a9bf0637bf01f39476b57ca7f5c691b48b3c97c8ea0"')
        WHERE op='managed-sync-pass' AND fingerprint LIKE $1 || ':%'`, [s.id]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
  }

  for (const mode of ['classic', 'managed'] as const) describe(mode, () => {
    const it = (name: string, run: () => Promise<void>) => test(name, () => withEnv(env, async () => {
      try { await run(); } finally { await disposePersistenceConsumer(engine); }
    }), 240_000);

    it('imports .MD, .Md and .MDX files, first sync and later; scaffolding stays out unless it is typed', async () => {
      const s = await source(mode, { 'notes/a.MD': note('A', 'Alpha.'), 'docs/Guide.MDX': note('Guide', 'Guide text.'), 'README.MD': '# Read me\n', 'AGENTS.MD': '# Agents\n',
        'notes/README.MD': '# Bare\n', 'projects/index.MD': '---\ntype: project\ntitle: Hub\n---\n\nHub.\n' });
      await s.sync();
      const first = { 'docs/guide': 'docs/Guide.MDX', 'notes/a': 'notes/a.MD', 'projects/index': 'projects/index.MD' };
      expect(await s.pages()).toEqual(first);
      write(s.root, 'notes/b.Md', note('B', 'Beta.')); write(s.root, 'docs/README.MD', '# Bare\n'); commit(s.root);
      expect((await s.sync()).status).toBe('synced');
      expect(await s.pages()).toEqual({ ...first, 'notes/b': 'notes/b.Md' });
      expect((await s.sync()).status).toBe('up_to_date');
    });

    it('a rename that changes only the case of the extension keeps the page and its takes, there and back', async () => {
      const s = await source(mode, { 'notes/plan.md': note('Plan', 'A plan with enough text to be paired as a rename.'), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      const before = await s.page('notes/plan');
      await s.dbTake('notes/plan');
      for (const [from, to] of [['notes/plan.md', 'notes/plan.MD'], ['notes/plan.MD', 'notes/plan.md']] as const) {
        git(s.root, 'mv', from, to); commit(s.root);
        expect(await s.sync()).toMatchObject({ status: 'synced', deleted: 0, renamed: 1 });
        await purgeDeletedPagesCoordinated(engine, 0);
        expect(await s.page('notes/plan')).toMatchObject({ id: before.id, source_path: to, deleted: false, takes: 1 });
      }
    });

    it('the first plain sync after the upgrade brings back skipped files and pages lost to a rename, and touches nothing else', async () => {
      const s = await source(mode, { 'notes/lost.md': note('Lost', 'Lost by a rename.'), 'notes/keep.md': note('Keep', 'Kept.'), 'notes/skipped.MD': note('Skipped', 'Never imported.'),
        'notes/taken.MD': note('Taken upper', 'Upper text.'), 'notes/taken.md': note('Taken lower', 'Lower text.'), 'README.MD': '# Read me\n', 'AGENTS.MD': '# Agents\n' });
      // Before the fix sync only saw the lowercase twin, so that is the page's file.
      unlinkSync(join(s.root, 'notes/taken.MD')); commit(s.root); await s.sync();
      write(s.root, 'notes/taken.MD', note('Taken upper', 'Upper text.')); commit(s.root); await s.sync();
      const lost = await s.page('notes/lost'), keep = await s.page('notes/keep'), taken = await s.page('notes/taken');
      expect(taken.source_path).toBe('notes/taken.md');
      await s.dbTake('notes/lost');
      git(s.root, 'mv', 'notes/lost.md', 'notes/lost.MD'); commit(s.root); await s.sync();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`UPDATE pages SET deleted_at=now(), source_path='notes/lost.md' WHERE id=$1`, [lost.id]);
      await asBeforeTheFix(mode, s);
      expect(await s.pages()).toEqual({ 'notes/keep': 'notes/keep.md', 'notes/taken': 'notes/taken.md' });

      const upgraded = await s.sync();
      expect(upgraded).toMatchObject({ status: 'synced', deleted: 0 });
      expect(await s.pages()).toEqual({ 'notes/keep': 'notes/keep.md', 'notes/lost': 'notes/lost.MD', 'notes/skipped': 'notes/skipped.MD', 'notes/taken': 'notes/taken.md' });
      expect(await s.page('notes/lost')).toMatchObject({ id: lost.id, takes: 1 });
      expect(await s.page('notes/keep')).toEqual(keep);
      expect(await s.page('notes/taken')).toEqual(taken);
      expect((await s.sync()).status).toBe('up_to_date');
    });

    it('with x.md and x.MD, only the file the page came from changes it, and the other is held and named', async () => {
      const s = await source(mode, { 'notes/x.MD': note('Upper', 'Upper text.'), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      const page = await s.page('notes/x');
      expect(page.source_path).toBe('notes/x.MD');
      write(s.root, 'notes/x.md', note('Lower', 'Lower text.')); commit(s.root);
      await s.sync();
      expect(await s.held()).toEqual(mode === 'managed' ? ['notes/x.MD spelling', 'notes/x.md spelling'] : ['notes/x.md other_file']);
      expect(await s.page('notes/x')).toEqual(page);
      write(s.root, 'notes/x.md', note('Lower', 'Lower text, edited.')); commit(s.root); await s.sync();
      expect(await s.page('notes/x')).toEqual(page);
      unlinkSync(join(s.root, 'notes/x.md')); commit(s.root); await s.sync();
      expect(await s.page('notes/x')).toEqual(page);
      expect(await s.held()).toEqual([]);
      expect((await s.pages())['notes/other']).toBe('notes/other.md');
    });

    it('when the file a page came from is deleted, its held twin is imported', async () => {
      const s = await source(mode, { 'notes/x.md': note('Lower', 'Lower text.') });
      await s.sync();
      write(s.root, 'notes/x.MD', note('Upper', 'Upper text.')); commit(s.root); await s.sync();
      expect((await s.page('notes/x')).source_path).toBe('notes/x.md');
      unlinkSync(join(s.root, 'notes/x.md')); commit(s.root); await s.sync(); await s.sync();
      expect(await s.page('notes/x')).toMatchObject({ source_path: 'notes/x.MD', deleted: false });
      expect((await s.page('notes/x')).body.trim()).toBe('Upper text.');
      expect(await s.held()).toEqual([]);
    });

    it('a page saved without a file is not changed, moved or deleted by a .MD file of its name', async () => {
      const s = await source(mode, { 'notes/plan.md': note('Plan', 'A plan with enough text to be paired as a rename.') });
      await s.sync();
      await s.dbPage('notes/db'); await s.dbPage('notes/moved');
      const db = await s.page('notes/db'), moved = await s.page('notes/moved'), plan = await s.page('notes/plan');
      write(s.root, 'notes/db.MD', note('File', 'From the file.')); commit(s.root); await s.sync();
      expect((await s.held()).map(hold => hold.split(' ')[0])).toEqual(['notes/db.MD']);
      expect(await s.page('notes/db')).toEqual(db);
      write(s.root, 'notes/db.MD', note('File', 'From the file, edited.')); commit(s.root); await s.sync();
      expect(await s.page('notes/db')).toEqual(db);
      await s.sync({ full: true });
      expect(await s.page('notes/db')).toEqual(db);
      git(s.root, 'mv', 'notes/db.MD', 'notes/elsewhere.MD'); commit(s.root); await s.sync();
      expect(await s.page('notes/db')).toEqual(db);
      expect((await s.pages())['notes/elsewhere']).toBe('notes/elsewhere.MD');
      git(s.root, 'mv', 'notes/elsewhere.MD', 'notes/db.MD'); commit(s.root); await s.sync();
      expect(await s.page('notes/db')).toEqual(db);
      unlinkSync(join(s.root, 'notes/db.MD')); commit(s.root); await s.sync();
      expect(await s.page('notes/db')).toEqual(db);
      git(s.root, 'mv', 'notes/plan.md', 'notes/moved.MD'); commit(s.root); await s.sync();
      expect(await s.page('notes/moved')).toEqual(moved);
      if (mode === 'classic') expect(await s.page('notes/plan')).toEqual(plan);
    });

    it('a first sync with --exclude or --strategy leaves the skipped files for the next plain sync', async () => {
      const s = await source(mode, { 'notes/keep.md': note('Keep', 'Kept.'), 'notes/skipped.MD': note('Skipped', 'Never imported.'), 'src/tool.ts': 'export const tool = 1;\n' });
      await s.sync();
      await asBeforeTheFix(mode, s);
      await s.sync({ exclude: ['notes/skipped.MD'] });
      await s.sync({ strategy: 'code' });
      expect((await s.pages())['notes/skipped']).toBeUndefined();
      await s.sync();
      expect((await s.pages())['notes/skipped']).toBe('notes/skipped.MD');
      expect((await s.sync()).status).toBe('up_to_date');
    });

    it('links to and from .mdx, .MD and _index.md pages survive a later sync of the linking page', async () => {
      const s = await source(mode, { 'docs/guide.mdx': note('Guide', 'See [the plan](../notes/plan.MD).'), 'notes/plan.MD': note('Plan', 'Back to [[docs/guide]].'),
        'docs/_index.md': note('Index', 'Lists [the guide](guide.mdx).'), 'notes/hub.md': note('Hub', '[Guide](../docs/guide.mdx), [Plan](plan.MD) and [Index](../docs/_index.md).') });
      await s.sync();
      const extract = () => runExtractCore(engine, { mode: 'all', dir: s.root, sourceId: s.id, quiet: true } as Parameters<typeof runExtractCore>[1]);
      await extract();
      const expected = { 'notes/hub': ['docs/_index', 'docs/guide', 'notes/plan'], 'docs/guide': ['notes/plan'], 'notes/plan': ['docs/guide'], 'docs/_index': ['docs/guide'] };
      const all = async () => Object.fromEntries(await Promise.all(Object.keys(expected).map(async slug => [slug, await s.links(slug)])));
      expect(await all()).toEqual(expected);
      write(s.root, 'notes/hub.md', note('Hub', 'Edited. [Guide](../docs/guide.mdx), [Plan](plan.MD) and [Index](../docs/_index.md).'));
      write(s.root, 'docs/_index.md', note('Index', 'Edited. Lists [the guide](guide.mdx).')); commit(s.root);
      await s.sync();
      expect(await all()).toEqual(expected);
      await engine.executeRaw('DELETE FROM links WHERE from_page_id IN (SELECT id FROM pages WHERE source_id=$1)', [s.id]);
      await runExtract(engine, ['links', '--source', 'db', '--source-id', s.id]);
      expect(await all()).toEqual(expected);
    });
  });

  test('takes are read from .MD and .mdx pages, and only from the file the page came from', () => withEnv(env, async () => {
    const s = await source('classic', { 'notes/a.MDX': note('A', takes('A holds')), 'notes/x.md': note('X', takes('the page holds')) });
    await s.sync();
    write(s.root, 'notes/x.MD', note('X upper', `${takes('the other file holds')}\n\n[A](a.MDX)`)); commit(s.root); await s.sync();
    const claims = async () => (await engine.executeRaw<{ slug: string; claim: string }>(
      'SELECT p.slug, t.claim FROM takes t JOIN pages p ON p.id=t.page_id WHERE p.source_id=$1 AND t.active ORDER BY p.slug, t.row_num', [s.id])).map(row => [row.slug, row.claim]);
    await extractTakesFromFs(engine, { repoPath: s.root, sourceId: s.id });
    expect(await claims()).toEqual([['notes/a', 'A holds'], ['notes/x', 'the page holds']]);
    await runExtractCore(engine, { mode: 'all', dir: s.root, sourceId: s.id, quiet: true } as Parameters<typeof runExtractCore>[1]);
    expect(await s.links('notes/x')).toEqual([]);
  }), 120_000);

  test('renaming a note onto the name of another file\'s page moves nothing, with holds on or off', () => withEnv(env, async () => {
    for (const holds of ['hold', 'fail']) {
      await engine.setConfig('sync.holds', holds);
      try {
        const s = await source('classic', { 'notes/x.md': note('X', 'X text.'), 'notes/other.md': note('Other', 'Other text, long enough to be paired as a rename.') });
        await s.sync();
        const x = await s.page('notes/x'), other = await s.page('notes/other');
        git(s.root, 'mv', 'notes/other.md', 'notes/x.MD'); commit(s.root);
        const result = await s.sync();
        expect(holds === 'hold' ? await s.held() : result.status).toEqual(holds === 'hold' ? ['notes/x.MD other_file'] : 'blocked_by_failures');
        expect(await s.page('notes/x')).toEqual(x);
        expect(await s.page('notes/other')).toEqual(other);
        if (holds === 'fail') continue;
        git(s.root, 'mv', 'notes/x.MD', 'notes/free.md'); commit(s.root); await s.sync();
        expect(await s.page('notes/free')).toMatchObject({ source_path: 'notes/free.md', deleted: false });
        expect(await s.page('notes/x')).toEqual(x);
      } finally { await engine.executeRaw("DELETE FROM config WHERE key='sync.holds'"); }
    }
  }), 120_000);

  test('a visit of the skipped files that ends early is owed again', () => withEnv(env, async () => {
    const s = await source('classic', { 'notes/a.md': note('A', 'Alpha.'), 'notes/b.MD': note('B', 'Beta.') });
    await s.sync();
    await asBeforeTheFix('classic', s);
    const stop = new AbortController();
    stop.abort();
    await s.sync({ signal: stop.signal }).catch(() => undefined);
    expect(await s.pages()).toEqual({ 'notes/a': 'notes/a.md' });
    await s.sync();
    expect(await s.pages()).toEqual({ 'notes/a': 'notes/a.md', 'notes/b': 'notes/b.MD' });
  }), 120_000);

  test('a page whose file a sparse checkout leaves out is not taken over', () => withEnv(env, async () => {
    const s = await source('classic', { 'notes/x.md': note('X', 'X text.') });
    await s.sync();
    const page = await s.page('notes/x');
    write(s.root, 'notes/x.MD', note('Upper', 'Upper text.')); commit(s.root);
    git(s.root, 'update-index', '--skip-worktree', 'notes/x.md'); unlinkSync(join(s.root, 'notes/x.md'));
    await s.sync();
    expect(await s.page('notes/x')).toEqual(page);
    expect(await s.held()).toContain('notes/x.MD other_file');
  }), 120_000);

  test('a classic brain with sync.metafile_pages off also visits skipped files once', () => withEnv(env, async () => {
    await engine.setConfig('sync.metafile_pages', 'off');
    try {
      const s = await source('classic', { 'notes/a.md': note('A', 'Alpha.'), 'notes/b.MD': note('B', 'Beta.'), 'hub/index.MD': '---\ntype: project\ntitle: Hub\n---\n\nHub.\n' });
      await s.sync();
      await asBeforeTheFix('classic', s);
      await engine.setConfig(`sync.metafile_pages.applied.${s.id}`, 'off');
      await s.sync();
      expect(await s.pages()).toEqual({ 'notes/a': 'notes/a.md', 'notes/b': 'notes/b.MD' });
      await engine.setConfig('sync.metafile_pages', 'typed');
      await s.sync();
      expect(Object.keys(await s.pages())).toEqual(['hub/index', 'notes/a', 'notes/b']);
    } finally { await engine.executeRaw("DELETE FROM config WHERE key='sync.metafile_pages'"); }
  }), 120_000);

  if (kind === 'postgres') test('a parallel first import of x.md and x.MD keeps one whole page and fails nothing', () => withEnv(env, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i++) { files[`t/n${i}.md`] = note(`Lower ${i}`, `Lower ${i}.`); files[`t/n${i}.MD`] = note(`Upper ${i}`, `Upper ${i}.`); }
    const s = await source('classic', files);
    const result = await s.sync({ concurrency: 8 });
    expect(result.failedFiles ?? 0).toBe(0);
    for (let i = 0; i < 12; i++) {
      const page = await s.page(`t/n${i}`);
      expect(page.body.trim()).toBe(page.source_path.endsWith('.md') ? `Lower ${i}.` : `Upper ${i}.`);
    }
  }), 120_000);
});
