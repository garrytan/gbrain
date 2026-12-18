/**
 * A wikilink can be written relative to the linking file: `[[../my-note]]`, `[[../../people/alice-example|Alice]]`,
 * `[[./other]]`. The file walker resolves it like a relative markdown link (join with the page's folder), but the
 * database extractor (managed sync, put_page auto-link, `extract --stale`) kept the text as a literal slug
 * (`../my-note`), which no page has: no edge. A relative wikilink now takes the same-folder resolution a relative
 * markdown link takes (pass 1b, #4873).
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

const home = mkdtempSync(join(tmpdir(), 'gbrain-relative-wikilinks-'));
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

async function seed(slugs: string[]): Promise<Set<string>> {
  for (const slug of slugs) await lite.putPage(slug, { type: 'note', title: slug, compiled_truth: 'x', frontmatter: {} });
  return new Set(slugs);
}

/** The existing pages each extractor links `body` on `page` to. */
async function targets(page: string, body: string, pages: Set<string>): Promise<{ fs: string[]; db: string[] }> {
  const resolver = makeResolver(lite, { mode: 'batch', sourceId: 'default' });
  const { candidates } = await extractPageLinks(page, body, {}, 'note', resolver, { skipFrontmatter: true });
  const fs = [...new Set((await extractLinksFromFile(body, `${page}.md`, pages)).map(link => link.to_slug))].sort();
  return { fs, db: [...new Set(candidates.map(c => c.targetSlug).filter(target => pages.has(target)))].sort() };
}

describe('a relative wikilink', () => {
  test('reaches the page the file walker reaches from the linking page\'s folder', async () => {
    const pages = await seed(['t1/notes/my-note', 't1/notes/sub/leaf', 't1/notes/sub/other', 't1/people/alice-example', 't1/projects/plan']);
    expect({
      up: await targets('t1/notes/sub/leaf', 'See [[../my-note]].', pages),
      twoUp: await targets('t1/notes/sub/leaf', 'Met [[../../people/alice-example|Alice]].', pages),
      same: await targets('t1/notes/sub/leaf', 'Next to [[./other]].', pages),
      fileName: await targets('t1/notes/sub/leaf', 'See [[../My Note]].', pages),
      anchored: await targets('t1/notes/sub/leaf', 'See [[../my-note#Goals|the goals]].', pages),
    }).toEqual({
      up: { fs: ['t1/notes/my-note'], db: ['t1/notes/my-note'] },
      twoUp: { fs: ['t1/people/alice-example'], db: ['t1/people/alice-example'] },
      same: { fs: ['t1/notes/sub/other'], db: ['t1/notes/sub/other'] },
      fileName: { fs: ['t1/notes/my-note'], db: ['t1/notes/my-note'] },
      anchored: { fs: ['t1/notes/my-note'], db: ['t1/notes/my-note'] },
    });
  });

  test('that climbs above the root links nothing, and a plain wikilink is unchanged', async () => {
    const pages = await seed(['t2/notes/x', 'people/t2-person', 't2/notes/y']);
    expect({
      above: await targets('t2/notes/x', 'See [[../../../people/t2-person]].', pages),
      plain: await targets('t2/notes/x', 'See [[t2/notes/y]].', pages),
    }).toEqual({
      above: { fs: [], db: [] },
      plain: { fs: ['t2/notes/y'], db: ['t2/notes/y'] },
    });
  });
});

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('a vault written with relative wikilinks links them after sync and extract --stale', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const id = `rw${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const root = join(home, id);
    for (const dir of ['notes/sub', 'people']) mkdirSync(join(root, dir), { recursive: true });
    git(root, 'init', '-q');
    writeFileSync(join(root, 'people/alice-example.md'), '---\ntitle: Alice Example\ntype: person\n---\nA person.\n');
    writeFileSync(join(root, 'notes/My Note.md'), '---\ntitle: My Note\n---\nThe note.\n');
    writeFileSync(join(root, 'notes/sub/other.md'), '---\ntitle: Other\n---\nAnother note.\n');
    writeFileSync(join(root, 'notes/sub/leaf.md'),
      '---\ntitle: Leaf\n---\nMet [[../../people/alice-example|Alice]], read [[../My Note]] and [[./other]].\n');
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'init');
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
    await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1 });
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: id });
    const links = await engine.executeRaw<{ edge: string }>(
      `SELECT DISTINCT f.slug || ' -> ' || t.slug AS edge FROM links l
         JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.source_id = $1`, [id]);
    expect(links.map(r => r.edge).sort(), kind).toEqual([
      'notes/sub/leaf -> notes/my-note', 'notes/sub/leaf -> notes/sub/other', 'notes/sub/leaf -> people/alice-example',
    ]);
  }
}), 180_000);
