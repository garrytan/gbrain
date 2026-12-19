/**
 * A Markdown file with frontmatter but no `type:` gets the type its folder implies (`people/` is `person`). Moved to
 * another folder, it is renamed by classic sync, and #1035 keeps a stored type over a file that names none. That stored
 * type was only what the old folder implied, so the page now takes the type of its new folder, as a fresh import of the
 * same tree and a managed sync give it. Before, a note filed from `inbox/` into `people/` stayed `concept` for good: a
 * later `sync --full` reads the file as unchanged. A type the old folder did not imply (set in the database) is kept.
 */

import { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';

const SOURCE_ID = 'rename-type';
let engine: PGLiteEngine;
/** A second brain that imports the same tree with one full sync (reset before each use). */
let fresh: PGLiteEngine;
let repoPath: string;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' });
}

function write(path: string, text: string): void {
  mkdirSync(join(repoPath, path, '..'), { recursive: true });
  writeFileSync(join(repoPath, path), text);
}

const note = (title: string) => `---\ntitle: ${title}\ntags: [contact]\n---\n\nNotes about ${title}.\n`;
const syncInto = (target: PGLiteEngine, extra: Record<string, unknown> = {}) =>
  performSync(target, { repoPath, sourceId: SOURCE_ID, noPull: true, noEmbed: true, noExtract: true, ...extra });

async function types(target: PGLiteEngine): Promise<Record<string, string>> {
  const rows = await target.executeRaw<{ slug: string; type: string }>(
    'SELECT slug, type FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [SOURCE_ID]);
  return Object.fromEntries(rows.map(row => [row.slug, row.type]));
}

async function idOf(slug: string): Promise<number | undefined> {
  const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [SOURCE_ID, slug]);
  return row?.id;
}

async function freshTypes(): Promise<Record<string, string>> {
  await resetPgliteState(fresh);
  await runSources(fresh, ['add', SOURCE_ID, '--no-federated']);
  await syncInto(fresh);
  return await types(fresh);
}

describe('classic sync: a renamed file without its own type takes the type of its new folder', () => {
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    fresh = new PGLiteEngine();
    await fresh.connect({});
    await fresh.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
    await fresh.disconnect();
  }, 60_000);

  beforeEach(async () => {
    await resetPgliteState(engine);
    await runSources(engine, ['add', SOURCE_ID, '--no-federated']);
    repoPath = mkdtempSync(join(tmpdir(), 'gbrain-rename-type-'));
    git('init', '-q');
    git('config', 'user.email', 'writer@example.invalid');
    git('config', 'user.name', 'Example Writer');
    write('inbox/jane-example.md', note('Jane Example'));
    write('people/old-contact.md', note('Old Contact'));
    write('inbox/plain.md', '# Plain\n\nNo frontmatter at all.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'notes');
    expect((await syncInto(engine)).status).toBe('first_sync');
  }, 120_000);

  afterEach(async () => {
    if (repoPath) rmSync(repoPath, { recursive: true, force: true });
  }, 60_000);

  test('moved into and out of people/, each page has the type a fresh import gives it, and keeps its id', async () => {
    const before = await types(engine);
    expect(before['inbox/jane-example']).not.toBe('person');
    expect(before['people/old-contact']).toBe('person');
    const ids = { jane: await idOf('inbox/jane-example'), old: await idOf('people/old-contact'), plain: await idOf('inbox/plain') };

    git('mv', 'inbox/jane-example.md', 'people/jane-example.md');
    mkdirSync(join(repoPath, 'archive'), { recursive: true });
    git('mv', 'people/old-contact.md', 'archive/old-contact.md');
    git('mv', 'inbox/plain.md', 'people/plain.md');
    git('commit', '-q', '-m', 'file the notes');
    const result = await syncInto(engine);

    expect(result.renamed).toBe(3);
    const after = await types(engine);
    expect(after['people/jane-example']).toBe('person');
    expect(after).toEqual(await freshTypes());
    expect(await idOf('people/jane-example')).toBe(ids.jane);
    expect(await idOf('archive/old-contact')).toBe(ids.old);
    expect(await idOf('people/plain')).toBe(ids.plain);

    await syncInto(engine, { full: true });
    expect(await types(engine)).toEqual(after);
  }, 120_000);

  test('a stored type the old folder did not imply stays (#1035)', async () => {
    // A type the database holds and the file does not name, as a put_page with an explicit type leaves on a classic source.
    await engine.executeRaw("UPDATE pages SET type = 'company' WHERE source_id = $1 AND slug = 'inbox/jane-example'", [SOURCE_ID]);

    git('mv', 'inbox/jane-example.md', 'people/jane-example.md');
    git('commit', '-q', '-m', 'file jane');
    await syncInto(engine);

    expect((await types(engine))['people/jane-example']).toBe('company');
  }, 120_000);
});
