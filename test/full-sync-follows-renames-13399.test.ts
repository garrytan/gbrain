/**
 * #13399: a full sync on a brain without managed writes follows the files renamed since the last sync, as an ordinary sync
 * does. The page keeps its id with its takes, grades, raw data, tags, identity record, facts, timeline, links and versions. When the last synced
 * commit is gone, a page moves to the one new file that has its text unchanged; with several, nothing moves and sync says so.
 *
 * PGLite, and Postgres too when DATABASE_URL is set. No embeddings.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync, type SyncOpts } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const LONG = Array.from({ length: 40 }, (_, i) => `Line ${i} of a long synthetic observation.`).join('\n');
const person = (title: string, body = LONG, id?: string) => `---\ntype: person\ntitle: ${title}\n${id ? `id: ${id}\n` : ''}---\n\n${body}\n`;
const ROWS = { raw: 1, identity: 1, grades: 1, tags: 1, timeline: 1, links: 1, versions: 1 };

for (const kind of testBackends()) describe(`full sync follows renames (${kind})`, () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-full-renames-'));
  let engine: BrainEngine, close: (() => Promise<void>) | undefined, source: string, root: string, base: string;
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'change'); };
  const file = (path: string) => join(root, base, path);
  const mv = (from: string, to: string) => git('mv', join(base, from), join(base, to));
  const sync = (extra: Partial<SyncOpts> = {}) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
    performSync(engine, { sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra }));
  const purge = () => withEnv({ GBRAIN_HOME: home }, () => purgeDeletedPagesForCycle(engine, 0));
  const holds = async () => ((await readGitSourceHolds(engine, { sourceIds: [source] }))[0]?.holds ?? []).map(hold => [hold.path, hold.code]);
  const page = async (id: number) => (await engine.executeRaw<Record<string, unknown>>(`SELECT slug, source_path AS path, deleted_at IS NULL AS live,
      (SELECT count(*)::int FROM raw_data r WHERE r.page_id=p.id) AS raw, (SELECT count(*)::int FROM entity_identities e WHERE e.page_id=p.id) AS identity,
      (SELECT count(*)::int FROM takes t WHERE t.page_id=p.id AND t.resolved_outcome) AS grades, (SELECT count(*)::int FROM tags g WHERE g.page_id=p.id AND g.tag='kept') AS tags,
      (SELECT count(*)::int FROM timeline_entries e WHERE e.page_id=p.id) AS timeline, (SELECT count(*)::int FROM links l WHERE l.to_page_id=p.id AND l.link_source='manual') AS links,
      (SELECT count(*)::int FROM page_versions v WHERE v.page_id=p.id AND v.compiled_truth='An earlier text.') AS versions,
      (SELECT count(*)::int FROM facts f WHERE f.source_id=p.source_id AND f.entity_slug=p.slug) AS facts FROM pages p WHERE id=$1`, [id]))[0];
  const live = async () => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug', [source])).map(row => row.slug);
  /** people/old, synced, with a graded take, raw data, a tag, an identity record, a fact, a dated event, a link to it and an earlier version. */
  const arrange = async (subdir = '', noteId?: string) => {
    base = subdir;
    mkdirSync(file('people'), { recursive: true });
    writeFileSync(file('people/old.md'), person('Alice Example', LONG, noteId));
    writeFileSync(file('people/peer.md'), person('Peer Example', 'Peer is someone else.'));
    commit();
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [source, join(root, base)]);
    await sync();
    const [{ id }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/old'", [source]) as [{ id: number }];
    await engine.executeRaw(`INSERT INTO raw_data(page_id,source,data) VALUES($1,'crm','{"a":1}')`, [id]);
    await engine.executeRaw("INSERT INTO tags(page_id,tag) VALUES($1,'kept')", [id]);
    await engine.executeRaw('INSERT INTO entity_identities(entity_id,source_id,page_id,canonical) VALUES($1,$2,$3,true)', [`old-${source}`, source, id]);
    await engine.executeRaw("INSERT INTO takes(page_id,row_num,claim,kind,holder,resolved_at,resolved_outcome,resolved_quality,resolved_by) VALUES($1,1,'It ships by May','bet','self',now(),true,'correct','owner')", [id]);
    await engine.executeRaw("INSERT INTO facts(source_id,entity_slug,fact,source) VALUES($1,'people/old','Alice likes tea.','test')", [source]);
    await engine.executeRaw("INSERT INTO timeline_entries(page_id,date,source,summary) VALUES($1,'2026-01-02','manual','Met Alice Example')", [id]);
    await engine.executeRaw("INSERT INTO links(from_page_id,to_page_id,link_type,context,link_source) SELECT id,$2,'mentions','','manual' FROM pages WHERE source_id=$1 AND slug='people/peer'", [source, id]);
    await engine.executeRaw("INSERT INTO page_versions(page_id,compiled_truth) VALUES($1,'An earlier text.')", [id]);
    return id;
  };
  /** A page that only the database has. */
  const stored = async (slug: string, body: string) => {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body, frontmatter: { id: `stored-${slug}` } }, { sourceId: source });
    return (await engine.executeRaw<{ id: number }>('SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2', [source, slug]))[0]!.id;
  };
  /** Replaces the synced commit with another of the same files and drops its object. */
  const rewriteHistory = () => {
    git('checkout', '-q', '--orphan', 'rewritten'); git('commit', '-qm', 'rewritten');
    for (const branch of git('branch', '--format=%(refname:short)').split('\n')) if (branch !== 'rewritten') git('branch', '-D', branch);
    git('reflog', 'expire', '--expire=now', '--all'); git('gc', '-q', '--prune=now');
  };
  const moved = async (id: number, slug = 'people/new') => {
    const expected = { slug, path: `${slug}.md`, live: true, ...ROWS, facts: 1 };
    expect(await page(id)).toEqual(expected);
    await purge(); await sync(); await sync({ full: true }); await purge();
    expect(await page(id)).toEqual(expected);
  };

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  beforeEach(() => {
    source = `fr-${randomUUID().slice(0, 12)}`; root = join(home, source);
    mkdirSync(root, { recursive: true });
    git('init', '-q');
  });
  afterAll(async () => {
    if (close) await close(); else await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  for (const [what, extra] of [['--full', { full: true }], ['--include-gitignored', { includeGitignored: true }]] as const) {
    test(`${what} after a rename: the page moves with everything saved on it`, async () => {
      const id = await arrange();
      mv('people/old.md', 'people/new.md'); commit();
      expect(await sync(extra)).toMatchObject({ status: 'first_sync', renamed: 1, deleted: 0 });
      expect(await live()).toEqual(['people/new', 'people/peer']);
      await moved(id);
    }, 120_000);
  }

  test('--full after a rename with an edit: the page moves and takes the edit', async () => {
    const id = await arrange();
    mv('people/old.md', 'people/new.md'); writeFileSync(file('people/new.md'), person('Alice Example', `${LONG}\nAn added line.`)); commit();
    await sync({ full: true });
    expect((await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM pages WHERE id=$1', [id]))[0]!.body).toContain('An added line.');
    await moved(id);
  }, 120_000);

  test('--full after an uncommitted rename: the page moves', async () => {
    const id = await arrange();
    mv('people/old.md', 'people/new.md');
    await sync({ full: true });
    await moved(id);
  }, 120_000);

  test('--full on a source in a folder of its repository: the page moves', async () => {
    const id = await arrange('notes');
    mv('people/old.md', 'people/new.md'); commit();
    await sync({ full: true });
    await moved(id);
  }, 120_000);

  test('--full after a rename whose new file is refused: the file is held and the page waits, then moves', async () => {
    const id = await arrange();
    mv('people/old.md', 'people/new.md'); writeFileSync(file('people/new.md'), person('Alice Example').replace('type: person', 'type: person\nslug: people/another')); commit();
    await sync({ full: true });
    expect((await holds()).map(([path]) => path)).toEqual(['people/new.md']);
    expect(await page(id)).toMatchObject({ slug: 'people/old', live: true, ...ROWS, facts: 1 });
    writeFileSync(file('people/new.md'), person('Alice Example')); commit();
    await sync({ full: true });
    expect(await holds()).toEqual([]);
    await moved(id);
  }, 120_000);

  test('a rewritten history without the last synced commit: the page moves to the one new file with its text', async () => {
    const id = await arrange();
    rewriteHistory(); mv('people/old.md', 'people/new.md'); commit();
    await sync();
    expect(await live()).toEqual(['people/new', 'people/peer']);
    await moved(id);
  }, 120_000);

  test('a rewritten history with two new files that have the text: nothing moves, sync names them, and the way out keeps the page', async () => {
    const id = await arrange();
    rewriteHistory(); copyFileSync(file('people/old.md'), file('people/copy.md')); mv('people/old.md', 'people/new.md'); commit();
    const printed: string[] = [];
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { printed.push(args.join(' ')); });
    try {
      for (let i = 0; i < 5; i++) expect(await sync()).toMatchObject({ status: 'partial', reason: 'rename_unclear', deleted: 0 });
    } finally { spy.mockRestore(); }
    for (const name of ['people/old', 'people/copy.md', 'people/new.md']) expect(printed.join('\n')).toContain(name);
    await purge();
    expect(await live()).toEqual(['people/old', 'people/peer']);
    expect(await page(id)).toMatchObject({ slug: 'people/old', live: true, ...ROWS, facts: 1 });
    mv('people/copy.md', 'people/old.md'); commit();
    expect(await sync()).toMatchObject({ status: 'first_sync' });
    expect(await live()).toEqual(['people/new', 'people/old', 'people/peer']);
    await moved(id, 'people/old');
  }, 180_000);

  test('a rewritten history with a copy in an excluded folder: the page moves to the file sync reads', async () => {
    const id = await arrange();
    rewriteHistory(); mkdirSync(file('drafts')); copyFileSync(file('people/old.md'), file('drafts/copy.md')); mv('people/old.md', 'people/new.md'); commit();
    await sync({ exclude: ['drafts/**'] });
    expect(await page(id)).toMatchObject({ slug: 'people/new', live: true, ...ROWS, facts: 1 });
    expect(await live()).toEqual(['people/new', 'people/peer']);
  }, 180_000);

  test('a rewritten history with a new file that has the text and another id: the page does not go to that file', async () => {
    const id = await arrange('', 'alice-example');
    rewriteHistory(); git('rm', '-q', 'people/old.md'); writeFileSync(file('people/other.md'), person('Alice Example', LONG, 'another-example')); commit();
    await sync();
    expect(await page(id)).toMatchObject({ slug: 'people/old', live: false });
    expect(await live()).toEqual(['people/other', 'people/peer']);
  }, 180_000);

  test('sync.max_deletes=0: a file renamed onto a page stored without a file does not cost the renamed page anything', async () => {
    const id = await arrange();
    await stored('people/new', 'Another page.');
    await engine.setConfig('sync.max_deletes', '0');
    try {
      mv('people/old.md', 'people/new.md'); commit();
      await sync({ full: true });
      await purge();
      expect(await page(id)).toEqual({ slug: 'people/old', path: 'people/old.md', live: true, ...ROWS, facts: 1 });
    } finally { await engine.setConfig('sync.max_deletes', '500'); }
  }, 120_000);

  test('sync.max_deletes=0: two files renamed onto one page name keep both pages', async () => {
    const id = await arrange();
    await engine.setConfig('sync.max_deletes', '0');
    try {
      const before = await live();
      mv('people/old.md', 'people/New Name.md'); mv('people/peer.md', 'people/new-name.md'); commit();
      await sync({ full: true });
      await purge();
      expect(await live()).toEqual(expect.arrayContaining(before));
      expect(await page(id)).toMatchObject({ live: true, ...ROWS });
    } finally { await engine.setConfig('sync.max_deletes', '500'); }
  }, 120_000);

  test('a file moved out of an excluded folder does not take a page stored without a file at its old name', async () => {
    await arrange();
    mkdirSync(file('drafts'), { recursive: true }); writeFileSync(file('drafts/plan.md'), person('Plan', 'A draft plan.')); commit();
    await sync({ exclude: ['drafts/**'] });
    const id = await stored('drafts/plan', 'A page of its own.');
    mv('drafts/plan.md', 'people/plan.md'); commit();
    await sync({ full: true, exclude: ['drafts/**'] });
    expect(await page(id)).toMatchObject({ slug: 'drafts/plan', path: null, live: true });
    expect(await live()).toContain('people/plan');
  }, 120_000);

  test('a committed rename undone on disk leaves the page with its file', async () => {
    const id = await arrange('', 'alice-example');
    const original = person('Alice Example', LONG, 'alice-example');
    mv('people/old.md', 'people/new.md'); commit();
    writeFileSync(file('people/old.md'), original); writeFileSync(file('people/new.md'), person('Another Example', 'Someone else.', 'another-example'));
    await sync({ full: true });
    expect(await page(id)).toEqual({ slug: 'people/old', path: 'people/old.md', live: true, ...ROWS, facts: 1 });
  }, 120_000);

  test('a committed rename whose new file was replaced on disk by another note does not give that note the page', async () => {
    const id = await arrange('', 'alice-example');
    mv('people/old.md', 'people/new.md'); commit();
    writeFileSync(file('people/new.md'), person('Another Example', 'Someone else.', 'another-example'));
    await sync({ full: true });
    expect(await page(id)).toMatchObject({ slug: 'people/old', ...ROWS });
    const [taken] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/new' AND deleted_at IS NULL", [source]);
    expect(taken!.id).not.toBe(id);
  }, 120_000);

  test('a file renamed in a commit and again before the next commit takes its page to the last name', async () => {
    const id = await arrange();
    mv('people/old.md', 'people/middle.md'); commit();
    mv('people/middle.md', 'people/new.md');
    await sync({ full: true });
    expect(await page(id)).toEqual({ slug: 'people/new', path: 'people/new.md', live: true, ...ROWS, facts: 1 });
    commit();
    await moved(id);
  }, 120_000);

  for (const [what, before, after] of [['another numeric id', 'id: 123', 'id: 456'], ['a page name of another page', 'id: 123', 'id: 123\nslug: people/another'],
    ['no private label', 'visibility: private', 'aliases: []'], ['other readers', 'readable_by:\n  - member:alice-example', 'aliases: []']] as const) {
    test(`a rewritten history: a new file with a note's text and ${what} does not take its page`, async () => {
      await arrange();
      const body = (head: string) => person('Note Example', 'A long enough note about one thing.').replace('type: person', `type: person\n${head}`);
      writeFileSync(file('people/note.md'), body(before)); commit();
      await sync({ full: true });
      const [{ id }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/note'", [source]) as [{ id: number }];
      rewriteHistory();
      git('rm', '-q', 'people/note.md'); writeFileSync(file('people/other.md'), body(after)); commit();
      await sync();
      expect(await page(id)).toMatchObject({ slug: 'people/note' });
    }, 180_000);
  }

  test('a rewritten history: a new file with the text of a private note that no commit had does not take its page', async () => {
    await arrange();
    const body = person('Note Example', 'A long enough note about one thing.');
    writeFileSync(file('people/note.md'), body);
    await sync({ full: true });
    const [{ id }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/note'", [source]) as [{ id: number }];
    rmSync(file('people/note.md'));
    rewriteHistory();
    writeFileSync(file('people/public-note.md'), body); commit();
    await sync();
    await purge();
    expect(await page(id)).toMatchObject({ slug: 'people/note', live: true });
    expect(await live()).toContain('people/public-note');
  }, 180_000);

  for (const [what, rewritten, edited] of [['a rename', false, false], ['a rename with an edit', false, true], ['a rename and a rewritten history', true, false]] as const) test(`--full after ${what} of a private note: the page keeps its mark, and so does the file`, async () => {
    await arrange();
    const secret = (body: string) => person('Note Example', body).replace('type: person', 'type: person\nvisibility: private');
    writeFileSync(file('people/note.md'), secret(LONG)); commit(); await sync();
    const [{ id }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/note'", [source]) as [{ id: number }];
    if (rewritten) rewriteHistory();
    mkdirSync(file('open'), { recursive: true }); mv('people/note.md', 'open/note.md');
    if (edited) writeFileSync(file('open/note.md'), secret(`${LONG}\nAn added line.`));
    commit();
    for (let i = 0; i < 2; i++) {
      await sync({ full: true });
      expect(await engine.executeRaw("SELECT id::int AS id, slug, frontmatter->>'visibility' AS mark FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND title='Note Example'", [source])).toEqual([{ id, slug: 'open/note', mark: 'private' }]);
      expect(readFileSync(file('open/note.md'), 'utf8')).toContain('visibility: private');
    }
  }, 180_000);

  test('a rewritten history with an unclear page keeps what another held rename still owes', async () => {
    const id = await arrange();
    writeFileSync(file('people/held.md'), person('Held Example')); commit();
    await sync();
    const [{ id: other }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/held'", [source]) as [{ id: number }];
    mv('people/held.md', 'people/refused.md'); writeFileSync(file('people/refused.md'), person('Held Example').replace('type: person', 'type: person\nslug: people/another')); commit();
    await sync({ full: true });
    const before = await holds();
    writeFileSync(file('people/refused.md'), person('Held Example'));
    git('commit', '-qam', 'fix it');
    await engine.executeRaw("UPDATE pages SET compiled_truth='Edited in the brain.', knowledge_revision=gen_random_uuid() WHERE id=$1", [other]);
    rewriteHistory();
    copyFileSync(file('people/old.md'), file('people/copy.md')); mv('people/old.md', 'people/new.md'); commit();
    expect(await sync()).toMatchObject({ status: 'partial', reason: 'rename_unclear' });
    expect((await holds()).map(([path]) => path)).toEqual(before.map(([path]) => path));
    mv('people/copy.md', 'people/old.md'); commit();
    await sync();
    await purge();
    expect(await page(other)).toMatchObject({ slug: 'people/held', live: true });
    expect(await page(id)).toMatchObject({ slug: 'people/old', live: true });
  }, 180_000);

  test('a deleted file still deletes its page: --full, and after a history rewrite', async () => {
    const id = await arrange();
    git('rm', '-q', 'people/old.md'); writeFileSync(file('people/other.md'), person('Another Example', 'Someone else entirely.')); commit();
    await sync({ full: true });
    expect(await page(id)).toMatchObject({ slug: 'people/old', live: false });
    const [{ id: peer }] = await engine.executeRaw<{ id: number }>("SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='people/peer'", [source]) as [{ id: number }];
    rewriteHistory(); git('rm', '-q', 'people/peer.md'); commit();
    await sync();
    expect(await page(peer)).toMatchObject({ slug: 'people/peer', live: false });
  }, 120_000);
});
