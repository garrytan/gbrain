/**
 * #5966 keeps a page on a slug its file path does not derive (`notes/café` at `notes/café.md`, a legacy hyphen run)
 * through the `slug:` line in the file, and import honours that line. The file-walk extractors (sync's link and
 * timeline hooks, `gbrain extract links|timeline|all --source fs`, the cycle's incremental extract) must name such a
 * file by the same slug: a file named by its path-derived slug (`notes/cafe`) is a page that does not exist, so links
 * into the stamped page resolve to nothing and are deleted, its own links are never written, and its timeline is
 * dropped.
 *
 * Classic (unmanaged) brain, PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { extractStaleFromDB, runExtractCore } from '../src/commands/extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-stamped-extract-'));
const engines: Array<[string, BrainEngine]> = [];
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const lite = new PGLiteEngine();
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

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}
function commit(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message);
}

/**
 * A classic source whose two stamped pages (an accent, a legacy hyphen run) and one plain page link to each other.
 * `notes/café.md` and `notes/a--b.md` import as `notes/café` and `notes/a--b` through their `slug:` lines; their
 * paths alone derive `notes/cafe` and `notes/a-b`.
 */
async function fixture(engine: BrainEngine) {
  const id = `st${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const root = join(home, id);
  mkdirSync(join(root, 'notes'), { recursive: true });
  git(root, 'init', '-q');
  writeFileSync(join(root, 'notes/café.md'),
    '---\ntitle: Cafe\nslug: notes/café\n---\nThe cafe, next to [[notes/bar]].\n\n## Timeline\n\n- **2024-03-01** | Opened the cafe\n');
  writeFileSync(join(root, 'notes/a--b.md'),
    '---\ntitle: A and B\nslug: notes/a--b\n---\nA legacy page that links [[notes/bar]].\n\n## Timeline\n\n- **2024-03-03** | Wrote the legacy page\n');
  writeFileSync(join(root, 'notes/bar.md'),
    '---\ntitle: Bar\n---\nThe bar, next to [[notes/café]] and [[notes/a--b]].\n\n## Timeline\n\n- **2024-03-02** | Opened the bar\n');
  commit(root, 'init');
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
  return { id, root };
}

async function links(engine: BrainEngine, sourceId: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ edge: string }>(
    `SELECT DISTINCT f.slug || ' -> ' || t.slug AS edge FROM links l
       JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
      WHERE f.source_id = $1 ORDER BY 1`, [sourceId]);
  return rows.map(r => r.edge);
}

async function timeline(engine: BrainEngine, sourceId: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ row: string }>(
    `SELECT p.slug || ': ' || t.summary AS row FROM timeline_entries t JOIN pages p ON p.id = t.page_id
      WHERE p.source_id = $1 ORDER BY 1`, [sourceId]);
  return rows.map(r => r.row);
}

const ALL_LINKS = ['notes/a--b -> notes/bar', 'notes/bar -> notes/a--b', 'notes/bar -> notes/café', 'notes/café -> notes/bar'];
const ALL_TIMELINE = ['notes/a--b: Wrote the legacy page', 'notes/bar: Opened the bar', 'notes/café: Opened the cafe'];

describe('file-walk extraction names a stamped file by its stored slug', () => {
  test('an incremental sync keeps the links into and out of stamped pages', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      const { id, root } = await fixture(engine);
      const sync = () => performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1 });
      await sync();
      const slugs = (await engine.executeRaw<{ slug: string }>(
        'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [id])).map(r => r.slug);
      expect(slugs, kind).toEqual(['notes/a--b', 'notes/bar', 'notes/café']);
      // The database extractor links all four edges.
      await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: id });
      expect(await links(engine, id), kind).toEqual(ALL_LINKS);

      // An edit to the linking page re-extracts its links from its file.
      appendFileSync(join(root, 'notes/bar.md'), 'An edit.\n');
      commit(root, 'edit bar');
      await sync();
      expect(await links(engine, id), `${kind}: after an edit to notes/bar`).toEqual(ALL_LINKS);

      // An edit to a stamped page re-extracts its own links.
      appendFileSync(join(root, 'notes/café.md'), 'An edit.\n');
      appendFileSync(join(root, 'notes/a--b.md'), 'An edit.\n');
      commit(root, 'edit the stamped pages');
      await sync();
      expect(await links(engine, id), `${kind}: after an edit to the stamped pages`).toEqual(ALL_LINKS);
    }
  }), 180_000);

  test('a full file walk links stamped pages and extracts their timeline', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      const { id, root } = await fixture(engine);
      await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      expect(await links(engine, id), kind).toEqual([]);
      expect(await timeline(engine, id), kind).toEqual([]);

      // `gbrain extract links` and `gbrain extract timeline` (--source fs, the default).
      await runExtractCore(engine, { mode: 'links', dir: root, sourceId: id, quiet: true });
      expect(await links(engine, id), `${kind}: extract links`).toEqual(ALL_LINKS);
      await runExtractCore(engine, { mode: 'timeline', dir: root, sourceId: id, quiet: true });
      expect(await timeline(engine, id), `${kind}: extract timeline`).toEqual(ALL_TIMELINE);

      // A second walk, and the cycle's incremental extract of the linking page, keep every edge.
      await runExtractCore(engine, { mode: 'all', dir: root, sourceId: id, quiet: true });
      expect(await links(engine, id), `${kind}: extract all`).toEqual(ALL_LINKS);
      await runExtractCore(engine, { mode: 'all', dir: root, sourceId: id, quiet: true, slugs: ['notes/bar', 'notes/café'] });
      expect(await links(engine, id), `${kind}: incremental extract`).toEqual(ALL_LINKS);
    }
  }), 180_000);
});
