/**
 * #13782: `gbrain sync` estimated $0 for notes it was about to embed, so it never asked.
 *
 * 1. Protects: before the pull, a note that is new or longer on the remote is priced as the fetched commit holds it, and a
 *    source that is a folder inside a repository is priced like one at the root.
 * 2. Fails when: a changed file is only looked up in the working tree, or under a path that repeats the source's folder.
 * 3. sync-cost-estimate.test.ts commits in the source's own checkout at the root; sync-no-pull-estimate-gbra133.test.ts
 *    checks that the estimate fetches, not what it prices then.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chunkerStamp, estimateTokens } from '../src/core/chunkers/code.ts';
import { estimateInlineNewTokens } from '../src/core/sync-cost-gate.ts';
import { withEnv } from './helpers/with-env.ts';

const LONG = 'A sentence about acme-example and its plans. '.repeat(400), LONG_BY_SIZE = Math.ceil(LONG.length / 4);
let home: string, remote: string, local: string, base: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (root: string, path: string, body: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), body); };
const commit = (root: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', 'change'); return git(root, 'rev-parse', 'HEAD'); };
const estimate = (path: string, opts: { noPull?: boolean } = {}) => withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () =>
  estimateInlineNewTokens([{ local_path: path, config: {}, last_commit: base, chunker_version: chunkerStamp() }], chunkerStamp(), opts));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-estimate-'));
  remote = join(home, 'remote'); local = join(home, 'local');
  mkdirSync(remote);
  git(remote, 'init', '-q', '-b', 'main');
  put(remote, 'notes/first.md', 'A short note.\n');
  put(remote, 'other/first.md', 'Another short note.\n');
  base = commit(remote);
  git(home, 'clone', '-q', remote, local);
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

for (const [where, folder] of [['the root of a repository', ''], ['a folder inside a repository', 'notes']] as const) {
  test(`${where}: a note that is only on the remote, and one that grew there, are priced before the pull`, async () => {
    put(remote, 'notes/second.md', LONG); commit(remote);
    expect(await estimate(join(local, folder))).toMatchObject({ estimateKind: 'delta', tokens: LONG_BY_SIZE });
    put(remote, 'notes/first.md', LONG); commit(remote);
    expect((await estimate(join(local, folder))).tokens).toBe(2 * LONG_BY_SIZE);
    expect((await estimate(join(local, folder), { noPull: true })).tokens).toBe(0);
  });

  test(`${where}: a committed note is priced from its text, and an uncommitted edit isn't priced`, async () => {
    put(local, 'notes/second.md', LONG); commit(local);
    expect((await estimate(join(local, folder), { noPull: true })).tokens).toBe(estimateTokens(LONG));
    put(local, 'notes/second.md', LONG.repeat(3));
    expect((await estimate(join(local, folder), { noPull: true })).tokens).toBe(LONG_BY_SIZE);
  });

  test(`${where}: without a branch, the working tree is priced, new files too`, async () => {
    git(local, 'checkout', '-q', '--detach');
    put(local, 'notes/first.md', LONG);
    put(local, 'notes/second.md', LONG);
    expect((await estimate(join(local, folder))).tokens).toBe(2 * estimateTokens(LONG));
  });
}

test('a change in another folder of the repository, or a note deleted on the remote, adds nothing', async () => {
  put(remote, 'other/second.md', LONG); git(remote, 'rm', '-q', 'notes/first.md'); commit(remote);
  expect((await estimate(join(local, 'notes'))).tokens).toBe(0);
});
