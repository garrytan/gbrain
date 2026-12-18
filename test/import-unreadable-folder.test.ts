/**
 * `gbrain import <dir>` must not report a clean run when part of the tree cannot be read.
 *
 * The directory walk behind import (`collectSyncableFiles`, src/commands/import.ts) reports what it cannot read through
 * `onUnreadable` (#12104): a folder whose listing fails, an entry whose lstat fails, and, on the git route, a folder git
 * cannot open and a tracked file behind it. runImport passed that hook on only from full sync, so a direct import
 * dropped them and counted no error: the CLI exited 0 (src/cli/commands/import.ts maps `errors > 0` to exit 1), `--json`
 * said `status: "success"`, and a git import advanced `sync.last_commit` past files it never read, so the next
 * incremental sync does not look at them again.
 *
 * Only a path that is gone (ENOENT / ENOTDIR: deleted or replaced while the walk ran) may drop out without an error.
 *
 * Hermetic PGLite in-memory; GBRAIN_HOME sandboxed per import via withEnv (checkpoint and failure ledger).
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runImport } from '../src/commands/import.ts';
import { withEnv } from './helpers/with-env.ts';

// Directory modes bind neither root nor Windows.
const NO_MODES = process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0);

let engine: PGLiteEngine;
const locked: string[] = [];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  for (const dir of locked) chmodSync(dir, 0o755);
  await engine.disconnect();
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-unreadable-'));
  for (const [rel, title] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), `---\ntype: note\ntitle: ${title}\n---\n\n${title} body.\n`);
  }
  return root;
}

function lock(dir: string, mode: number): void {
  chmodSync(dir, mode);
  locked.push(dir);
}

async function importTree(dir: string) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-unreadable-home-'));
  return withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [dir, '--fresh', '--no-embed']));
}

describe('import of a tree with paths it cannot read', () => {
  test('a readable tree imports cleanly (control)', async () => {
    const root = tree({ 'ctl/one.md': 'Control One', 'ctl/sub/two.md': 'Control Two' });
    const r = await importTree(root);
    expect(r.imported).toBe(2);
    expect(r.errors).toBe(0);
    expect(r.failures).toEqual([]);
  });

  test.skipIf(NO_MODES)('a folder that cannot be listed is an error of the run, not a clean skip', async () => {
    const root = tree({ 'open/alpha.md': 'Alpha', 'private/beta.md': 'Beta', 'private/gamma.md': 'Gamma' });
    lock(join(root, 'private'), 0o000);
    const r = await importTree(root);
    expect(r.imported).toBe(1);
    expect(r.errors).toBe(1);
    expect(r.failures).toEqual([{ path: 'private', error: expect.stringContaining('EACCES') }]);
  });

  test.skipIf(NO_MODES)('a folder that can be listed but not searched reports each file it cannot reach', async () => {
    const root = tree({ 'epsilon.md': 'Epsilon', 'listed/zeta.md': 'Zeta' });
    lock(join(root, 'listed'), 0o644);
    const r = await importTree(root);
    expect(r.imported).toBe(1);
    expect(r.errors).toBe(1);
    expect(r.failures).toEqual([{ path: 'listed/zeta.md', error: expect.stringContaining('EACCES') }]);
  });

  test.skipIf(NO_MODES)('in a git checkout, a folder without permission and the tracked file behind it are errors and sync.last_commit stays put', async () => {
    const root = tree({ 'eta.md': 'Eta', 'team/theta.md': 'Theta' });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=lab', '-c', 'user.email=lab@example.invalid', ...args], { cwd: root, stdio: 'pipe' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'seed');
    lock(join(root, 'team'), 0o000);
    const r = await importTree(root);
    expect(r.imported).toBe(1);
    expect(r.errors).toBe(2); // git cannot list `team` for untracked files, and cannot read the tracked file behind it
    expect(r.failures).toEqual([
      { path: 'team', error: expect.stringContaining('EACCES') },
      { path: 'team/theta.md', error: expect.stringContaining('EACCES') },
    ]);
    expect(await engine.getConfig('sync.last_commit')).toBeNull();
  });
});
