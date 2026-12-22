import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBlobHistory } from '../src/core/persistence/moved-pages.ts';

function git(root: string, ...args: string[]) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
}

describe('#12839: readBlobHistory restricts firstAdds to paths present in HEAD', () => {
  test('populates blob.first only for paths still held in HEAD and skips deleted paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-moved-head-'));
    try {
      git(root, 'init', '-q');
      git(root, 'config', 'user.email', 'test@acme-example.invalid');
      git(root, 'config', 'user.name', 'Test Maintainer');

      const body = '---\ntitle: Moved Note\n---\nShared body content for blob tracking.\n';
      writeFileSync(join(root, 'deleted.md'), body);
      git(root, 'add', 'deleted.md');
      git(root, 'commit', '-q', '-m', 'add deleted');

      writeFileSync(join(root, 'kept.md'), body);
      unlinkSync(join(root, 'deleted.md'));
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'move to kept');

      const blob = git(root, 'rev-parse', 'HEAD:kept.md');
      const history = readBlobHistory(root, [blob]);
      expect(history).not.toBeNull();
      const entry = history!.get(blob)!;
      expect(entry.added.has('deleted.md')).toBe(true);
      expect(entry.added.has('kept.md')).toBe(true);
      expect(entry.first.has('kept.md')).toBe(true);
      expect(entry.first.has('deleted.md')).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('batches inHead past PATHSPEC_BATCH (500) and fails closed with null outside a git repo', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-moved-batch-'));
    const notGit = mkdtempSync(join(tmpdir(), 'gbrain-moved-notgit-'));
    try {
      git(root, 'init', '-q');
      git(root, 'config', 'user.email', 'test@acme-example.invalid');
      git(root, 'config', 'user.name', 'Test Maintainer');

      const body = '---\ntitle: Batched Note\n---\nIdentical blob across >500 paths.\n';
      for (let i = 0; i < 515; i++) {
        writeFileSync(join(root, `note-${String(i).padStart(4, '0')}.md`), body);
      }
      git(root, 'add', '.');
      git(root, 'commit', '-q', '-m', 'add 515 paths');

      for (let i = 0; i < 10; i++) {
        unlinkSync(join(root, `note-${String(i).padStart(4, '0')}.md`));
      }
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'delete first 10');

      const blob = git(root, 'rev-parse', 'HEAD:note-0514.md');
      const history = readBlobHistory(root, [blob]);
      expect(history).not.toBeNull();
      const entry = history!.get(blob)!;
      expect(entry.first.has('note-0000.md')).toBe(false);
      expect(entry.first.has('note-0010.md')).toBe(true);
      expect(entry.first.has('note-0514.md')).toBe(true);
      expect(entry.first.size).toBe(505);

      expect(readBlobHistory(notGit, [blob])).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(notGit, { recursive: true, force: true });
    }
  });
});
