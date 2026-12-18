/**
 * A wikilink into a DIR_PATTERN folder (`[[people/alice-example]]`) resolved on the database path at the root only, so a
 * vault synced under a folder (`vault/people/alice-example.md`, linked from `vault/notes/x.md`) got no edge from managed
 * sync, put_page or `extract --stale`. The file walker's resolveSlug tries the linking page's folder, then each ancestor,
 * then the root, and #6983 gave a `.md` link with a folder that walk on the database path; the wikilink now gets it too.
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

const home = mkdtempSync(join(tmpdir(), 'gbrain-dir-wikilink-walk-'));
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
  const fs = (await extractLinksFromFile(body, `${page}.md`, pages)).map(link => link.to_slug).sort();
  return { fs, db: [...new Set(candidates.map(c => c.targetSlug).filter(target => pages.has(target)))].sort() };
}

describe('a DIR_PATTERN wikilink on a page under a folder', () => {
  test('reaches the page under the linking page\'s folder or an ancestor, as the file walker does', async () => {
    const pages = await seed(['t1/vault/people/alice-example', 't1/vault/companies/acme-example', 't1/vault/meetings/kickoff',
      't1/vault/notes/x', 't1/vault/notes/sub/y']);
    expect({
      ancestor: await targets('t1/vault/notes/x', 'Met [[people/alice-example]] at [[companies/acme-example|Acme]].', pages),
      twoUp: await targets('t1/vault/notes/sub/y', 'See [[meetings/kickoff]].', pages),
    }).toEqual({
      ancestor: { fs: ['t1/vault/companies/acme-example', 't1/vault/people/alice-example'], db: ['t1/vault/companies/acme-example', 't1/vault/people/alice-example'] },
      twoUp: { fs: ['t1/vault/meetings/kickoff'], db: ['t1/vault/meetings/kickoff'] },
    });
  });

  test('a page nearer the linking page wins over the root page, and a root page still links from the root', async () => {
    const pages = await seed(['people/alice-example', 't2/people/alice-example', 't2/notes/x', 'notes/t2-root']);
    expect({
      nested: await targets('t2/notes/x', 'Met [[people/alice-example]].', pages),
      root: await targets('notes/t2-root', 'Met [[people/alice-example]].', pages),
    }).toEqual({
      nested: { fs: ['t2/people/alice-example'], db: ['t2/people/alice-example'] },
      root: { fs: ['people/alice-example'], db: ['people/alice-example'] },
    });
  });
});

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('a vault synced under a folder links its DIR_PATTERN wikilinks', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const id = `dw${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const root = join(home, id);
    for (const dir of ['vault/people', 'vault/companies', 'vault/notes']) mkdirSync(join(root, dir), { recursive: true });
    git(root, 'init', '-q');
    writeFileSync(join(root, 'vault/people/alice-example.md'), '---\ntitle: Alice Example\ntype: person\n---\nA person.\n');
    writeFileSync(join(root, 'vault/companies/acme-example.md'), '---\ntitle: Acme Example\ntype: company\n---\nA company.\n');
    writeFileSync(join(root, 'vault/notes/x.md'), '---\ntitle: X\n---\nMet [[people/alice-example]] of [[companies/acme-example]].\n');
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'init');
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
    await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1 });
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: id });
    const links = await engine.executeRaw<{ edge: string }>(
      `SELECT DISTINCT f.slug || ' -> ' || t.slug AS edge FROM links l
         JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.source_id = $1`, [id]);
    const wanted = await engine.executeRaw<{ target_ref: string }>('SELECT target_ref FROM wanted_links WHERE source_id = $1', [id]);
    expect({ links: links.map(r => r.edge).sort(), wanted: wanted.map(r => r.target_ref) }, kind).toEqual({
      links: ['vault/notes/x -> vault/companies/acme-example', 'vault/notes/x -> vault/people/alice-example'],
      wanted: [],
    });
  }
}), 180_000);
