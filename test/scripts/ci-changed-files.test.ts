import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dir, '..', '..');

/** Runs scripts/ci-changed-files.sh with a fake gh that prints `answer` when its --jq filter keeps a renamed file's old path. */
function changedFiles(env: Record<string, string>, answer: string) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ci-changed-files-'));
  try {
    writeFileSync(join(dir, 'gh'), [
      '#!/usr/bin/env bash',
      'case "$*" in *previous_filename*) ;; *) echo "filter drops renamed files\' old paths" >&2; exit 9 ;; esac',
      `printf '%b' '${answer}'`,
    ].join('\n'));
    chmodSync(join(dir, 'gh'), 0o755);
    const run = spawnSync('bash', [join(root, 'scripts/ci-changed-files.sh')], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, REPO: 'acme-example/repo', PR: '7', BASE_SHA: 'a', HEAD_SHA: 'b', ...env },
    });
    return { status: run.status, files: run.stdout.split('\n').filter(Boolean), stderr: run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('scripts/ci-changed-files.sh', () => {
  test('a pull request lists a renamed file under its old and new paths, and counts each file once', () => {
    const run = changedFiles({ EVENT: 'pull_request', CHANGED_FILES: '2' }, 'docs/moved.md\\tsrc/core/old.ts\\nsrc/core/kept.ts\\t\\n');
    expect(run.status).toBe(0);
    expect(run.files).toEqual(['docs/moved.md', 'src/core/old.ts', 'src/core/kept.ts']);
  });

  test('a pull request list shorter than its changed-file count fails closed', () => {
    const run = changedFiles({ EVENT: 'pull_request', CHANGED_FILES: '3' }, 'docs/moved.md\\tsrc/core/old.ts\\nsrc/core/kept.ts\\t\\n');
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('listed 2 of 3');
  });

  test('a merge-group entry passes both paths of a rename through', () => {
    const run = changedFiles({ EVENT: 'merge_group' }, 'docs/moved.md\\nsrc/core/old.ts\\n');
    expect(run.status).toBe(0);
    expect(run.files).toEqual(['docs/moved.md', 'src/core/old.ts']);
  });

  test('a push has no changed-file list and fails closed', () => {
    const run = changedFiles({ EVENT: 'push' }, '');
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('no pull request or merge-group context');
  });
});
