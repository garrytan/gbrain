/**
 * Sync and import take `.mdx` files as pages, but the walk the file-based extraction reads (`markdownWalk`, behind
 * `gbrain extract` with the default `--source fs` and the link hook of a classic sync of up to 100 changes) emitted
 * only `.md` files. An `.mdx` page got no links of its own from that path, and a link to it from a `.md` page was
 * dropped as pointing at no page: the database extraction (`extract links --source db`, `extract --stale`) created
 * the edge, and the next small sync that touched the linking page deleted it again. The walk now takes `.mdx` files,
 * as the sync filter does.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';
import { runExtract } from '../src/commands/extract.ts';

const SOURCE_ID = 'docs';
let engine: PGLiteEngine;
let repoPath: string;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' });
}

function write(path: string, text: string): void {
  mkdirSync(join(repoPath, path, '..'), { recursive: true });
  writeFileSync(join(repoPath, path), text);
}

const sync = () => performSync(engine, { repoPath, sourceId: SOURCE_ID, noPull: true, noEmbed: true });

async function edges(): Promise<string[]> {
  return (await engine.executeRaw<{ edge: string }>(
    `SELECT f.slug || ' -> ' || t.slug AS edge FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
      WHERE f.source_id = $1 ORDER BY 1`, [SOURCE_ID])).map(row => row.edge);
}

describe('file-based link extraction reads .mdx pages', () => {
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  }, 60_000);

  beforeEach(async () => {
    await resetPgliteState(engine);
    await runSources(engine, ['add', SOURCE_ID, '--no-federated']);
    repoPath = mkdtempSync(join(tmpdir(), 'gbrain-mdx-links-'));
    git('init', '-q');
    git('config', 'user.email', 'writer@example.invalid');
    git('config', 'user.name', 'Example Writer');
    write('docs/start.md', '# Start\n\nWhere to begin.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    await sync();
    write('docs/guide.mdx', '# Guide\n\nThe install guide. Back to [[docs/start]].\n');
    write('docs/faq.md', '# FAQ\n\nRead [[docs/guide]] first, then [[docs/start]].\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'guide and faq');
  }, 120_000);

  afterEach(() => {
    if (repoPath) rmSync(repoPath, { recursive: true, force: true });
  });

  test('a small classic sync links to and from an .mdx page', async () => {
    await sync();
    expect(await edges()).toEqual(['docs/faq -> docs/guide', 'docs/faq -> docs/start', 'docs/guide -> docs/start']);
  }, 120_000);

  test('a link to an .mdx page survives the next small sync of the linking page', async () => {
    await sync();
    await runExtract(engine, ['links', '--source', 'db']);
    write('docs/faq.md', '# FAQ\n\nRead [[docs/guide]] first, then [[docs/start]]. Then ask.\n');
    git('commit', '-q', '-am', 'edit faq');
    await sync();
    expect(await edges()).toContain('docs/faq -> docs/guide');
  }, 120_000);

  test('gbrain extract links reads .mdx files from the source', async () => {
    await sync();
    await engine.executeRaw('DELETE FROM links');
    await runExtract(engine, ['links']);
    expect(await edges()).toEqual(['docs/faq -> docs/guide', 'docs/faq -> docs/start', 'docs/guide -> docs/start']);
  }, 120_000);

  test('links between .md pages are unchanged', async () => {
    await sync();
    expect(await edges()).toContain('docs/faq -> docs/start');
  }, 120_000);
});
