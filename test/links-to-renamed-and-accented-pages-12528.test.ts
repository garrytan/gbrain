/**
 * #12528, #13723: a rename leaves its old slug as an alias, and notes still say `[[old]]`. Every path that rebuilds links has
 * to follow it, or the link is deleted and the old name is listed as a wanted page.
 * #12517: a page can keep a slug its file's path does not give (`notes/café`). The file walk has to use the page's slug, or
 * the links to and from that page and its timeline are dropped.
 * #13723: the rebuild keeps the dates too. Someone who left a company doesn't work there again because its page was renamed,
 * or because the end stands only in the frontmatter and the rebuild reads only the text.
 * Classic and managed sources, PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync, type SyncOpts } from '../src/commands/sync.ts';
import { reconcileSourceLinks, runExtract } from '../src/commands/extract.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { loadActivePackForLocalEngine } from '../src/core/schema-pack/best-effort.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (root: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'content'); };
const note = (title: string, body: string, type = 'note', extra = '') => `---\ntitle: ${title}\ntype: ${type}\n${extra}---\n\n${body}\n`;

const temps: string[] = [];
afterAll(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

for (const kind of testBackends()) describe(`links to renamed and accented pages (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-12528-')); temps.push(home);
  const env: Record<string, string | undefined> = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home };
  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      ({ engine, close } = pg);
      env.DATABASE_URL = env.GBRAIN_DATABASE_URL = pg.databaseUrl;
    } else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1').catch(() => undefined);
    if (close) await close(); else await engine.disconnect();
  });

  async function source(mode: 'classic' | 'managed', files: Record<string, string>, subfolder = '', config: Record<string, unknown> = {}) {
    const id = `${mode[0]}${randomUUID().replace(/-/g, '').slice(0, 14)}`, root = join(home, id);
    const write = (path: string, body: string) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), body); };
    mkdirSync(root, { recursive: true }); git(root, 'init', '-q', '-b', 'main');
    for (const [path, body] of Object.entries(files)) write(path, body);
    commit(root);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, join(root, subfolder), JSON.stringify({ federated: false, ...config })]);
    if (mode === 'managed') {
      await claimWorktree(engine, id, join(root, subfolder));
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
    const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
      const spies = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})];
      try { return await run(); } finally { for (const spy of spies) spy.mockRestore(); }
    };
    const extract = (...args: string[]) => quietly(() => runExtract(engine, [...args, '--source-id', id]));
    return {
      id, root, write, extract,
      sync: (extra: Partial<SyncOpts> = {}) => quietly(() => performSync(engine, { ...(mode === 'classic' ? { repoPath: join(root, subfolder) } : {}), sourceId: id, noPull: true, noEmbed: true, ...extra })),
      stale: () => extract('--stale'),
      touch: () => engine.executeRaw('UPDATE pages SET links_extracted_at=NULL WHERE source_id=$1', [id]),
      links: async () => (await engine.executeRaw<{ edge: string }>(`SELECT DISTINCT f.slug||' '||l.link_type||' '||t.slug AS edge FROM links l
        JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id WHERE f.source_id=$1 ORDER BY 1`, [id])).map(row => row.edge),
      wanted: async () => (await engine.executeRaw<{ target_ref: string }>(`SELECT DISTINCT w.target_ref FROM wanted_links w JOIN pages p ON p.id=w.origin_page_id
        WHERE p.source_id=$1 ORDER BY 1`, [id])).map(row => row.target_ref),
      timeline: async () => (await engine.executeRaw<{ entry: string }>(`SELECT p.slug||' '||t.summary AS entry FROM timeline_entries t JOIN pages p ON p.id=t.page_id
        WHERE p.source_id=$1 ORDER BY 1`, [id])).map(row => row.entry),
    };
  }
  type Source = Awaited<ReturnType<typeof source>>;

  for (const mode of ['classic', 'managed'] as const) describe(mode, () => {
    const it = (name: string, run: () => Promise<void>) => test(name, () => withEnv(env, async () => {
      try { await run(); } finally { await disposePersistenceConsumer(engine); }
    }), 240_000);

    const RENAMED = {
      'notes/plan.md': note('Plan', 'The plan, with enough words for Git to see one rename.'),
      'notes/wiki.md': note('Wiki', 'See [[notes/plan]] and [[notes/never-written]].'),
      'notes/markdown.md': note('Markdown', 'See [the plan](plan.md).'),
      'people/alice-old.md': note('Alice Example', 'Alice, with enough words for Git to see one rename.', 'person'),
      'people/bob-example.md': note('Bob Example', 'Bob.', 'person'),
      'meetings/2026-01-05-review.md': note('Review', 'Attendees: [[people/alice-old]], [[people/bob-example]]\n\nAbout [[notes/plan]].', 'meeting'),
    };
    const KEPT = [
      'meetings/2026-01-05-review mentions notes/river-plan', 'notes/markdown mentions notes/river-plan', 'notes/wiki mentions notes/river-plan',
      'people/alice-new attended meetings/2026-01-05-review', 'people/bob-example attended meetings/2026-01-05-review',
    ];
    async function renamed(): Promise<Source> {
      const s = await source(mode, RENAMED);
      await s.sync(); await s.stale();
      git(s.root, 'mv', 'notes/plan.md', 'notes/river-plan.md'); git(s.root, 'mv', 'people/alice-old.md', 'people/alice-new.md'); commit(s.root);
      await s.sync();
      expect(await s.links()).toEqual(KEPT);
      return s;
    }

    const rebuilds: Array<[string, (s: Source) => Promise<unknown>]> = [
      ['extract links', s => s.extract('links', '--dir', s.root)],
      ['extract links --source db', s => s.extract('links', '--source', 'db')],
      ['extract --stale', async s => { await s.touch(); await s.stale(); }],
      ['the sweep of gbrain serve', async s => { await s.touch(); await runMaintenanceSweep(engine, { sourceId: s.id, budgetMs: 60_000, batchLimit: 20, capabilities: { chat: false } as never }); }],
      ['the reconciliation of a company brain', async s => expect(await reconcileSourceLinks(engine, s.id, { pack: (await loadActivePackForLocalEngine(engine, { sourceId: s.id }))!.manifest }))
        .toMatchObject({ ok: true, complete: true, pagesProcessed: 6 })],
      ['a sync of the edited notes', async s => {
        for (const path of ['notes/wiki.md', 'notes/markdown.md', 'meetings/2026-01-05-review.md'] as const) s.write(path, `${RENAMED[path]}\nEdited ${randomUUID()}.\n`);
        commit(s.root); await s.sync();
      }],
    ];
    for (const [name, rebuild] of rebuilds) it(`${name} keeps the links to renamed pages, and restores them once they are gone`, async () => {
      const s = await renamed();
      await rebuild(s);
      expect(await s.links()).toEqual(KEPT);
      expect(await s.wanted()).not.toContain('notes/plan');
      await engine.executeRaw('DELETE FROM links WHERE from_page_id IN (SELECT id FROM pages WHERE source_id=$1)', [s.id]);
      await rebuild(s);
      expect(await s.links()).toEqual(KEPT);
    });

    const PEOPLE = {
      'companies/acme-example.md': note('Acme Example', 'A company page with enough words for Git to see one rename.', 'company'),
      'companies/widget-example.md': note('Widget Example', 'Another company page, whose words are its own.', 'company'),
      'people/alice-example.md': note('Alice Example', 'Works at [[companies/acme-example]].\n\n## Timeline\n\n- **2022-11-30** | Left [[companies/acme-example]]', 'person'),
      'people/bob-example.md': note('Bob Example', 'A person.', 'person', 'company: [{ name: Widget Example, until: 2022-11 }]\n'),
      'people/carol-example.md': note('Carol Example', 'A person.', 'person', 'company: [{ name: Acme Example, until: 2022-11 }]\n'),
      'people/dave-example.md': note('Dave Example', 'Works at [[companies/acme-example]].\n\n## Timeline\n\n- **2022-11-30** | Ended works_at [[companies/acme-example]]', 'person'),
      'people/erin-example.md': note('Erin Example', 'Works at [[companies/acme-example]].', 'person'),
    };
    const jobs = async (s: Source) => (await engine.executeRaw<{ job: string }>(`SELECT p.slug||' '||c.slug||' '||r.status_now||' '||COALESCE(r.last_end::text, '') AS job
      FROM link_relationships r JOIN pages p ON p.id=r.from_page_id JOIN pages c ON c.id=r.to_page_id
      WHERE p.source_id=$1 AND r.link_type='works_at' AND r.scope='all' ORDER BY 1`, [s.id])).map(row => row.job.trim());
    for (const [name, rebuild] of rebuilds.filter(([name]) => name !== 'a sync of the edited notes' && name !== 'the reconciliation of a company brain')) it(`${name} keeps who left a company, after a rename and when only the frontmatter says so`, async () => {
      const s = await source(mode, PEOPLE);
      await s.sync(); await s.extract('links', '--source', 'db', '--include-frontmatter');
      const left = await jobs(s);
      expect(left).toHaveLength(5);
      git(s.root, 'mv', 'companies/acme-example.md', 'companies/acme-group.md'); commit(s.root);
      await s.sync();
      const renamedJobs = left.map(job => job.replace('acme-example', 'acme-group'));
      expect(await jobs(s)).toEqual(renamedJobs);
      await rebuild(s);
      expect(await jobs(s)).toEqual(renamedJobs);
      // The dates an earlier rebuild already took away come back.
      await engine.executeRaw('DELETE FROM link_transitions WHERE source_id=$1', [s.id]);
      await rebuild(s);
      expect(await jobs(s)).toEqual(renamedJobs);
    });

    it('a new page at the old name gets the link, and a name no page ever had stays wanted', async () => {
      const s = await renamed();
      await s.extract('links', '--source', 'db');
      expect(await s.wanted()).toEqual(['notes/never-written']);
      s.write('notes/plan.md', note('Another plan', 'A new page.')); commit(s.root);
      await s.sync(); await s.extract('links', '--source', 'db');
      const links = await s.links();
      expect(links).toContain('notes/wiki mentions notes/plan');
      expect(links).not.toContain('notes/wiki mentions notes/river-plan');
      await s.extract('links', '--dir', s.root);
      expect(await s.links()).toEqual(links);
    });

    it('a page that keeps an accent or a double hyphen in its slug keeps its links and timeline', async () => {
      const entry = (what: string) => `\n\n## Timeline\n\n- **2026-01-05** | ${what}`;
      const cafe = (body: string) => note('Cafe', `${body} See [[notes/bar]].${entry('Opened')}`, 'note', 'slug: notes/café\n');
      const dash = (body: string) => note('Dash', `${body} See [[notes/bar]].${entry('Dashed')}`, 'note', 'slug: notes/a--b\n');
      const bar = (body: string) => note('Bar', `${body} See [[notes/café]], [the cafe](café.md) and [[notes/a--b]].${entry('Barred')}`);
      const s = await source(mode, { 'notes/café.md': cafe('The cafe.'), 'notes/a--b.md': dash('Two hyphens.'), 'notes/bar.md': bar('The bar.') });
      await s.sync(); await s.stale();
      // Managed sync stores these pages under the plain slugs, classic sync under the ones their files state.
      const [cafeSlug, dashSlug] = mode === 'classic' ? ['notes/café', 'notes/a--b'] : ['notes/cafe', 'notes/a-b'];
      const pairs = async () => [...new Set((await s.links()).map(edge => edge.replace(/ \S+ /, ' -> ')))].sort();
      const links = [`${cafeSlug} -> notes/bar`, `${dashSlug} -> notes/bar`, `notes/bar -> ${cafeSlug}`, `notes/bar -> ${dashSlug}`].sort(), timeline = await s.timeline();
      expect(await pairs()).toEqual(links);
      expect(timeline).toHaveLength(3);
      const same = async () => { expect(await pairs()).toEqual(links); expect(await s.timeline()).toEqual(timeline); };
      s.write('notes/bar.md', bar('The bar, edited.')); commit(s.root); await s.sync(); await same();
      s.write('notes/café.md', cafe('The cafe, edited.')); s.write('notes/a--b.md', dash('Edited.')); commit(s.root); await s.sync(); await same();
      await s.extract('links', '--dir', s.root); await same();
      await engine.executeRaw('DELETE FROM links WHERE from_page_id IN (SELECT id FROM pages WHERE source_id=$1)', [s.id]);
      await s.extract('links', '--dir', s.root); await same();
      await s.extract('timeline', '--dir', s.root); await same();
      await s.extract('all', '--dir', s.root); await same();
      if (mode === 'managed') return;
      // The same stored pages once the brain is managed, where `extract links` still walks the files.
      await claimWorktree(engine, s.id, s.root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await s.extract('links', '--dir', s.root); await same();
    });

    if (mode === 'classic') for (const pin of ['source-root', 'git-root'] as const) it(`a source in a subfolder, pinned ${pin}, never reads a file outside it for an accented page`, async () => {
      const slug = pin === 'source-root' ? 'notes/café' : 'docs/notes/café', bar = pin === 'source-root' ? 'notes/bar' : 'docs/notes/bar';
      const s = await source(mode, {
        'docs/notes/cafe.md': note('Cafe', `See [[${bar}]].\n\n## Timeline\n\n- **2026-01-05** | Opened`, 'note', `slug: ${slug}\n`),
        'docs/notes/bar.md': note('Bar', `See [[${slug}]].`),
        'notes/cafe.md': note('Elsewhere', 'Not in the source.\n\n## Timeline\n\n- **2026-01-05** | Elsewhere'),
      }, 'docs', { slug_root_mode: pin });
      await s.sync(); await s.stale();
      const links = await s.links(), timeline = [`${slug} Opened`];
      expect(links.map(edge => edge.replace(/ \S+ /, ' -> '))).toEqual([`${bar} -> ${slug}`, `${slug} -> ${bar}`].sort());
      expect(await s.timeline()).toEqual(timeline);
      s.write('docs/notes/cafe.md', note('Cafe', `Edited. See [[${bar}]].\n\n## Timeline\n\n- **2026-01-05** | Opened`, 'note', `slug: ${slug}\n`));
      commit(s.root); await s.sync(); await s.stale();
      expect(await s.links()).toEqual(links);
      expect(await s.timeline()).toEqual(timeline);
    });
  });
});
