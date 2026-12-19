/**
 * `gbrain export --restore-only` repopulates the db_only files a repository lost (docs/storage-tiering.md), and
 * `gbrain storage status` prints it as the fix for the files it lists as missing:
 * `gbrain export --restore-only --source <id> --repo <repo>`.
 *
 * 1. Protects: without --dir the missing files go back into the repository and nothing is written to the working
 *    directory, each at the path its page records (also when that is not its slug's), so `storage status` lists no
 *    missing file afterwards; the repository keeps no `.gbrain-export-status`,
 *    and a later restore of another lost file runs, also over a completed status file an earlier restore left. An
 *    incomplete status file still refuses, and --dir still writes to the directory it names.
 * 2. Fails when: the files go to ./export of the working directory and the repository stays without them, or the first
 *    restore into the repository leaves its status file (or a file at its slug path the next check does not read)
 *    and every later one refuses its occupied path.
 * 3. PGLite, in process; synthetic repository and pages; each test runs in a scratch working directory.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExport } from '../src/commands/export.ts';
import { runStorage, __resetPGLiteWarn } from '../src/commands/storage.ts';
import { __resetMissingStorageWarning } from '../src/core/storage-config.ts';

const MARKER = '.gbrain-export-status';
const PAGES = ['media/x/launch-post', 'media/x/recap-post'];
/** A page whose recorded file name is not its slug's. */
const RECORDED = { slug: 'media/x/team-photo', path: 'media/x/Team Photo.md' };

let engine: PGLiteEngine;
let dir: string;
let repo: string;
let cwd: string;
let logged: string[];
const original = { log: console.log, error: console.error, warn: console.warn, exit: process.exit, cwd: process.cwd() };

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => { await engine.disconnect(); });

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'export-restore-only-')));
  repo = join(dir, 'repo');
  cwd = join(dir, 'cwd');
  mkdirSync(repo);
  mkdirSync(cwd);
  writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked: []\n  db_only:\n    - media/x/\n');
  __resetMissingStorageWarning();
  __resetPGLiteWarn();
  await engine.executeRaw('DELETE FROM pages');
  await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [repo]);
  for (const slug of [...PAGES, RECORDED.slug]) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Body of ${slug}.`, timeline: '' }, { sourceId: 'default' });
  await engine.executeRaw("UPDATE pages SET source_path = $1 WHERE source_id = 'default' AND slug = $2", [RECORDED.path, RECORDED.slug]);
  logged = [];
  console.log = console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  console.warn = () => {};
  process.exit = ((code: number) => { throw new Error(`EXIT:${code}`); }) as never;
  process.chdir(cwd);
});

afterEach(() => {
  process.chdir(original.cwd);
  console.log = original.log;
  console.error = original.error;
  console.warn = original.warn;
  process.exit = original.exit;
  rmSync(dir, { recursive: true, force: true });
});

const repoFile = (slug: string) => join(repo, `${slug}.md`);

async function missing(): Promise<string[]> {
  logged = [];
  await runStorage(engine, ['status', '--repo', repo, '--json']);
  return (JSON.parse(logged.join('\n')) as { missingFiles: Array<{ slug: string }> }).missingFiles.map(m => m.slug).sort();
}

test('restore-only without --dir puts the missing files back into the repository', async () => {
  expect(await missing()).toEqual([...PAGES, RECORDED.slug].sort());
  await runExport(engine, ['--restore-only', '--source', 'default', '--repo', repo]);
  for (const slug of PAGES) expect(existsSync(repoFile(slug))).toBe(true);
  expect(existsSync(join(repo, RECORDED.path))).toBe(true);
  expect(existsSync(repoFile(RECORDED.slug))).toBe(false);
  expect(readdirSync(cwd)).toEqual([]);
  expect(existsSync(join(repo, MARKER))).toBe(false);
  expect(await missing()).toEqual([]);
}, 60_000);

test('a later restore puts back another lost file, also over a completed status file an earlier restore left', async () => {
  await runExport(engine, ['--restore-only', '--repo', repo]);
  unlinkSync(repoFile(PAGES[1]!));
  writeFileSync(join(repo, MARKER), 'GBRAIN EXPORT INCOMPLETE\nCOMPLETE\n');
  await runExport(engine, ['--restore-only', '--repo', repo]);
  expect(existsSync(repoFile(PAGES[1]!))).toBe(true);
  expect(existsSync(join(repo, MARKER))).toBe(false);
  unlinkSync(repoFile(PAGES[0]!));
  await runExport(engine, ['--restore-only', '--repo', repo]);
  expect(existsSync(repoFile(PAGES[0]!))).toBe(true);
  expect(existsSync(join(repo, RECORDED.path))).toBe(true);
}, 60_000);

test('an incomplete status file in the repository still refuses', async () => {
  writeFileSync(join(repo, MARKER), 'GBRAIN EXPORT INCOMPLETE\n');
  await expect(runExport(engine, ['--restore-only', '--repo', repo])).rejects.toThrow('EXIT:1');
  for (const slug of PAGES) expect(existsSync(repoFile(slug))).toBe(false);
  expect(existsSync(join(repo, MARKER))).toBe(true);
}, 60_000);

test('--dir still writes the restore to the directory it names', async () => {
  const out = join(dir, 'out');
  await runExport(engine, ['--restore-only', '--repo', repo, '--dir', out]);
  for (const slug of PAGES) {
    expect(existsSync(join(out, `${slug}.md`))).toBe(true);
    expect(existsSync(repoFile(slug))).toBe(false);
  }
  expect(existsSync(join(out, MARKER))).toBe(true);
}, 60_000);
