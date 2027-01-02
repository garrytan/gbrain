/**
 * #13794: a command that ends now commits its pages, so gbrain's own `git add`
 * more often meets a file somebody else has staged.
 *
 * Protects: a staged version that is neither the last commit's nor the file on
 * disk comes back byte for byte after gbrain replaced it, also after Git's
 * cleanup, for a changed, new, removed or unchanged file and in a brain below
 * the repository's top folder; one line names the file and the command that
 * shows the text; nothing is replaced when it can't be kept; a version that is
 * also on disk is not reported; and the kept text never reaches the remote.
 */
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindSource, createGitCoalescingFixture, effectSql, git, harden, pageContent, pageSlug, pass, pauseGitEffects, putPage, release } from './helpers/git-coalescing-fixture.ts';
import { commitGitTargets } from '../src/core/persistence/effect-git.ts';
import { withEnv } from './helpers/with-env.ts';

const fixture = createGitCoalescingFixture('replaced-staged');
const home = mkdtempSync(join(tmpdir(), 'gbrain-replaced-staged-'));
afterAll(async () => { rmSync(home, { recursive: true, force: true }); await fixture.dispose(); });

const NOTE = 'note.md';
/** No newline at the end, a CRLF and a byte that isn't UTF-8: any conversion would show. */
const THEIRS = Buffer.from([...Buffer.from('Staged by\r\nsomebody else'), 0xff]);
let said: string[] = [];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => { said = []; spy = spyOn(console, 'error').mockImplementation((line: unknown) => { said.push(String(line)); }); });
afterEach(() => { spy.mockRestore(); });
const lines = () => said.filter(line => line.includes('staged'));

const run = (root: string, ...args: string[]) => {
  const out = Bun.spawnSync(['git', '-C', root, ...args]);
  if (out.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`);
  return out.stdout;
};
let made = 0;
function repository(below = ''): { top: string; root: string } {
  const top = join(home, `repo ${++made}`), root = join(top, below);
  mkdirSync(root, { recursive: true });
  run(top, 'init', '-q', '-b', 'main');
  run(top, 'config', 'user.name', 'Alice Example');
  run(top, 'config', 'user.email', 'alice@example.com');
  writeFileSync(join(root, NOTE), 'First\n');
  run(top, 'add', '-A'); run(top, 'commit', '-q', '-m', 'First');
  return { top, root };
}
function stage(root: string, path: string, theirs: Buffer | string = THEIRS) {
  writeFileSync(join(root, path), theirs);
  run(root, 'add', '--', path);
}
const commit = (root: string, path = NOTE) => withEnv({ GBRAIN_HOME: join(home, 'gbrain-home') }, async () => (await commitGitTargets(root, [path])).get(path));
const keptRefs = (root: string) => run(root, 'for-each-ref', '--format=%(refname)', 'refs/gbrain/replaced-staged').toString().split('\n').filter(Boolean);
/** Git's cleanup takes every object nothing names; then the command in gbrain's line has to print the staged bytes. */
function comesBack(root: string, path = NOTE) {
  expect(lines()).toHaveLength(1);
  expect(lines()[0]).toContain(path);
  run(root, 'reflog', 'expire', '--expire=now', '--all');
  run(root, 'gc', '-q', '--prune=now');
  const command = lines()[0]!.slice(lines()[0]!.lastIndexOf('git -C '));
  const shown = Bun.spawnSync(['sh', '-c', command]);
  expect(shown.stderr.toString()).toBe('');
  expect(Buffer.from(shown.stdout).equals(THEIRS)).toBe(true);
}

for (const below of ['', 'brain']) {
  test(`a staged edit gbrain replaces with the page on disk comes back${below && ', in a brain below the top folder'}`, async () => {
    const { root } = repository(below);
    stage(root, NOTE);
    writeFileSync(join(root, NOTE), 'The page\n');
    expect(await commit(root)).toEqual({ git: 'committed' });
    expect(run(root, 'show', `HEAD:./${NOTE}`).toString()).toBe('The page\n');
    comesBack(root);
  });
}

test('a staged version of a file no commit has yet comes back', async () => {
  const { root } = repository();
  stage(root, 'new.md');
  writeFileSync(join(root, 'new.md'), 'The page\n');
  expect(await commit(root, 'new.md')).toEqual({ git: 'committed' });
  expect(run(root, 'show', 'HEAD:new.md').toString()).toBe('The page\n');
  comesBack(root, 'new.md');
});

test('a staged edit of a file that is gone from disk comes back', async () => {
  const { root } = repository();
  stage(root, NOTE);
  unlinkSync(join(root, NOTE));
  expect(await commit(root)).toEqual({ git: 'committed' });
  expect(run(root, 'ls-tree', '--name-only', 'HEAD').toString()).toBe('');
  comesBack(root);
});

test('a staged edit comes back when the file on disk equals the last commit and nothing is committed', async () => {
  const { root } = repository();
  stage(root, NOTE);
  writeFileSync(join(root, NOTE), 'First\n');
  expect(await commit(root)).toEqual({ git: 'unchanged' });
  comesBack(root);
});

test('when the staged version cannot be kept, nothing is replaced', async () => {
  const { root } = repository();
  stage(root, NOTE);
  writeFileSync(join(root, NOTE), 'The page\n');
  writeFileSync(join(root, '.git', 'refs', 'gbrain'), '');
  await expect(commit(root)).rejects.toMatchObject({ code: 'git_unavailable' });
  expect(Buffer.from(run(root, 'show', `:${NOTE}`)).equals(THEIRS)).toBe(true);
  expect(run(root, 'log', '--format=%s').toString()).toBe('First\n');
  expect(lines()).toEqual([]);
});

test('a staged version that is also on disk, or that Git made of it, is not reported', async () => {
  const { root } = repository();
  stage(root, NOTE, 'The page\n');
  expect(await commit(root)).toEqual({ git: 'committed' });
  run(root, 'config', 'core.autocrlf', 'true');
  stage(root, NOTE, 'Another\r\npage\r\n');
  expect(run(root, 'show', `:${NOTE}`).toString()).toBe('Another\npage\n');
  expect(await commit(root)).toEqual({ git: 'committed' });
  run(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'later.md'), 'Later\n');
  run(root, 'add', '-N', 'later.md');
  expect(await commit(root, 'later.md')).toEqual({ git: 'committed' });
  expect([lines(), keptRefs(root)]).toEqual([[], []]);
});

test('a page written by gbrain is pushed, and the staged edit it replaced stays on this computer', () => fixture.withBrain('pglite', async b => {
  const repo = fixture.makeRepo(b.home, 'brain'), path = `${pageSlug(1)}.md`;
  harden(repo);
  await bindSource(b.engine, 'default', repo);
  await effectSql(b.engine, "UPDATE persistence_host_bindings SET git_durability='enabled'");
  await pauseGitEffects(b.engine, () => putPage(b.ctx('default'), 1));
  const page = readFileSync(join(repo.root, path));
  stage(repo.root, path);
  writeFileSync(join(repo.root, path), page);
  await release(b.engine);
  await withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => pass(b.engine));
  expect(git(repo.remote, 'show', `main:${path}`)).toBe(page.toString());
  expect(page.toString()).toContain(pageContent(1).trim().split('\n').at(-1)!);
  expect(keptRefs(repo.root)).toHaveLength(1);
  expect(git(repo.remote, 'for-each-ref', '--format=%(refname)').trim()).toBe('refs/heads/main');
  const oid = git(repo.root, 'rev-parse', keptRefs(repo.root)[0]!).trim();
  expect(Bun.spawnSync(['git', '-C', repo.remote, 'cat-file', '-e', oid]).exitCode).not.toBe(0);
  comesBack(repo.root, path);
}), 120_000);
