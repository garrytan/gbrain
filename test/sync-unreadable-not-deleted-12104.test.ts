/**
 * Regression tests for #12104: an unreadable directory (EACCES / EIO) must
 * NEVER cause `sync --full` or `sync --working-tree` to soft-delete live pages.
 *
 * Covers:
 *   - `sync --full` (git ls-files fast path) under real `chmod 000` (EACCES) & injected EIO
 *   - `sync --full --include-gitignored` (FS walker `readdirSync`) under `chmod 000` & `chmod 111`
 *   - `sync --working-tree` under real `chmod 000` (EACCES) & injected EIO:
 *       * 0 pages deleted, warning names errno + path
 *       * working-tree sync state (`last_commit` and `last_sync_at`) does NOT advance
 *       * restoring permissions reconciles cleanly
 *   - Working-tree rename whose source is unreadable (EACCES) does not delete source page
 *   - Genuine ENOENT / ENOTDIR deletions STILL soft-delete in both sync modes (controls)
 *
 * Synthetic fixtures only.
 */
import { describe, test, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { isFailedPartial } from '../src/commands/sync/report.ts';
import { syncOutcome } from '../src/core/persistence/sync-drain.ts';
import { buildDetachedWorkingTreeManifest } from '../src/core/sync-delta.ts';
import {
  _setUncheckableLstatForTests,
  filterUncheckableWorkingTreeManifest,
  lexicalPathUnderRoot,
} from '../src/commands/sync/uncheckable.ts';
import { withEnv } from './helpers/with-env.ts';

const isNonRootPosix = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0;
const testChmod = isNonRootPosix ? test : test.skip;

let engine: PGLiteEngine;
let homeDir: string;
let sourceSeq = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitAll(cwd: string, msg: string): string {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const chunks: string[] = [];
  const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    chunks.push(args.map(String).join(' '));
  });
  const warnSpy = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    chunks.push(args.map(String).join(' '));
  });
  try {
    const result = await fn();
    return { result, stderr: chunks.join('\n') };
  } finally {
    errSpy.mockRestore();
    warnSpy.mockRestore();
  }
}

async function createFixture() {
  const sourceId = `acme-unreadable-${++sourceSeq}`;
  const repoPath = mkdtempSync(join(homeDir, 'repo-'));
  git(repoPath, 'init', '-q');
  for (const dir of ['people', 'projects', 'meetings', 'locked']) {
    mkdirSync(join(repoPath, dir), { recursive: true });
    for (let i = 0; i < 4; i++) {
      writeFileSync(
        join(repoPath, dir, `note-${i}.md`),
        `---\ntype: note\ntitle: ${dir} note ${i}\n---\n\nSynthetic ${dir} note ${i}.\n`,
      );
    }
  }
  const initialCommit = commitAll(repoPath, 'initial synthetic notes');
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`,
    [sourceId, repoPath],
  );
  const baseOpts = {
    repoPath,
    sourceId,
    noPull: true,
    noEmbed: true,
    noExtract: true,
    concurrency: 1,
  };
  const sync = (extra: Record<string, unknown> = {}) =>
    withEnv({ GBRAIN_HOME: homeDir }, () => performSync(engine, { ...baseOpts, ...extra } as never));

  const first = await sync({});
  expect(first.added).toBe(16);

  const livePaths = async (): Promise<string[]> =>
    (await engine.executeRaw<{ source_path: string }>(
      `SELECT source_path FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY source_path`,
      [sourceId],
    )).map(r => r.source_path);

  const sourceState = async (): Promise<{ last_commit: string | null; last_sync_at: string | null }> => {
    const rows = await engine.executeRaw<{ last_commit: string | null; last_sync_at: string | null }>(
      `SELECT last_commit, last_sync_at::text AS last_sync_at FROM sources WHERE id = $1`,
      [sourceId],
    );
    return rows[0]!;
  };

  return { sourceId, repoPath, initialCommit, lockedDir: join(repoPath, 'locked'), sync, livePaths, sourceState };
}

beforeAll(async () => {
  homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-12104-home-')));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
}, 120_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
  if (homeDir) rmSync(homeDir, { recursive: true, force: true });
}, 60_000);

describe('#12104: unreadable directory does not soft-delete live pages', () => {
  testChmod('sync --full preserves live pages on real chmod 000 (EACCES) and warns with errno + path', async () => {
    const f = await createFixture();
    const before = await f.livePaths();
    expect(before).toHaveLength(16);

    chmodSync(f.lockedDir, 0o000);
    try {
      const { result, stderr } = await captureStderr(() => f.sync({ full: true }));
      expect(result.deleted).toBe(0);
      expect(await f.livePaths()).toEqual(before);
      expect(stderr).toContain('EACCES');
      expect(stderr).toContain('locked/');
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }
  }, 120_000);

  testChmod('sync --full --include-gitignored (FS walker) preserves live pages on chmod 000 AND chmod 111', async () => {
    const f = await createFixture();
    const before = await f.livePaths();

    // chmod 000 (neither read nor execute)
    chmodSync(f.lockedDir, 0o000);
    try {
      const { result, stderr } = await captureStderr(() => f.sync({ full: true, includeGitignored: true }));
      expect(result.deleted).toBe(0);
      expect(await f.livePaths()).toEqual(before);
      expect(stderr).toContain('EACCES');
      expect(stderr).toContain('locked');
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }

    // chmod 111 (execute-only: readdirSync fails EACCES while lstatSync on children succeeds!)
    chmodSync(f.lockedDir, 0o111);
    try {
      const { result, stderr } = await captureStderr(() => f.sync({ full: true, includeGitignored: true }));
      expect(result.deleted).toBe(0);
      expect(await f.livePaths()).toEqual(before);
      expect(stderr).toContain('EACCES');
      expect(stderr).toContain('locked');
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }
  }, 120_000);

  testChmod('sync --working-tree preserves live pages on chmod 000, warns with EACCES + path, does not advance sync state, and reconciles once restored', async () => {
    const f = await createFixture();
    const before = await f.livePaths();
    const stateBefore = await f.sourceState();

    // Also add a new commit on a readable folder so we verify last_commit does NOT advance while unreadable.
    writeFileSync(
      join(f.repoPath, 'people', 'alice-new.md'),
      '---\ntype: note\ntitle: Alice New\n---\n\nNew readable note.\n',
    );
    const secondCommit = commitAll(f.repoPath, 'add readable note');

    chmodSync(f.lockedDir, 0o000);
    try {
      const { result, stderr } = await captureStderr(() => f.sync({ workingTree: true }));
      expect(result.deleted).toBe(0);
      expect(result.status).toBe('partial');
      expect(result.reason).toBe('unreadable_paths');
      expect(stderr).toContain('EACCES');
      expect(stderr).toContain('locked/');

      // All 4 locked pages MUST still be live.
      const liveAfter = await f.livePaths();
      for (const p of before) expect(liveAfter).toContain(p);

      // Working-tree sync state MUST NOT have advanced past initialCommit.
      const stateDuring = await f.sourceState();
      expect(stateDuring.last_commit).toBe(stateBefore.last_commit);
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }

    // Restoring permissions and re-running sync --working-tree reconciles cleanly and advances last_commit.
    const reconciled = await f.sync({ workingTree: true });
    expect(reconciled.deleted).toBe(0);
    expect(['synced', 'up_to_date']).toContain(reconciled.status);
    const stateAfter = await f.sourceState();
    expect(stateAfter.last_commit).toBe(secondCommit);
    const liveReconciled = await f.livePaths();
    for (const p of before) expect(liveReconciled).toContain(p);
    expect(liveReconciled).toContain('people/alice-new.md');
  }, 120_000);

  testChmod('sync --working-tree at HEAD (no new commits) does not bump last_sync_at on chmod 000', async () => {
    const f = await createFixture();
    const before = await f.livePaths();
    // Freeze last_sync_at to a known past timestamp so we can assert it does NOT move.
    await engine.executeRaw(`UPDATE sources SET last_sync_at = '2025-01-01T00:00:00Z' WHERE id = $1`, [f.sourceId]);
    const stateBefore = await f.sourceState();

    chmodSync(f.lockedDir, 0o000);
    try {
      const { result, stderr } = await captureStderr(() => f.sync({ workingTree: true }));
      expect(result.deleted).toBe(0);
      expect(result.status).toBe('partial');
      expect(result.reason).toBe('unreadable_paths');
      expect(stderr).toContain('EACCES');
      expect(stderr).toContain('locked/');
      expect(await f.livePaths()).toEqual(before);
      expect((await f.sourceState()).last_sync_at).toBe(stateBefore.last_sync_at);
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }

    // Once permissions return, next working-tree sync settles cleanly and updates last_sync_at.
    const afterRestore = await f.sync({ workingTree: true });
    expect(afterRestore.status).toBe('up_to_date');
    expect(afterRestore.deleted).toBe(0);
    expect(await f.livePaths()).toEqual(before);
    expect((await f.sourceState()).last_sync_at).not.toBe(stateBefore.last_sync_at);
  }, 120_000);

  testChmod('mixed case: unreadable folder kept while genuinely deleted file (ENOENT) is still soft-deleted', async () => {
    const f = await createFixture();
    unlinkSync(join(f.repoPath, 'people', 'note-0.md'));
    chmodSync(f.lockedDir, 0o000);
    try {
      const { result, stderr } = await captureStderr(() => f.sync({ full: true }));
      expect(result.deleted).toBe(1);
      expect(stderr).toContain('EACCES');
      const live = await f.livePaths();
      expect(live).not.toContain('people/note-0.md');
      expect(live.filter(p => p.startsWith('locked/'))).toHaveLength(4);
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }
  }, 120_000);

  test('control: genuine ENOENT deletions still soft-delete in both sync --full and sync --working-tree', async () => {
    const f1 = await createFixture();
    unlinkSync(join(f1.lockedDir, 'note-0.md'));
    const fullRes = await f1.sync({ full: true });
    expect(fullRes.deleted).toBe(1);
    expect(await f1.livePaths()).not.toContain('locked/note-0.md');

    const f2 = await createFixture();
    rmSync(f2.lockedDir, { recursive: true, force: true });
    const wtRes = await f2.sync({ workingTree: true });
    expect(wtRes.deleted).toBe(4);
    expect((await f2.livePaths()).filter(p => p.startsWith('locked/'))).toEqual([]);
  }, 120_000);

  test('injected EIO preserves live pages in both sync --full and sync --working-tree and warns with EIO + path', async () => {
    const f = await createFixture();
    const before = await f.livePaths();
    // Remove files physically ONLY to force git diff / walk to treat them as absent,
    // while our lstat probe reports EIO (simulating a failing disk / stale NFS mount).
    const realLstat = fs.lstatSync;
    rmSync(f.lockedDir, { recursive: true, force: true });
    mkdirSync(f.lockedDir, { recursive: true });
    _setUncheckableLstatForTests((p: string) => {
      if (p.startsWith(f.lockedDir + sep)) {
        throw Object.assign(new Error(`EIO: i/o error, lstat '${p}'`), { code: 'EIO', syscall: 'lstat', path: p });
      }
      return realLstat(p);
    });
    try {
      const fullOut = await captureStderr(() => f.sync({ full: true }));
      expect(fullOut.result.deleted).toBe(0);
      expect(await f.livePaths()).toEqual(before);
      expect(fullOut.stderr).toContain('EIO');
      expect(fullOut.stderr).toContain('locked/');

      const wtOut = await captureStderr(() => f.sync({ workingTree: true }));
      expect(wtOut.result.deleted).toBe(0);
      expect(wtOut.result.status).toBe('partial');
      expect(wtOut.result.reason).toBe('unreadable_paths');
      expect(isFailedPartial(wtOut.result)).toBe(true);
      expect(await f.livePaths()).toEqual(before);
      expect(wtOut.stderr).toContain('EIO');
      expect(wtOut.stderr).toContain('locked/');
    } finally {
      _setUncheckableLstatForTests(null);
    }
  }, 120_000);

  test('filterUncheckableWorkingTreeManifest preserves unreadable rename source and lexicalPathUnderRoot blocks traversal', () => {
    const root = mkdtempSync(join(homeDir, 'unit-'));
    expect(lexicalPathUnderRoot(root, '../etc/passwd')).toBeNull();
    expect(lexicalPathUnderRoot(root, '/etc/passwd')).toBeNull();
    expect(lexicalPathUnderRoot(root, 'nested/../../outside.md')).toBeNull();
    expect(lexicalPathUnderRoot(root, 'locked/note-0.md')).toBe(join(root, 'locked/note-0.md'));

    const realLstat = fs.lstatSync;
    _setUncheckableLstatForTests((p: string) => {
      if (p.includes(`${sep}locked${sep}`)) {
        throw Object.assign(new Error(`EACCES: permission denied, lstat '${p}'`), { code: 'EACCES', syscall: 'lstat', path: p });
      }
      return realLstat(p);
    });
    try {
      const res = filterUncheckableWorkingTreeManifest(root, {
        added: [],
        modified: [],
        deleted: ['locked/a.md', 'gone/b.md'],
        renamed: [{ from: 'locked/old.md', to: 'people/copy.md', similarity: 100 }],
      });
      expect(res.manifest.deleted).toEqual(['gone/b.md']);
      expect(res.manifest.renamed).toEqual([]);
      expect(res.manifest.added).toEqual(['people/copy.md']);
      expect(res.uncheckable.map(u => `${u.code}:${u.path}`)).toEqual([
        'EACCES:locked/a.md',
        'EACCES:locked/old.md',
      ]);
    } finally {
      _setUncheckableLstatForTests(null);
    }
  });

  test('syncOutcome treats unreadable_paths as blocked and non-syncable/excluded unreadable dirs do not wedge working-tree sync', async () => {
    expect(syncOutcome({ status: 'partial', reason: 'unreadable_paths' })).toBe('blocked');
    if (!isNonRootPosix) return;
    const f = await createFixture();
    // Add a tracked non-syncable binary/key file in a restricted dir and an excluded markdown dir.
    const secretsDir = join(f.repoPath, 'bin-only');
    const excludedDir = join(f.repoPath, 'ignored-dir');
    mkdirSync(secretsDir, { recursive: true });
    mkdirSync(excludedDir, { recursive: true });
    writeFileSync(join(secretsDir, 'app.key'), 'synthetic-key-placeholder\n');
    writeFileSync(join(excludedDir, 'skip.md'), '---\ntype: note\ntitle: Skip\n---\n\nExcluded.\n');
    const c2 = commitAll(f.repoPath, 'add non-syncable and excluded files');
    await f.sync({ exclude: ['ignored-dir/**'] });
    expect((await f.sourceState()).last_commit).toBe(c2);

    chmodSync(secretsDir, 0o000);
    chmodSync(excludedDir, 0o000);
    try {
      const wtRes = await f.sync({ workingTree: true, exclude: ['ignored-dir/**'] });
      expect(wtRes.status).toBe('up_to_date');
      expect(wtRes.deleted).toBe(0);
      // Detached/managed manifest builder also drops unreadable tracked files from deleted.
      const detached = buildDetachedWorkingTreeManifest(f.repoPath);
      expect(detached.deleted).not.toContain('ignored-dir/skip.md');
    } finally {
      chmodSync(secretsDir, 0o755);
      chmodSync(excludedDir, 0o755);
    }
  }, 120_000);

  testChmod('sync --full holds last_commit on unreadable dir (including first sync) and reconciles once permissions return', async () => {
    const f = await createFixture();
    const stateBefore = await f.sourceState();
    writeFileSync(join(f.repoPath, 'locked', 'note-new.md'), '---\ntype: note\ntitle: Locked New\n---\n\nAdded in locked.\n');
    const secondCommit = commitAll(f.repoPath, 'add note inside locked');

    chmodSync(f.lockedDir, 0o000);
    try {
      const { result, stderr } = await captureStderr(() => f.sync({ full: true }));
      expect(result.status).toBe('partial');
      expect(result.reason).toBe('unreadable_paths');
      expect(result.deleted).toBe(0);
      expect(stderr).toContain('EACCES');
      expect((await f.sourceState()).last_commit).toBe(stateBefore.last_commit);
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }

    const reconciled = await f.sync({});
    expect(reconciled.status).toBe('synced');
    expect((await f.sourceState()).last_commit).toBe(secondCommit);
    expect(await f.livePaths()).toContain('locked/note-new.md');
  }, 120_000);
});
