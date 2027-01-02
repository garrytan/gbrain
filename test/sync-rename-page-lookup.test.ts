/**
 * confirmRenameIdentities finds each renamed file's page by key, on a real database. The wrong page would lend its title
 * to another file's rename, which joins two different pages, so every case pins which page's title decides.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { confirmRenameIdentities } from '../src/core/sync-rename-identity.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

interface Page { slug: string; path: string | null; title: string; source?: string; deleted?: boolean; private?: boolean }
type Rename = [from: string, to: string, newTitle: string];
const strip = (path: string) => path.replace(/^notes\//, '');

for (const kind of testBackends()) describe(`page lookup of renamed files (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    await engine.executeRaw("INSERT INTO sources(id, name, config) VALUES ('mine', 'mine', '{}'), ('other', 'other', '{}')");
  }, 120_000);
  afterAll(async () => { if (close) await close(); else await engine.disconnect(); });
  beforeEach(async () => { await engine.executeRaw('DELETE FROM pages'); });

  /** The renames that keep their page. Every old file says `File title`; only the stored page can match the new title. */
  async function kept(pages: Page[], renames: Rename[], sourcePathOf?: (path: string) => string, reader: Pick<BrainEngine, 'executeRaw'> = engine): Promise<string[]> {
    for (const page of pages) await engine.executeRaw(
      `INSERT INTO pages(source_id, slug, source_path, type, title, frontmatter, deleted_at) VALUES ($1, $2, $3, 'note', $4, $5::text::jsonb, CASE WHEN $6::boolean THEN now() END)`,
      [page.source ?? 'mine', page.slug, page.path, page.title, JSON.stringify(page.private ? { visibility: 'private' } : {}), page.deleted ?? false]);
    const root = mkdtempSync(join(tmpdir(), 'gbrain-rename-lookup-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
      const write = (path: string, title: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), `---\ntitle: ${title}\n---\n\nBody\n`); };
      for (const [from] of renames) write(from, 'File title');
      git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'initial');
      for (const [, to, title] of renames) write(to, title);
      const result = await confirmRenameIdentities(reader, root, 'HEAD', null,
        { added: [], modified: [], deleted: [], renamed: renames.map(([from, to]) => ({ from, to, similarity: 80 })) }, { sourceId: 'mine', sourcePathOf });
      return result.renamed.map(rename => rename.from).sort();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }

  test('a page is found by its Git path, its path inside the source, or its slug when it has no path', async () => {
    const renames: Rename[] = [['notes/a.md', 'new/a.md', 'Alpha'], ['notes/b.md', 'new/b.md', 'Beta'], ['notes/c.md', 'new/c.md', 'Gamma'], ['notes/d.md', 'new/d.md', 'Delta']];
    expect(await kept([
      { slug: 'x/a', path: 'notes/a.md', title: 'Alpha' }, { slug: 'x/b', path: 'b.md', title: 'Beta' },
      { slug: 'c', path: null, title: 'Gamma' }, { slug: 'd', path: 'elsewhere.md', title: 'Delta' },
    ], renames, strip)).toEqual(['notes/a.md', 'notes/b.md', 'notes/c.md']);
  });

  test('names that are nearly the same never lend each other a title', async () => {
    const names = ['notes/plan.md', 'notes/plan-1.md', 'notes/plan 1.md', 'notes/pla.md', 'notes/sub/plan.md', 'notes/caf\u00e9.md', 'notes/cafe\u0301s.md', 'plan.md'];
    const pages = names.map((path, i) => ({ slug: `p/${i}`, path, title: `Title ${i}` }));
    expect(await kept(pages, names.map((path, i): Rename => [path, `new/${i}.md`, `Title ${i}`]))).toEqual([...names].sort());
    await engine.executeRaw('DELETE FROM pages');
    // Every new file carries its neighbour's title: no pair may keep a page.
    expect(await kept(pages, names.map((path, i): Rename => [path, `new/${i}.md`, `Title ${(i + 1) % names.length}`]))).toEqual([]);
  });

  test('several pages with the same title confirm nothing', async () => {
    const renames: Rename[] = [['notes/a.md', 'new/a.md', 'Shared'], ['notes/b.md', 'new/b.md', 'Shared'], ['notes/c.md', 'new/c.md', 'Taken']];
    expect(await kept([
      { slug: 'notes/a', path: 'notes/a.md', title: 'Shared' }, { slug: 'notes/b', path: null, title: 'Shared' },
      { slug: 'notes/c', path: 'notes/c.md', title: 'Taken' }, { slug: 'people/other', path: 'people/other.md', title: 'Taken' },
    ], renames)).toEqual([]);
  });

  test('a deleted page and a page of another source are never the renamed file\'s page', async () => {
    const renames: Rename[] = [['notes/a.md', 'new/a.md', 'Deleted title'], ['notes/b.md', 'new/b.md', 'Other title'], ['notes/c.md', 'new/c.md', 'Live title']];
    expect(await kept([
      { slug: 'notes/a', path: 'notes/a.md', title: 'Deleted title', deleted: true }, { slug: 'notes/b', path: 'notes/b.md', title: 'Other title', source: 'other' },
      { slug: 'old/c', path: 'notes/c.md', title: 'Deleted copy', deleted: true }, { slug: 'notes/c', path: 'notes/c.md', title: 'Other copy', source: 'other' }, { slug: 'notes/c', path: 'notes/c.md', title: 'Live title' },
    ], renames)).toEqual(['notes/c.md']);
  });

  test('a private page keeps its own rename and lends its title to no other file', async () => {
    const pages: Page[] = [{ slug: 'notes/diary', path: 'notes/diary.md', title: 'Private title', private: true }, { slug: 'notes/diary-2', path: 'notes/diary-2.md', title: 'Open title' }];
    expect(await kept(pages, [['notes/diary.md', 'new/diary.md', 'Private title'], ['notes/diary-2.md', 'new/diary-2.md', 'Open title']])).toEqual(['notes/diary-2.md', 'notes/diary.md']);
    await engine.executeRaw('DELETE FROM pages');
    expect(await kept(pages, [['notes/diary.md', 'new/diary.md', 'Open title'], ['notes/diary-2.md', 'new/diary-2.md', 'Private title']])).toEqual([]);
  });

  test('a page with the file\'s path wins over a page without a path that has its slug', async () => {
    const renames: Rename[] = [['notes/a.md', 'new/a.md', 'By path'], ['notes/b.md', 'new/b.md', 'By slug']];
    expect(await kept([
      { slug: 'notes/a', path: null, title: 'Other' }, { slug: 'x/a', path: 'notes/a.md', title: 'By path' },
      { slug: 'notes/b', path: null, title: 'By slug' }, { slug: 'x/b', path: 'notes/b.md', title: 'Other b' },
    ], renames)).toEqual(['notes/a.md']);
  });

  test('of a page under the Git path and one under the source path, the first the database returns decides', async () => {
    const pages: Page[] = [{ slug: 'x/git', path: 'notes/a.md', title: 'Git path' }, { slug: 'x/source', path: 'a.md', title: 'Source path' }];
    for (const first of ['Git path', 'Source path']) for (const title of ['Git path', 'Source path']) {
      await engine.executeRaw('DELETE FROM pages');
      const ordered = { executeRaw: async (sql: string, params?: unknown[]) => {
        const rows = await engine.executeRaw<Record<string, unknown>>(sql, params);
        return rows.sort((a, b) => Number(b.title === first) - Number(a.title === first));
      } } as Pick<BrainEngine, 'executeRaw'>;
      expect(await kept(pages, [['notes/a.md', 'new/a.md', title]], strip, ordered)).toEqual(title === first ? ['notes/a.md'] : []);
    }
  });

  test('of two rows for one key, the first the database returns decides', async () => {
    const twice = (rows: Array<Record<string, unknown>>) => ({ executeRaw: async (sql: string) => sql.includes('AS fm_id') ? [] : rows }) as unknown as Pick<BrainEngine, 'executeRaw'>;
    for (const path of ['notes/a.md', null]) {
      const rows = [{ slug: 'notes/a', source_path: path, title: 'First' }, { slug: 'notes/a', source_path: path, title: 'Second' }];
      expect(await kept([], [['notes/a.md', 'new/a.md', 'First']], undefined, twice(rows))).toEqual(['notes/a.md']);
      expect(await kept([], [['notes/a.md', 'new/a.md', 'Second']], undefined, twice(rows))).toEqual([]);
    }
  });

  test('without a page of its own a file is compared by the title it has, and an empty path is not a missing one', async () => {
    expect(await kept([], [['notes/a.md', 'new/a.md', 'File title']])).toEqual(['notes/a.md']);
    expect(await kept([{ slug: 'notes/a', path: '', title: 'Stored' }], [['notes/a.md', 'new/a.md', 'Stored']])).toEqual([]);
  });

  test('two files with one path inside the source share its page, so neither keeps it', async () => {
    const renames: Rename[] = [['notes/a.md', 'new/a.md', 'Shared page'], ['a.md', 'new/b.md', 'Shared page']];
    expect(await kept([{ slug: 'a', path: 'a.md', title: 'Shared page' }], renames, strip)).toEqual([]);
  });

  test('looking up many renamed pages reads each stored page a fixed number of times', async () => {
    const count = 300;
    const pages = Array.from({ length: count }, (_, i) => ({ slug: `notes/n${i}`, path: null, title: `Title ${i}` }));
    let reads = 0;
    const counted = { executeRaw: async (sql: string, params?: unknown[]) => {
      const rows = await engine.executeRaw<Record<string, unknown>>(sql, params);
      return sql.includes('AS fm_id') ? rows : rows.map(row => new Proxy(row, { get: (target, key) => { reads++; return Reflect.get(target, key); } }));
    } } as Pick<BrainEngine, 'executeRaw'>;
    const renames = pages.map((page, i): Rename => [`${page.slug}.md`, `new/n${i}.md`, page.title]);
    expect(await kept(pages, renames, undefined, counted)).toHaveLength(count);
    expect(reads).toBeLessThan(count * 10);
  });
});
