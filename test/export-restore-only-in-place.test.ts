/**
 * `gbrain export --restore-only` puts a repository's lost db_only files back into the repository, at the path each
 * page records, and can be run again and again; `gbrain storage status` prints it as the fix for the files it misses.
 * A page gbrain keeps in the database without a file is never written there.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExport } from '../src/commands/export.ts';
import { getStorageStatus } from '../src/commands/storage.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { __resetMissingStorageWarning } from '../src/core/storage-config.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

const MARKER = '.gbrain-export-status';
const PAGES = ['media/x/launch-post', 'media/x/recap-post'];
/** A page whose recorded file name is not its slug's. */
const RECORDED = { slug: 'media/x/team-photo', path: 'media/x/Team Photo.md' };
const CONFIG = 'storage:\n  db_tracked: []\n  db_only:\n    - media/x/\n';

let cwd: string;
let logged: string[];
const original = { log: console.log, error: console.error, warn: console.warn, exit: process.exit, cwd: process.cwd() };

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'export-in-place-cwd-')));
  logged = [];
  __resetMissingStorageWarning();
  console.log = console.error = console.warn = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  process.exit = ((code: number) => { throw new Error(`EXIT:${code}`); }) as never;
  process.chdir(cwd);
});

afterEach(() => {
  process.chdir(original.cwd);
  Object.assign(console, { log: original.log, error: original.error, warn: original.warn });
  process.exit = original.exit;
  rmSync(cwd, { recursive: true, force: true });
});

const lost = async (engine: BrainEngine, repo: string) => (await getStorageStatus(engine, repo)).missingFiles.map(page => page.slug).sort();

const plainBrain = (databaseUrl?: string) => async (run: (b: { engine: BrainEngine; repo: string }) => Promise<void>) => {
  const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
  const repo = join(cwd, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'gbrain.yml'), CONFIG);
  try {
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [repo]);
    for (const slug of [...PAGES, RECORDED.slug]) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Body of ${slug}.`, timeline: '' }, { sourceId: 'default' });
    await engine.executeRaw("UPDATE pages SET source_path=$1 WHERE source_id='default' AND slug=$2", [RECORDED.path, RECORDED.slug]);
    await run({ engine, repo });
  } finally { await close(); }
};

for (const kind of testBackends()) {
  const databaseUrl = kind === 'postgres' ? process.env.DATABASE_URL : undefined;
  const brain = plainBrain(databaseUrl);
  const restore = (engine: BrainEngine, repo: string, ...more: string[]) => runExport(engine, ['--restore-only', '--repo', repo, ...more]);

  test(`${kind}: the lost files go back into the repository, at the path each page records, as often as needed`, () => brain(async ({ engine, repo }) => {
    expect(await lost(engine, repo)).toEqual([...PAGES, RECORDED.slug].sort());
    await restore(engine, repo);
    for (const slug of PAGES) expect(readFileSync(join(repo, `${slug}.md`), 'utf8')).toContain(`Body of ${slug}.`);
    expect(existsSync(join(repo, RECORDED.path))).toBe(true);
    expect(existsSync(join(repo, `${RECORDED.slug}.md`))).toBe(false);
    expect(readdirSync(cwd)).toEqual(['repo']);
    expect(existsSync(join(repo, MARKER))).toBe(false);
    expect(await lost(engine, repo)).toEqual([]);

    unlinkSync(join(repo, `${PAGES[0]}.md`));
    writeFileSync(join(repo, `${PAGES[1]}.md`), 'edited by hand\n');
    await restore(engine, repo);
    expect(existsSync(join(repo, `${PAGES[0]}.md`))).toBe(true);
    expect(readFileSync(join(repo, `${PAGES[1]}.md`), 'utf8')).toBe('edited by hand\n');

    // An earlier restore with --dir <repo> left its finished status file, which refused every later one.
    unlinkSync(join(repo, `${PAGES[0]}.md`));
    writeFileSync(join(repo, MARKER), 'GBRAIN EXPORT INCOMPLETE\nCOMPLETE\n');
    await restore(engine, repo);
    expect(await lost(engine, repo)).toEqual([]);
  }), 120_000);

  test(`${kind}: a page gbrain keeps in the database without a file is not written into the repository`, () => brain(async ({ engine, repo }) => {
    await engine.executeRaw("UPDATE pages SET database_only_reason='private_page' WHERE source_id='default' AND slug=$1", [PAGES[0]]);
    await engine.executeRaw("UPDATE pages SET source_path=NULL, withheld_source_path=$1 WHERE source_id='default' AND slug=$2", [RECORDED.path, RECORDED.slug]);
    await restore(engine, repo);
    expect(existsSync(join(repo, `${PAGES[1]}.md`))).toBe(true);
    for (const path of [`${PAGES[0]}.md`, RECORDED.path, `${RECORDED.slug}.md`]) expect(existsSync(join(repo, path))).toBe(false);
    expect(logged.join('\n')).toContain('2 page(s) were left out');
  }), 120_000);

  test(`${kind}: a private page goes back into a Git repository only where Git ignores its file`, () => brain(async ({ engine, repo }) => {
    execFileSync('git', ['init', '-q', repo]);
    for (const slug of [PAGES[0]!, RECORDED.slug]) await engine.executeRaw(`UPDATE pages SET frontmatter='{"visibility":"private"}'::jsonb WHERE source_id='default' AND slug=$1`, [slug]);
    await engine.executeRaw("UPDATE pages SET source_path='notes/team-photo.md' WHERE source_id='default' AND slug=$1", [RECORDED.slug]);
    await restore(engine, repo);
    expect(existsSync(join(repo, `${PAGES[1]}.md`))).toBe(true);
    for (const path of [`${PAGES[0]}.md`, 'notes/team-photo.md']) expect(existsSync(join(repo, path))).toBe(false);
    expect(logged.join('\n')).toContain('2 private page(s) were left out');

    writeFileSync(join(repo, '.gitignore'), 'media/x/\n');
    await restore(engine, repo);
    expect(existsSync(join(repo, `${PAGES[0]}.md`))).toBe(true);
    expect(existsSync(join(repo, 'notes/team-photo.md'))).toBe(false);
    expect(logged.at(-1)).toContain(`default:${RECORDED.slug} -> notes/team-photo.md`);
  }), 120_000);

  test(`${kind}: a page saved through gbrain can be saved again after its lost file was restored`, () => managedBrain(async ({ engine, ctx, root }) => {
    const put = async (body: string, revision?: string) => await operationsByName.put_page.handler(ctx, { slug: PAGES[0], ...(revision ? { expected_revision: revision } : {}), content: `---\ntype: note\ntitle: Launch post\n---\n\n${body}\n` });
    const file = join(root, `${PAGES[0]}.md`);
    await put('First words.');
    // The frontmatter keys come back in the database's order.
    const lines = () => readFileSync(file, 'utf8').split('\n').sort();
    const saved = lines();
    unlinkSync(file);
    await restore(engine, root);
    expect(lines()).toEqual(saved);
    const [{ revision }] = await engine.executeRaw<{ revision: string }>("SELECT knowledge_revision::text AS revision FROM pages WHERE slug=$1", [PAGES[0]]);
    await put('Second words.', revision);
    expect(readFileSync(file, 'utf8')).toContain('Second words.');
    expect((await engine.getPage(PAGES[0]!, { sourceId: 'default' }))!.compiled_truth).toContain('Second words.');
  }, { databaseUrl, setup: ({ root }) => writeFileSync(join(root, 'gbrain.yml'), CONFIG) }), 120_000);
}

const pglite = plainBrain();

for (const [name, prepare] of [
  ['a repository nested in the folder', (repo: string) => { mkdirSync(join(repo, 'media/x'), { recursive: true }); execFileSync('git', ['init', '-q', join(repo, 'media/x')]); }],
  ['a repository nested in an ignored folder', (repo: string) => { mkdirSync(join(repo, 'media/x'), { recursive: true }); for (const dir of [repo, join(repo, 'media/x')]) execFileSync('git', ['init', '-q', dir]); writeFileSync(join(repo, '.gitignore'), 'media/x/\n'); }],
  ['a checkout whose repository moved away', (repo: string) => writeFileSync(join(repo, '.git'), `gitdir: ${join(cwd, 'gone')}\n`)],
] as const) test(`a private page is not written into ${name}`, () => pglite(async ({ engine, repo }) => {
  prepare(repo);
  await engine.executeRaw(`UPDATE pages SET frontmatter='{"visibility":"private"}'::jsonb WHERE source_id='default' AND slug=$1`, [PAGES[0]]);
  await runExport(engine, ['--restore-only', '--repo', repo]);
  expect([existsSync(join(repo, `${PAGES[0]}.md`)), existsSync(join(repo, `${PAGES[1]}.md`))]).toEqual([false, true]);
}), 60_000);

test('a private page goes back into a plain folder', () => pglite(async ({ engine, repo }) => {
  await engine.executeRaw(`UPDATE pages SET frontmatter='{"visibility":"private"}'::jsonb WHERE source_id='default' AND slug=$1`, [PAGES[0]]);
  await runExport(engine, ['--restore-only', '--repo', repo]);
  expect(existsSync(join(repo, `${PAGES[0]}.md`))).toBe(true);
}), 60_000);

test('a page that records a bare file name comes back in its own folder, not at the repository root', () => pglite(async ({ engine, repo }) => {
  await engine.executeRaw("UPDATE pages SET source_path='launch-post.md' WHERE source_id='default' AND slug=$1", [PAGES[0]]);
  await runExport(engine, ['--restore-only']);
  expect(existsSync(join(repo, `${PAGES[0]}.md`))).toBe(true);
  expect(existsSync(join(repo, 'launch-post.md'))).toBe(false);
  expect(await lost(engine, repo)).toEqual([]);
}), 60_000);

test('a restore that stopped part-way still refuses and says how to go on', () => pglite(async ({ engine, repo }) => {
  writeFileSync(join(repo, MARKER), 'GBRAIN EXPORT INCOMPLETE\n');
  await expect(runExport(engine, ['--restore-only', '--repo', repo])).rejects.toThrow('EXIT:1');
  expect(existsSync(join(repo, `${PAGES[0]}.md`))).toBe(false);
  expect(existsSync(join(repo, MARKER))).toBe(true);
  expect(logged.join('\n')).toContain('delete that status file and run the same command again');
}), 60_000);

test('one recorded name that is not portable is listed and does not stop the others; raw data stays in the database', () => pglite(async ({ engine, repo }) => {
  await engine.executeRaw("UPDATE pages SET source_path='media/x/What is it?.md' WHERE source_id='default' AND slug=$1", [RECORDED.slug]);
  await engine.putRawData(PAGES[0]!, 'example', { id: 1 }, { sourceId: 'default' });
  for (let round = 0; round < 2; round++) {
    await runExport(engine, ['--restore-only', '--repo', repo]);
    for (const slug of PAGES) expect(existsSync(join(repo, `${slug}.md`))).toBe(true);
    expect(existsSync(join(repo, 'media/x/.raw'))).toBe(false);
    unlinkSync(join(repo, `${PAGES[0]}.md`));
  }
  expect(logged.join('\n')).toContain(`default:${RECORDED.slug} -> media/x/What is it?.md`);
}), 60_000);

test('--dir writes elsewhere as before, and through a link to the repository it restores in place', () => pglite(async ({ engine, repo }) => {
  const out = join(cwd, 'out'), link = join(cwd, 'link');
  await runExport(engine, ['--restore-only', '--repo', repo, '--dir', out]);
  expect(existsSync(join(out, `${PAGES[0]}.md`))).toBe(true);
  expect(existsSync(join(out, MARKER))).toBe(true);
  expect(await lost(engine, repo)).toHaveLength(3);
  symlinkSync(repo, link);
  await runExport(engine, ['--restore-only', '--repo', repo, '--dir', link]);
  expect(existsSync(join(repo, MARKER))).toBe(false);
  expect(await lost(engine, repo)).toEqual([]);
}), 60_000);
