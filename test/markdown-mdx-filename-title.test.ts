/**
 * A page with no frontmatter `title:` and no H1 takes its title from its file name. Sync imports `.mdx` files and
 * slugifyPath strips `.md` and `.mdx`, but the title rule stripped `.md` only, so `notes/widget.mdx` was stored as the page
 * `notes/widget` titled "Widget.Mdx".
 *
 * Pure parsing, then a classic sync on PGLite and Postgres (when DATABASE_URL is set).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-mdx-title-'));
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

const titleOf = (path: string, content = 'A body with no heading.\n') => parseMarkdown(content, path).title;

describe('a title taken from an .mdx file name', () => {
  test('leaves the extension out, as for .md', () => {
    expect({
      mdx: titleOf('notes/widget.mdx'),
      upper: titleOf('docs/getting-started.MDX'),
      md: titleOf('notes/widget.md'),
      dotted: titleOf('notes/v1.2 release.mdx'),
      frontmatter: titleOf('notes/widget.mdx', '---\ntitle: The widget\n---\nBody.\n'),
      heading: titleOf('notes/widget.mdx', '# Widget guide\n\nBody.\n'),
    }).toEqual({
      mdx: 'Widget',
      upper: 'Getting Started',
      md: 'Widget',
      dotted: 'V1.2 Release',
      frontmatter: 'The widget',
      heading: 'Widget guide',
    });
  });
});

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('a synced .mdx page with no title is titled after its file name', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const id = `mt${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const root = join(home, id);
    mkdirSync(join(root, 'docs'), { recursive: true });
    git(root, 'init', '-q');
    writeFileSync(join(root, 'docs/getting-started.mdx'), 'Install the widget, then run it.\n');
    writeFileSync(join(root, 'docs/widget-api.md'), 'The widget API.\n');
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'init');
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
    await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1 });
    const rows = await engine.executeRaw<{ row: string }>(
      `SELECT slug || ': ' || title AS row FROM pages WHERE source_id = $1 AND deleted_at IS NULL`, [id]);
    expect(rows.map(r => r.row).sort(), kind).toEqual(['docs/getting-started: Getting Started', 'docs/widget-api: Widget Api']);
  }
}), 180_000);
