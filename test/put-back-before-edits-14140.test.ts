/**
 * #14140: an update of a brain folder that was killed leaves notes cut short. A command that changes notes, reads them
 * in as they are on disk or saves them in a backup puts them back first, so cut-off text never becomes the person's own edit.
 * Seams: none; real Git folders, the real CLI, and gbrain's own note of the killed update.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractFromBackup } from '../src/core/backup/archive.ts';
import { createPgliteBackup } from '../src/core/backup/snapshot.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { refreshWorktree } from '../src/core/persistence/worktree-refresh.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { commitFile, git, page, withRefreshFixture } from './helpers/worktree-refresh-fixture.ts';

let base: string;
beforeAll(() => { base = mkdtempSync(join(tmpdir(), 'gbrain-put-back-')); });
afterAll(() => rmSync(base, { recursive: true, force: true }));

const noteOfKilled = (root: string, to: string) => writeFileSync(join(root, '.git', 'gbrain-unfinished-move.json'), JSON.stringify({ from: git(root, 'rev-parse', 'HEAD'), to, own: [] }));
const LAST = 'The last line of the whole note.';

/** A folder at its old commit in which a killed update to the next one left `path` with the first half of its new text. */
function killedUpdate(path: string, was: string, others: Record<string, string> = {}): { home: string; root: string; file: string } {
  const home = mkdtempSync(join(base, 'case-')), root = join(home, 'brain');
  mkdirSync(root); git(root, 'init', '-q', '-b', 'main');
  for (const [other, text] of Object.entries(others)) commitFile(root, other, text);
  const from = commitFile(root, path, `${was}\n${LAST}\n`);
  const coming = `${was}\nA new line from the other computer.\n${LAST}\n`;
  const to = commitFile(root, path, coming);
  git(root, 'reset', '-q', '--hard', from);
  noteOfKilled(root, to);
  writeFileSync(join(root, path), coming.slice(0, coming.indexOf('other computer')));
  return { home, root, file: join(root, path) };
}

describe('a command that changes notes, after an update that was killed', () => {
  const CASES: Record<string, { args: string[]; was: string; others?: Record<string, string> }> = {
    'lint --fix': { args: ['lint', 'people', '--fix'], was: '---\ntitle: Ann\ntype: note\n---\n\nOf course! Here is the page.\n\nAnn likes tea.' },
    'check-backlinks fix': { args: ['check-backlinks', 'fix', '--dir', '.'], was: '---\ntitle: Ann\ntype: person\n---\n\n# Ann\n\nAnn likes tea.',
      others: { 'meetings/2026-12-01-tea.md': '---\ntitle: Tea\ntype: meeting\n---\n\n# Tea\n\nWith [Ann](../people/ann.md).\n' } },
    'frontmatter validate --fix': { args: ['frontmatter', 'validate', 'people', '--fix', '--yes'], was: '---\ntitle: "Ann "the gardener" Example"\ntype: note\n---\n\nAnn likes tea.' },
    'frontmatter generate --fix': { args: ['frontmatter', 'generate', 'people', '--fix', '--include-catch-all'], was: '# Ann\n\nAnn likes tea.' },
  };
  for (const [name, { args, was, others }] of Object.entries(CASES)) test(`${name} works on the whole note`, async () => {
    const { home, root, file } = killedUpdate('people/ann.md', was, others);
    const ran = await runCli(args, { home, cwd: root, timeoutMs: 120_000 });
    const text = readFileSync(file, 'utf8');
    expect(text, `${ran.stdout}\n${ran.stderr}`).toContain(LAST);
    expect(text).not.toContain('from the');
    expect(text, `${ran.stdout}\n${ran.stderr}`).not.toBe(`${was}\n${LAST}\n`);
  }, 180_000);
});

describe('a note that only the killed update brought', () => {
  const BROKEN = '---\ntitle: "Ann "the gardener" Example"\ntype: note\n---\n\nAnn likes tea.\n';
  function killedWithNew() {
    const home = mkdtempSync(join(base, 'case-')), root = join(home, 'brain');
    mkdirSync(root); git(root, 'init', '-q', '-b', 'main');
    const from = commitFile(root, 'people/ann.md', BROKEN), to = commitFile(root, 'people/new.md', BROKEN);
    git(root, 'reset', '-q', '--hard', from);
    noteOfKilled(root, to);
    writeFileSync(join(root, 'people/new.md'), BROKEN);
    return { home, root };
  }
  test('frontmatter validate --fix repairs the other notes', async () => {
    const { home, root } = killedWithNew(), ran = await runCli(['frontmatter', 'validate', 'people', '--fix', '--yes'], { home, cwd: root, timeoutMs: 120_000 });
    expect(ran.exitCode, ran.stderr).toBe(0);
    expect([existsSync(join(root, 'people/new.md')), readFileSync(join(root, 'people/ann.md'), 'utf8') === BROKEN]).toEqual([false, false]);
  }, 180_000);
  for (const args of [['frontmatter', 'validate', 'people/new.md', '--fix', '--yes'], ['frontmatter', 'generate', 'people/new.md', '--fix'], ['lint', 'people/new.md', '--fix']]) test(`${args[0]} ${args[1]} says that the named note is gone`, async () => {
    const { home, root } = killedWithNew(), ran = await runCli(args, { home, cwd: root, timeoutMs: 120_000 });
    expect(ran.exitCode).not.toBe(0);
    expect(`${ran.stdout}${ran.stderr}`).toMatch(/not found/i);
    expect(`${ran.stdout}${ran.stderr}`).not.toContain('ENOENT');
  }, 180_000);
});

const postgres = process.env.DATABASE_URL;
if (postgres) assertSafeE2eDatabaseUrl(postgres);
for (const kind of ['pglite', ...(postgres ? ['postgres'] : [])]) describe(`a managed folder, ${kind}`, () => {
  let engine: BrainEngine;
  beforeAll(async () => {
    engine = kind === 'pglite' ? new PGLiteEngine() : new PostgresEngine();
    await engine.connect(kind === 'pglite' ? {} : { database_url: postgres! });
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('sync --working-tree reads the whole note, and a note the person changed as it is', () => withRefreshFixture(engine, async f => {
    const was = readFileSync(join(f.root, 'alpha/one.md'), 'utf8'), coming = page('Alpha one', 'The upstream side, which is a longer text.');
    const to = f.push('alpha/one.md', coming);
    git(f.root, 'fetch', '-q'); noteOfKilled(f.root, to);
    writeFileSync(join(f.root, 'alpha/one.md'), coming.slice(0, -20));
    writeFileSync(join(f.root, 'alpha/mine.md'), page('Mine', 'My own note.'));
    await performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true, workingTree: true });
    expect(readFileSync(join(f.root, 'alpha/one.md'), 'utf8')).toBe(was);
    expect((await f.engine.getPage('alpha/one', { sourceId: f.alpha }) ?? await f.engine.getPage('one', { sourceId: f.alpha }))?.compiled_truth).toContain('first alpha observation');
    expect((await f.engine.getPage('alpha/mine', { sourceId: f.alpha }) ?? await f.engine.getPage('mine', { sourceId: f.alpha }))?.compiled_truth).toContain('My own note.');
  }), 120_000);

  test('sources refresh of a folder with an unpushed commit says that, not that its notes were edited', () => withRefreshFixture(engine, async f => {
    const was = readFileSync(join(f.root, 'alpha/one.md'), 'utf8'), coming = page('Alpha one', 'The upstream side, which is a longer text.');
    const to = f.push('alpha/one.md', coming);
    commitFile(f.root, 'alpha/mine.md', page('Mine', 'My own note.'));
    git(f.root, 'fetch', '-q'); noteOfKilled(f.root, to);
    writeFileSync(join(f.root, 'alpha/one.md'), coming.slice(0, -20));
    const refused = await refreshWorktree(f.engine, f.alpha).catch(error => error);
    expect(refused.code).toBe('refresh_diverged');
    expect(readFileSync(join(f.root, 'alpha/one.md'), 'utf8')).toBe(was);
  }), 120_000);
});

test('backup create saves the whole note and leaves the person\'s own change as it is', async () => {
  const { home, root } = killedUpdate('people/ann.md', '# Ann\n\nAnn likes tea.', { 'people/bea.md': '# Bea\n' });
  writeFileSync(join(root, 'people/bea.md'), '# Bea\n\nMy own words.\n');
  const keyless = { home, timeoutMs: 120_000 };
  expect((await runCli(['init', '--pglite', '--no-embedding'], keyless)).exitCode).toBe(0);
  expect((await runCli(['sources', 'add', 'notes', '--path', root], keyless)).exitCode).toBe(0);
  const archive = join(home, 'brain.gbrain-backup');
  await createPgliteBackup({ output: archive, root: home });
  for (const [note, text] of [['ann', `# Ann\n\nAnn likes tea.\n${LAST}\n`], ['bea', '# Bea\n\nMy own words.\n']]) {
    extractFromBackup(archive, `restored-sources/notes/people/${note}.md`, join(home, `${note}.md`));
    expect(readFileSync(join(home, `${note}.md`), 'utf8')).toBe(text!);
  }
  expect(readFileSync(join(root, 'people/bea.md'), 'utf8')).toContain('My own words.');
}, 180_000);
