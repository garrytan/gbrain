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
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { isFailedPartial } from '../src/commands/sync/report.ts';
import { isSubtreeExcludedDir } from '../src/commands/sync/uncheckable.ts';
import { matchesAnyGlob } from '../src/core/sync.ts';
import { syncOutcome } from '../src/core/persistence/sync-drain.ts';
import { buildDetachedWorkingTreeManifest } from '../src/core/sync-delta.ts';
import {
  _setUncheckableLstatForTests,
  filterUncheckableWorkingTreeManifest,
  formatUncheckableWarning,
  lexicalPathUnderRoot,
  probeUncheckablePath,
} from '../src/commands/sync/uncheckable.ts';
import { loadSyncFailures, recordFailures } from '../src/core/sync-failure-ledger.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { collectSyncableFiles } from '../src/commands/import.ts';
import { buildDetachedWorkingTreeManifestWithUncheckable, buildLosslessWorkingTreeManifest } from '../src/core/sync-delta.ts';
import { discoverManagedSync } from '../src/core/persistence/sync-discovery.ts';
import { existsSync } from 'node:fs';
import { parseGitUnreadableDirs } from '../src/commands/sync/uncheckable.ts';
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
    mkdirSync(join(root, 'locked'), { recursive: true });
    expect(lexicalPathUnderRoot(root, '../etc/passwd')).toBeNull();
    expect(lexicalPathUnderRoot(root, '/etc/passwd')).toBeNull();
    expect(lexicalPathUnderRoot(root, 'nested/../../outside.md')).toBeNull();
    expect(lexicalPathUnderRoot(root, 'locked/note-0.md')).toBe(join(root, 'locked/note-0.md'));
    // formatUncheckableWarning sanitizes ANSI/control characters in display paths
    const sanitized = formatUncheckableWarning([{ path: 'bad\x1b[31m.md', code: 'EACCES', message: '' }], 'full sync');
    expect(sanitized).not.toContain('\x1b');
    // Intermediate symlink directory must NOT be followed outside root
    const outsideDir = mkdtempSync(join(homeDir, 'outside-'));
    writeFileSync(join(outsideDir, 'secret.md'), 'outside');
    symlinkSync(outsideDir, join(root, 'linkdir'));
    expect(probeUncheckablePath(root, 'linkdir/secret.md')).toBeNull();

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

  test('syncOutcome treats unreadable_paths as blocked and excluded unreadable dirs / non-syncable files do not wedge working-tree sync', async () => {
    expect(syncOutcome({ status: 'partial', reason: 'unreadable_paths' })).toBe('blocked');
    if (!isNonRootPosix) return;
    const f = await createFixture();
    // Add a tracked non-syncable file and an excluded markdown dir.
    const secretsDir = join(f.repoPath, 'bin-only');
    const excludedDir = join(f.repoPath, 'ignored-dir');
    mkdirSync(secretsDir, { recursive: true });
    mkdirSync(excludedDir, { recursive: true });
    writeFileSync(join(secretsDir, 'app.key'), 'synthetic-key-placeholder\n');
    writeFileSync(join(excludedDir, 'skip.md'), '---\ntype: note\ntitle: Skip\n---\n\nExcluded.\n');
    const c2 = commitAll(f.repoPath, 'add non-syncable and excluded files');
    await f.sync({ exclude: ['ignored-dir/**'] });
    expect((await f.sourceState()).last_commit).toBe(c2);

    // Excluded unreadable dir must NOT wedge working-tree sync, and detached manifest builder drops unreadable tracked files from deleted.
    chmodSync(excludedDir, 0o000);
    try {
      const wtRes = await f.sync({ workingTree: true, exclude: ['ignored-dir/**'] });
      expect(wtRes.status).toBe('up_to_date');
      expect(wtRes.deleted).toBe(0);
      const detached = buildDetachedWorkingTreeManifest(f.repoPath);
      expect(detached.deleted).not.toContain('ignored-dir/skip.md');
    } finally {
      chmodSync(excludedDir, 0o755);
    }

    // Tracked non-syncable file failing lstat with EIO does NOT wedge markdown working-tree sync.
    const realLstat = fs.lstatSync;
    _setUncheckableLstatForTests((p: string) => {
      if (p.endsWith('app.key')) {
        throw Object.assign(new Error(`EIO: i/o error, lstat '${p}'`), { code: 'EIO' });
      }
      return realLstat(p);
    });
    unlinkSync(join(secretsDir, 'app.key'));
    try {
      const wtNonSync = await f.sync({ workingTree: true, exclude: ['ignored-dir/**'] });
      expect(wtNonSync.status).toBe('up_to_date');
    } finally {
      _setUncheckableLstatForTests(null);
      git(f.repoPath, 'checkout', '--', 'bin-only/app.key');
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

  testChmod('gitignored / git rm --cached files still on disk do not wedge full or working-tree sync', async () => {
    const f = await createFixture();
    const draftsDir = join(f.repoPath, 'drafts');
    mkdirSync(draftsDir, { recursive: true });
    writeFileSync(join(draftsDir, 'scratch.md'), '---\ntype: note\ntitle: Scratch\n---\n\nDraft note.\n');
    commitAll(f.repoPath, 'add draft');
    await f.sync({});
    expect(await f.livePaths()).toContain('drafts/scratch.md');

    git(f.repoPath, 'rm', '--cached', 'drafts/scratch.md');
    writeFileSync(join(f.repoPath, '.gitignore'), 'drafts/\n');
    const wtStaged = await f.sync({ workingTree: true });
    expect(wtStaged.status).not.toBe('partial');

    const c3 = commitAll(f.repoPath, 'gitignore drafts');
    const fullRes = await f.sync({ full: true });
    expect(fullRes.status).toBe('first_sync');
    expect((await f.sourceState()).last_commit).toBe(c3);
    expect(await f.livePaths()).not.toContain('drafts/scratch.md');
  }, 120_000);

  testChmod('working-tree recovery imports V2 edit made after unreadable_paths partial (checkpoint cleared)', async () => {
    const f = await createFixture();
    const notePath = join(f.repoPath, 'people', 'note-0.md');
    writeFileSync(notePath, '---\ntype: note\ntitle: People 0\n---\n\nVersion V1.\n');

    chmodSync(f.lockedDir, 0o000);
    try {
      const part = await f.sync({ workingTree: true });
      expect(part.status).toBe('partial');
      expect(part.reason).toBe('unreadable_paths');
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }

    writeFileSync(notePath, '---\ntype: note\ntitle: People 0\n---\n\nVersion V2.\n');
    const recovered = await f.sync({ workingTree: true });
    expect(recovered.status).not.toBe('partial');
    const rows = await engine.executeRaw<{ compiled_truth: string }>(
      `SELECT compiled_truth FROM pages WHERE source_id = $1 AND source_path = 'people/note-0.md' AND deleted_at IS NULL`,
      [f.sourceId],
    );
    expect(rows[0]?.compiled_truth).toContain('Version V2.');
  }, 120_000);

  testChmod('sync --full with chmod 000 preserves failure ledger rows and active rename_from holds', async () => {
    const f = await createFixture();
    // Keep >80% identical content so git -M detects a rename (creating a rename_from hold on slug conflict).
    const longBody = Array.from({ length: 12 }, (_, i) => `Line ${i}: shared durable body content for rename detection.`).join('\n');
    writeFileSync(
      join(f.repoPath, 'people', 'note-1.md'),
      `---\ntype: note\ntitle: People 1\n---\n\n${longBody}\n`,
    );
    commitAll(f.repoPath, 'seed long body for rename detection');
    await f.sync({});
    writeFileSync(
      join(f.repoPath, 'locked', 'conflict.md'),
      `---\ntype: note\nslug: people/note-0\ntitle: People 1\n---\n\n${longBody}\n`,
    );
    unlinkSync(join(f.repoPath, 'people', 'note-1.md'));
    commitAll(f.repoPath, 'rename people/note-1 -> locked/conflict with slug conflict');
    await f.sync({});
    const holdsBefore = await readGitSourceHolds(engine, { sourceIds: [f.sourceId] });
    expect(holdsBefore[0]?.holds.some(h => h.path === 'locked/conflict.md')).toBe(true);
    expect(await f.livePaths()).toContain('people/note-1.md');

    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      recordFailures(f.sourceId, [{ path: 'locked/note-0.md', error: 'bad yaml' }], 'deadbeef');
    });

    chmodSync(f.lockedDir, 0o000);
    try {
      const fullRes = await f.sync({ full: true, skipFailed: true });
      expect(fullRes.status).toBe('partial');
      expect(fullRes.reason).toBe('unreadable_paths');
      expect(fullRes.deleted).toBe(0);
      const holdsAfter = await readGitSourceHolds(engine, { sourceIds: [f.sourceId] });
      expect(holdsAfter[0]?.holds.some(h => h.path === 'locked/conflict.md')).toBe(true);
      expect(await f.livePaths()).toContain('people/note-1.md');
      const failuresAfter = await withEnv({ GBRAIN_HOME: homeDir }, () => loadSyncFailures());
      const lockedFail = failuresAfter.find(e => e.source_id === f.sourceId && e.path === 'locked/note-0.md');
      expect(lockedFail).toBeDefined();
      expect(lockedFail?.state).toBe('open');
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }
  }, 120_000);

  testChmod('git ls-files --others reports unreadable chmod 111 and chmod 000 untracked directories', async () => {
    const f = await createFixture();
    const untrackedDir = join(f.repoPath, 'untracked-locked');
    mkdirSync(untrackedDir, { recursive: true });
    writeFileSync(join(untrackedDir, 'hidden-note.md'), '---\ntype: note\ntitle: Untracked\n---\n\nBody.\n');

    for (const mode of [0o111, 0o000]) {
      chmodSync(untrackedDir, mode);
      try {
        const seen: Array<{ path: string; code: string; isDir?: boolean }> = [];
        collectSyncableFiles(f.repoPath, { strategy: 'markdown', onUnreadable: (e) => seen.push(e) });
        expect(seen.some(e => e.path === 'untracked-locked' && e.isDir && e.code === 'EACCES')).toBe(true);

        const wt = await buildLosslessWorkingTreeManifest(f.repoPath);
        expect(wt.uncheckable?.some(e => e.path === 'untracked-locked' && e.isDir && e.code === 'EACCES')).toBe(true);
        const det = buildDetachedWorkingTreeManifestWithUncheckable(f.repoPath);
        expect(det.uncheckable.some(e => e.path === 'untracked-locked' && e.isDir && e.code === 'EACCES')).toBe(true);
      } finally {
        chmodSync(untrackedDir, 0o755);
      }
    }

    // Scoped git subdir: collectSyncableFiles on <repo>/docs resolves git toplevel + strips prefix.
    const scopedDocs = join(f.repoPath, 'docs');
    const scopedLocked = join(scopedDocs, "alice's-locked");
    mkdirSync(scopedLocked, { recursive: true });
    writeFileSync(join(scopedDocs, 'ok.md'), '---\ntype: note\ntitle: Ok\n---\n\nOk.\n');
    commitAll(f.repoPath, 'add docs/ok.md');
    writeFileSync(join(scopedLocked, 'secret.md'), '---\ntype: note\ntitle: Secret\n---\n\nBody.\n');
    chmodSync(scopedLocked, 0o000);
    try {
      const scopedSeen: Array<{ path: string; code: string; isDir?: boolean }> = [];
      collectSyncableFiles(scopedDocs, { strategy: 'markdown', onUnreadable: (e) => scopedSeen.push(e) });
      expect(scopedSeen.some(e => e.path === "alice's-locked" && e.isDir && e.code === 'EACCES')).toBe(true);
    } finally {
      chmodSync(scopedLocked, 0o755);
    }

    // Root chmod 111: probeUncheckablePath checks resolvedRoot and parseGitUnreadableDirs handles '.' / './'.
    const root111 = mkdtempSync(join(homeDir, 'root111-'));
    writeFileSync(join(root111, 'top.md'), 'top');
    chmodSync(root111, 0o111);
    try {
      expect(probeUncheckablePath(root111, 'top.md')?.code).toBe('EACCES');
      const parsedDot = parseGitUnreadableDirs(root111, "warning: could not open directory './': Permission denied\n");
      expect(parsedDot).toHaveLength(1);
      expect(parsedDot[0]?.path).toBe('.');
      expect(parsedDot[0]?.code).toBe('EACCES');
    } finally {
      chmodSync(root111, 0o755);
    }
  }, 120_000);

  testChmod('sync --include-gitignored holds last_commit on new unreadable dir and byte-path holds survive chmod 000', async () => {
    const f = await createFixture();
    const stateBefore = await f.sourceState();
    const newDir = join(f.repoPath, 'new-committed');
    mkdirSync(newDir, { recursive: true });
    writeFileSync(join(newDir, 'fresh.md'), '---\ntype: note\ntitle: Fresh\n---\n\nNew committed note.\n');
    // Also add a tracked non-UTF-8 byte-path inside locked/ to verify delta.gone is filtered on EACCES.
    writeFileSync(Buffer.concat([Buffer.from(join(f.lockedDir, 'caf')), Buffer.from([0xe9]), Buffer.from('.md')]), 'latin1');
    commitAll(f.repoPath, 'add new-committed and byte-path file');

    chmodSync(newDir, 0o000);
    chmodSync(f.lockedDir, 0o000);
    try {
      const res = await f.sync({ full: true, includeGitignored: true });
      expect(res.status).toBe('partial');
      expect(res.reason).toBe('unreadable_paths');
      expect((await f.sourceState()).last_commit).toBe(stateBefore.last_commit);

      const wt = await buildLosslessWorkingTreeManifest(f.repoPath);
      expect(wt.gone).toHaveLength(0);
    } finally {
      chmodSync(newDir, 0o755);
      chmodSync(f.lockedDir, 0o755);
    }

    // Readable git rm --cached non-UTF-8 byte-path must NOT emit bogus EACCES or wedge working-tree sync.
    const rawLatin1 = Buffer.concat([Buffer.from(join(f.repoPath, 'people', 'caf')), Buffer.from([0xe9]), Buffer.from('.md')]);
    writeFileSync(rawLatin1, 'latin1');
    commitAll(f.repoPath, 'track latin1 file in readable dir');
    git(f.repoPath, 'rm', '--cached', 'people/caf*');
    const wtReadableBytePath = await buildLosslessWorkingTreeManifest(f.repoPath);
    expect(wtReadableBytePath.gone).toHaveLength(0);
    expect(wtReadableBytePath.uncheckable ?? []).toHaveLength(0);
  }, 120_000);

  testChmod('pruned unreadable dirs (.cache, node_modules, assets.raw) do not wedge sync, and hardened detached manifest ignores core.fsmonitor & preserves UTF-8', async () => {
    const f = await createFixture();
    // Configure malicious core.fsmonitor that would create a marker file if executed.
    const marker = join(homeDir, 'fsmonitor-pwned-marker');
    git(f.repoPath, 'config', 'core.fsmonitor', `touch ${JSON.stringify(marker)}`);
    // Untracked non-ASCII UTF-8 filename must NOT be C-octal-quoted.
    writeFileSync(join(f.repoPath, 'people', 'café.md'), '---\ntype: note\ntitle: Cafe\n---\n\nBody.\n');
    const det = buildDetachedWorkingTreeManifestWithUncheckable(f.repoPath);
    expect(existsSync(marker)).toBe(false);
    expect(det.manifest.added).toContain('people/café.md');
    unlinkSync(join(f.repoPath, 'people', 'café.md'));

    // Unignored chmod 000 pruned dirs (.cache, node_modules, assets.raw) must NOT wedge sync --full or --working-tree.
    const prunedDirs = [join(f.repoPath, '.cache'), join(f.repoPath, 'node_modules'), join(f.repoPath, 'assets.raw')];
    for (const d of prunedDirs) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'skip.md'), 'ignored');
      chmodSync(d, 0o000);
    }
    try {
      const fullRes = await f.sync({ full: true });
      expect(fullRes.status).not.toBe('partial');
      const wtRes = await f.sync({ workingTree: true });
      expect(wtRes.status).toBe('up_to_date');
    } finally {
      for (const d of prunedDirs) chmodSync(d, 0o755);
    }
  }, 120_000);

  testChmod('discoverManagedSync fails closed on in-scope chmod 000 dir while ignoring excluded and pruned unreadable dirs', async () => {
    const f = await createFixture();
    const ignoredDir = join(f.repoPath, 'ignored-dir');
    const prunedDir = join(f.repoPath, 'node_modules');
    mkdirSync(ignoredDir, { recursive: true });
    mkdirSync(prunedDir, { recursive: true });
    writeFileSync(join(ignoredDir, 'skip.md'), 'excluded');
    writeFileSync(join(prunedDir, 'pkg.md'), 'pruned');
    const sourceRow = (await engine.executeRaw<Record<string, unknown>>('SELECT * FROM sources WHERE id = $1', [f.sourceId]))[0]!;
    const context = {
      binding: { owner_epoch: '1', topology_generation: '1' } as never,
      root: f.repoPath,
      gitRoot: f.repoPath,
      sourceId: f.sourceId,
      source: sourceRow as never,
      incarnation: String(sourceRow.incarnation ?? '1'),
    };

    chmodSync(ignoredDir, 0o000);
    chmodSync(prunedDir, 0o000);
    try {
      // Subtree-excluded (**) + pruned unreadable dirs must NOT throw file_unreadable in managed working-tree sync.
      const ok = await discoverManagedSync(engine, { workingTree: true, exclude: ['ignored-dir/**'] }, context as never);
      expect(ok).toBeDefined();
      // Shallow / partial-subtree globs leave eligible files inside ignored-dir, so all sync modes MUST fail closed.
      for (const partialPat of [['ignored-dir/*'], ['ignored-dir/*/**'], ['ignored-dir/*/*']]) {
        await expect(
          discoverManagedSync(engine, { workingTree: true, exclude: partialPat }, context as never),
        ).rejects.toMatchObject({ code: 'file_unreadable' });
        const wtPartial = await f.sync({ workingTree: true, exclude: partialPat });
        expect(wtPartial.status).toBe('partial');
        expect(wtPartial.reason).toBe('unreadable_paths');
        const fullPartial = await f.sync({ full: true, exclude: partialPat });
        expect(fullPartial.status).toBe('partial');
        expect(fullPartial.reason).toBe('unreadable_paths');
      }
      // True subtree exclusion (ignored-dir/**) allows sync --full to succeed cleanly.
      const fullExcluded = await f.sync({ full: true, exclude: ['ignored-dir/**'] });
      expect(fullExcluded.status).toBe('first_sync');
    } finally {
      chmodSync(ignoredDir, 0o755);
      chmodSync(prunedDir, 0o755);
    }

    chmodSync(f.lockedDir, 0o000);
    try {
      await expect(
        discoverManagedSync(engine, { workingTree: true, exclude: ['ignored-dir/**'] }, context as never),
      ).rejects.toMatchObject({ code: 'file_unreadable' });
    } finally {
      chmodSync(f.lockedDir, 0o755);
    }
  }, 120_000);

  test('isSubtreeExcludedDir fails closed on partial-subtree globs and accepts full-subtree globs', () => {
    for (const partial of [
      ['dir/*'],
      ['dir/*/**'],
      ['dir/*/*'],
      ['dir/?/?'],
      ['*/*/*'],
      ['dir/**/?'],
      ['dir/**/??'],
      ['dir/**/*.md'],
      ['dir/*', 'dir/*/*'],
      ['dir/*', 'dir/*/*/**'],
    ]) {
      expect(isSubtreeExcludedDir('dir', p => matchesAnyGlob(p, partial))).toBe(false);
    }
    for (const full of [['dir/**'], ['dir/**/*'], ['**/dir/**'], ['**'], ['**/*']]) {
      expect(isSubtreeExcludedDir('dir', p => matchesAnyGlob(p, full))).toBe(true);
    }
    expect(isSubtreeExcludedDir('.', p => matchesAnyGlob(p, ['**']))).toBe(false);
    expect(isSubtreeExcludedDir('', p => matchesAnyGlob(p, ['**']))).toBe(false);
  });
});
