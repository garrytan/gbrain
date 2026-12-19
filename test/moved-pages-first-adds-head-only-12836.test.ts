/**
 * #12836: the blob history read ran a path-limited full-history `git log` for every path a blob was ever added at, though a
 * deleted file with no copy in HEAD has no move target to order. On a large repo that walk timed out and every ghost was
 * left unread. It now reads first adds only for paths HEAD still holds.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBlobHistory } from '../src/core/persistence/moved-pages.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();

test('a blob deleted with no path in HEAD triggers no add-history walk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'moved-first-adds-'));
  try {
    git(root, 'init', '-q'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid'); git(root, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(root, 'gone.md'), 'gone content\n'); writeFileSync(join(root, 'keep.md'), 'keep\n');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'add');
    const blob = git(root, 'rev-parse', 'HEAD:gone.md');
    git(root, 'rm', '-q', 'gone.md'); git(root, 'commit', '-qm', 'delete');
    const trace = join(root, '..', `trace-${process.pid}.json`);
    writeFileSync(trace, '');
    const history = await withEnv({ GIT_TRACE2_EVENT: trace }, async () => readBlobHistory(root, [blob]));
    const walks = readFileSync(trace, 'utf8').split('\n').filter(line => line.includes('"event":"def_param"') === false && line.includes('--diff-filter=A') && line.includes('"event":"start"'));
    rmSync(trace, { force: true });
    expect(history?.get(blob)?.added.get('gone.md')).toBeTruthy();
    expect(walks.length).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
