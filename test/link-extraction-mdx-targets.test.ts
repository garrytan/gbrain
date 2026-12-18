/**
 * Sync imports `.mdx` files as pages (`notes/widget.mdx` is `notes/widget`), and a markdown link to one is written with
 * its extension (`[Widget](./widget.mdx)`, the form documentation sites use so links also work on the forge). The link
 * patterns took `.md` only: a same-directory link did not match at all, and a folder link kept `.mdx` in its slug, so no
 * edge was ever made to an `.mdx` page from a markdown link.
 *
 * Pure link parsing, then a classic sync with the database extractor; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractMarkdownLinks, resolveMarkdownLinkSlug } from '../src/core/link-extraction.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-mdx-links-'));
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

describe('markdown links to .mdx pages', () => {
  test('resolve to the page slug, as .md links do', () => {
    expect({
      sameDir: resolveMarkdownLinkSlug('notes/a', 'widget.mdx'),
      dotSlash: resolveMarkdownLinkSlug('notes/a', './widget.mdx'),
      parent: resolveMarkdownLinkSlug('notes/a', '../notes/widget.mdx'),
      folder: resolveMarkdownLinkSlug('notes/a', 'notes/widget.mdx'),
      anchor: resolveMarkdownLinkSlug('notes/a', 'widget.mdx#install'),
      md: resolveMarkdownLinkSlug('notes/a', 'plain.md'),
    }).toEqual({
      sameDir: 'notes/widget',
      dotSlash: 'notes/widget',
      parent: 'notes/widget',
      folder: 'notes/widget',
      anchor: 'notes/widget',
      md: 'notes/plain',
    });
    expect(extractMarkdownLinks('See [Widget](widget.mdx#install) and [Plain](plain.md).').map(l => l.relTarget))
      .toEqual(['widget.mdx', 'plain.md']);
  });

  test('a synced page links the .mdx page its markdown links name', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      const id = `ml${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const root = join(home, id);
      mkdirSync(join(root, 'notes'), { recursive: true });
      git(root, 'init', '-q');
      writeFileSync(join(root, 'notes/widget.mdx'), '---\ntitle: Widget\n---\nThe widget.\n');
      writeFileSync(join(root, 'notes/plain.md'), '---\ntitle: Plain\n---\nThe plain page.\n');
      writeFileSync(join(root, 'notes/guide.md'),
        '---\ntitle: Guide\n---\nInstall the [widget](./widget.mdx#install), then read [the plain page](plain.md).\n');
      writeFileSync(join(root, 'notes/index.md'), '---\ntitle: Index\n---\nStart with [Widget](notes/widget.mdx).\n');
      git(root, 'add', '-A');
      git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'init');
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
      await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1 });
      await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: id });
      const rows = await engine.executeRaw<{ edge: string }>(
        `SELECT DISTINCT f.slug || ' -> ' || t.slug AS edge FROM links l
           JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.source_id = $1`, [id]);
      expect(rows.map(r => r.edge).sort(), kind).toEqual([
        'notes/guide -> notes/plain',
        'notes/guide -> notes/widget',
        'notes/index -> notes/widget',
      ]);
    }
  }), 180_000);
});
