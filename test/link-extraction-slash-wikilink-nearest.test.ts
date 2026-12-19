/**
 * A wikilink with a folder outside DIR_PATTERN (`[[notes/meeting]]`) is matched on the database path by every page
 * whose slug ends with its path (#1964), next to the literal slug (#2576). The file walker's resolveSlug, which the
 * #1964 comment says this mirrors, links one page: the path under the linking page's folder, then under each ancestor,
 * then at the root. So `[[notes/meeting]]` on `projects/alpha/index` also linked `projects/beta/notes/meeting` and
 * `archive/2023/notes/meeting`, and `[[notes/café]]` also linked `notes/cafe`. When no page lies on that walk, the
 * suffix matches are kept as before.
 *
 * PGLite, then a classic sync with the database extractor on PGLite and Postgres (when DATABASE_URL is set).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractPageLinks, makeResolver } from '../src/core/link-extraction.ts';
import { extractLinksFromFile, extractStaleFromDB } from '../src/commands/extract.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-slash-wikilink-'));
const engines: Array<[string, BrainEngine]> = [];
let lite: PGLiteEngine;
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push(['pglite', lite]);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(['postgres', pg.engine]);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      await disposePersistenceConsumer(engine);
      if (kind === 'pglite') await engine.disconnect();
    }
  });
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

async function seed(folder: string, slugs: string[]): Promise<Set<string>> {
  for (const slug of slugs) await lite.putPage(`${folder}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x', frontmatter: {} });
  return new Set(slugs.map(slug => `${folder}/${slug}`));
}

/** The existing pages each extractor links `body` on `page` to. */
async function targets(page: string, body: string, pages: Set<string>): Promise<{ fs: string[]; db: string[] }> {
  const resolver = makeResolver(lite, { mode: 'batch', sourceId: 'default' });
  const { candidates } = await extractPageLinks(page, body, {}, 'note', resolver, { skipFrontmatter: true });
  const fs = (await extractLinksFromFile(body, `${page}.md`, pages)).map(link => link.to_slug);
  return { fs, db: [...new Set(candidates.map(c => c.targetSlug).filter(target => pages.has(target)))].sort() };
}

describe('a wikilink with a folder outside DIR_PATTERN', () => {
  test('links the page nearest the linking page, not every page whose slug ends with its path', async () => {
    const pages = await seed('t1', ['projects/alpha/index', 'projects/alpha/notes/meeting', 'projects/beta/notes/meeting',
      'archive/2023/notes/meeting', 'notes/meeting', 'journal/day']);
    expect({
      nested: await targets('t1/projects/alpha/index', 'Agreed in [[notes/meeting]].', pages),
      aliased: await targets('t1/projects/alpha/index', 'Agreed in [[notes/meeting|the meeting]].', pages),
      fromRoot: await targets('t1/journal/day', 'Agreed in [[t1/notes/meeting]].', pages),
      fromAncestor: await targets('t1/journal/day', 'Agreed in [[notes/meeting]].', pages),
    }).toEqual({
      nested: { fs: ['t1/projects/alpha/notes/meeting'], db: ['t1/projects/alpha/notes/meeting'] },
      aliased: { fs: ['t1/projects/alpha/notes/meeting'], db: ['t1/projects/alpha/notes/meeting'] },
      fromRoot: { fs: ['t1/notes/meeting'], db: ['t1/notes/meeting'] },
      fromAncestor: { fs: ['t1/notes/meeting'], db: ['t1/notes/meeting'] },
    });
  });

  test('a page stored under the link\'s own spelling is not joined by the page its slugified path names', async () => {
    const pages = await seed('t2', ['notes/café', 'notes/cafe', 'archive/notes/cafe', 'notes/menu']);
    expect({
      accented: await targets('t2/notes/menu', 'See [[notes/café]].', pages),
      plain: await targets('t2/notes/menu', 'See [[notes/cafe]].', pages),
    }).toEqual({
      accented: { fs: ['t2/notes/café'], db: ['t2/notes/café'] },
      plain: { fs: ['t2/notes/cafe'], db: ['t2/notes/cafe'] },
    });
  });

  test('with no page on the walk, the suffix match still rescues a wiki-root-relative path (#1964)', async () => {
    const pages = await seed('t3', ['vault/llm-wiki/entities/ai-3.0', 'journal/day']);
    expect((await targets('t3/journal/day', 'See [[llm-wiki/entities/AI 3.0]].', pages)).db).toEqual(['t3/vault/llm-wiki/entities/ai-3.0']);
  });
});

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('a synced vault links a wikilink to the note in its own project only', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const id = `sw${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const root = join(home, id);
    for (const dir of ['projects/alpha/notes', 'projects/beta/notes']) mkdirSync(join(root, dir), { recursive: true });
    git(root, 'init', '-q');
    writeFileSync(join(root, 'projects/alpha/notes/meeting.md'), '---\ntitle: Alpha meeting\n---\nAlpha notes.\n');
    writeFileSync(join(root, 'projects/beta/notes/meeting.md'), '---\ntitle: Beta meeting\n---\nBeta notes.\n');
    writeFileSync(join(root, 'projects/alpha/plan.md'), '---\ntitle: Alpha plan\n---\nAgreed in [[notes/meeting]].\n');
    writeFileSync(join(root, 'projects/beta/plan.md'), '---\ntitle: Beta plan\n---\nAgreed in [[notes/meeting]].\n');
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'init');
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
    await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1 });
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: id });
    const links = await engine.executeRaw<{ edge: string }>(
      `SELECT DISTINCT f.slug || ' -> ' || t.slug AS edge FROM links l
         JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.source_id = $1`, [id]);
    expect(links.map(r => r.edge).sort(), kind).toEqual([
      'projects/alpha/plan -> projects/alpha/notes/meeting',
      'projects/beta/plan -> projects/beta/notes/meeting',
    ]);
  }
}), 180_000);
