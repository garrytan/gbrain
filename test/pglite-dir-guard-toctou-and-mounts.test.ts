/**
 * PGLite directory safety guard tests covering:
 *   - ext4/XFS mount root lost+found directory allowance (while refusing files/symlinks named lost+found)
 *   - symlink canonicalization and dangling symlink refusal in assertSafePgliteDir()
 *   - post-lock TOCTOU re-check in PGLiteEngine._connectInternal() preventing initdb into
 *     a folder populated between pre-lock inspection and lock acquisition.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openedPgliteDatastore, registerPgliteReopen } from '../src/core/pglite-lifecycle.ts';
import { clearRepairFailedMarker, readRepairFailedMarker, writeRepairFailedMarker } from '../src/core/pglite-repair.ts';
import { repairFailedRefusal } from '../src/core/pglite-repair-consent.ts';
import { acquireKernelLockOnly, pgliteLockDirFor, releaseLock } from '../src/core/pglite-lock.ts';
import { assertSafePgliteDir, resolveLockedPgliteOpenDir, samePgliteDatastorePath } from '../src/core/pglite-path-guard.ts';

const tmpDirs: string[] = [];
function mktmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

let lostFoundEngine: PGLiteEngine;
let ancestorEngine: PGLiteEngine;
let raceEngine: PGLiteEngine;

beforeAll(() => {
  lostFoundEngine = new PGLiteEngine();
  ancestorEngine = new PGLiteEngine();
  raceEngine = new PGLiteEngine();
});

afterAll(async () => {
  await lostFoundEngine?.disconnect().catch(() => {});
  await ancestorEngine?.disconnect().catch(() => {});
  await raceEngine?.disconnect().catch(() => {});
});

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('assertSafePgliteDir lost+found mount root handling', () => {
  test('accepts a mounted volume directory containing only an empty lost+found/ directory (and OS litter) and opens PGLite cleanly', async () => {
    const mountRoot = mktmp('gbrain-lost-found-ok-');
    mkdirSync(join(mountRoot, 'lost+found'));
    writeFileSync(join(mountRoot, '.DS_Store'), '');

    expect(() => assertSafePgliteDir(mountRoot, { command: 'pglite' })).not.toThrow();

    try {
      await lostFoundEngine.connect({ engine: 'pglite', database_path: mountRoot });
      expect(existsSync(join(mountRoot, 'PG_VERSION'))).toBe(true);
    } finally {
      await lostFoundEngine.disconnect();
    }
  }, 60_000);

  test('refuses a regular file or symlink named lost+found with path_not_empty', () => {
    const fileDir = mktmp('gbrain-lost-found-file-');
    writeFileSync(join(fileDir, 'lost+found'), 'not a mount dir');
    let fileErr: { reason?: string; message?: string } | undefined;
    try { assertSafePgliteDir(fileDir, { command: 'pglite' }); } catch (e) { fileErr = e as { reason?: string; message?: string }; }
    expect(fileErr?.reason).toBe('path_not_empty');
    expect(fileErr?.message).toContain('lost+found');

    const linkDir = mktmp('gbrain-lost-found-link-');
    const targetDir = mktmp('gbrain-lost-found-target-');
    symlinkSync(targetDir, join(linkDir, 'lost+found'));
    let linkErr: { reason?: string; message?: string } | undefined;
    try { assertSafePgliteDir(linkDir, { command: 'pglite' }); } catch (e) { linkErr = e as { reason?: string; message?: string }; }
    expect(linkErr?.reason).toBe('path_not_empty');
    expect(linkErr?.message).toContain('lost+found');
  });

  test('refuses a directory with lost+found/ plus user files and reports only the foreign entries', () => {
    const mixedDir = mktmp('gbrain-lost-found-mixed-');
    mkdirSync(join(mixedDir, 'lost+found'));
    writeFileSync(join(mixedDir, 'notes.md'), '# Notes');

    let err: { reason?: string; message?: string } | undefined;
    try { assertSafePgliteDir(mixedDir, { command: 'pglite' }); } catch (e) { err = e as { reason?: string; message?: string }; }
    expect(err?.reason).toBe('path_not_empty');
    expect(err?.message).toContain('notes.md');
    expect(err?.message).not.toContain('lost+found');
  });
});

describe('assertSafePgliteDir symlink & realpathSync handling', () => {
  test('refuses a dangling symlink (with or without trailing slash) instead of treating it as a nonexistent path', () => {
    const root = mktmp('gbrain-dangling-link-');
    const dangling = join(root, 'broken-brain.pglite');
    symlinkSync(join(root, 'does-not-exist'), dangling);

    for (const candidate of [dangling, `${dangling}/`, `${dangling}//`]) {
      let err: { reason?: string; message?: string } | undefined;
      try { assertSafePgliteDir(candidate, { command: 'pglite' }); } catch (e) { err = e as { reason?: string; message?: string }; }
      expect(err?.reason).toBe('invalid_path');
      expect(err?.message).toMatch(/dangling symlink/i);
    }
  });

  test('refuses a symlink to a non-empty foreign directory and leaves target untouched', () => {
    const root = mktmp('gbrain-symlink-foreign-');
    const notes = join(root, 'notes');
    mkdirSync(notes);
    writeFileSync(join(notes, 'journal.md'), '# Keep me');
    const link = join(root, 'db-link');
    symlinkSync(notes, link);

    let err: { reason?: string; message?: string } | undefined;
    try { assertSafePgliteDir(link, { command: 'pglite' }); } catch (e) { err = e as { reason?: string; message?: string }; }
    expect(err?.reason).toBe('path_not_empty');
    expect(err?.message).toContain('journal.md');
    expect(readdirSync(notes)).toEqual(['journal.md']);
  });

  test('refuses a symlink pointing to a regular file', () => {
    const root = mktmp('gbrain-symlink-file-');
    const file = join(root, 'plain.txt');
    writeFileSync(file, 'hello');
    const link = join(root, 'file-link');
    symlinkSync(file, link);

    let err: { reason?: string; message?: string } | undefined;
    try { assertSafePgliteDir(link, { command: 'pglite' }); } catch (e) { err = e as { reason?: string; message?: string }; }
    expect(err?.reason).toBe('invalid_path');
  });

  test('refuses a circular symlink loop with invalid_path and accepts a direct leaf symlink to an empty directory', () => {
    const root = mktmp('gbrain-symlink-edges-');
    const a = join(root, 'loop-a');
    const b = join(root, 'loop-b');
    symlinkSync(b, a);
    symlinkSync(a, b);

    let err: { reason?: string; message?: string } | undefined;
    try { assertSafePgliteDir(a, { command: 'pglite' }); } catch (e) { err = e as { reason?: string; message?: string }; }
    expect(err?.reason).toBe('invalid_path');
    expect(err?.message).toMatch(/could not be inspected/i);

    const emptyTarget = join(root, 'empty-real');
    mkdirSync(emptyTarget);
    const leafLink = join(root, 'leaf-link');
    symlinkSync(emptyTarget, leafLink);
    expect(() => assertSafePgliteDir(leafLink, { command: 'pglite' })).not.toThrow();
  });

  test('accepts an empty directory reached through a symlinked ancestor directory', async () => {
    const root = mktmp('gbrain-ancestor-symlink-');
    const realParent = join(root, 'real-parent');
    mkdirSync(join(realParent, 'brain.pglite'), { recursive: true });
    const linkParent = join(root, 'link-parent');
    symlinkSync(realParent, linkParent);
    const dbPath = join(linkParent, 'brain.pglite');

    expect(() => assertSafePgliteDir(dbPath, { command: 'pglite' })).not.toThrow();
    try {
      await ancestorEngine.connect({ engine: 'pglite', database_path: dbPath });
      expect(existsSync(join(realParent, 'brain.pglite', 'PG_VERSION'))).toBe(true);
    } finally {
      await ancestorEngine.disconnect();
    }
  }, 60_000);
});

describe('PGLiteEngine post-lock TOCTOU directory safety re-check', () => {
  test('refuses open and releases lock if foreign files appear between pre-lock check and lock acquisition', async () => {
    const root = mktmp('gbrain-toctou-race-');
    const dataDir = join(root, 'race-dir');
    mkdirSync(dataDir);

    // Hold the sibling kernel lock without creating any files inside dataDir.
    const heldLock = await acquireKernelLockOnly(dataDir, { lockDir: pgliteLockDirFor(dataDir) });
    let connectPromise: Promise<void> | null = null;
    try {
      // Pre-lock assertSafePgliteDir sees an empty directory and passes, then connect() blocks on acquireLock().
      connectPromise = raceEngine.connect({ engine: 'pglite', database_path: dataDir });
      // Attach a noop rejection handler immediately so Bun never reports an unhandled rejection while we release the lock.
      connectPromise.catch(() => {});

      await new Promise((r) => setTimeout(r, 75));

      // Populate dataDir with foreign user files while acquireLock() is waiting.
      writeFileSync(join(dataDir, 'user-notes.md'), '# Do not overwrite with initdb\n');
      await releaseLock(heldLock);

      let err: { reason?: string; message?: string } | undefined;
      try {
        await connectPromise;
        throw new Error('connect unexpectedly succeeded on a folder populated during lock wait');
      } catch (e) {
        err = e as { reason?: string; message?: string };
      }

      expect(err?.reason).toBe('path_not_empty');
      expect(err?.message).toContain('user-notes.md');
      // Lock cleanup removed .gbrain-lock/ and PGlite.create() never ran initdb.
      expect(existsSync(join(dataDir, 'PG_VERSION'))).toBe(false);
      expect(existsSync(join(dataDir, '.gbrain-lock'))).toBe(false);
      expect(readdirSync(dataDir)).toEqual(['user-notes.md']);

      // Confirm kernel lock was cleanly released so a subsequent holder can acquire it immediately.
      const reacquired = await acquireKernelLockOnly(dataDir, { lockDir: pgliteLockDirFor(dataDir), timeoutMs: 500 });
      await releaseLock(reacquired);
    } finally {
      if (heldLock.acquired) await releaseLock(heldLock);
      await raceEngine.disconnect().catch(() => {});
    }
  }, 30_000);

  test('refuses open and releases lock if an ancestor symlink is repointed during acquireLock wait', async () => {
    const root = mktmp('gbrain-symlink-swap-race-');
    const parentA = join(root, 'parent-a');
    const parentB = join(root, 'parent-b');
    const brainA = join(parentA, 'brain');
    const brainB = join(parentB, 'brain');
    mkdirSync(brainA, { recursive: true });
    mkdirSync(brainB, { recursive: true });

    const parentLink = join(root, 'parent-link');
    symlinkSync(parentA, parentLink);
    const dbPath = join(parentLink, 'brain');

    const heldLock = await acquireKernelLockOnly(brainA, { lockDir: pgliteLockDirFor(brainA) });
    let connectPromise: Promise<void> | null = null;
    try {
      connectPromise = raceEngine.connect({ engine: 'pglite', database_path: dbPath });
      connectPromise.catch(() => {});

      await new Promise((r) => setTimeout(r, 75));

      // Repoint parentLink from parentA to parentB while acquireLock() waits on brainA's lock.
      unlinkSync(parentLink);
      symlinkSync(parentB, parentLink);
      await releaseLock(heldLock);

      let err: { reason?: string; message?: string } | undefined;
      try {
        await connectPromise;
        throw new Error('connect unexpectedly succeeded on a repointed ancestor symlink target');
      } catch (e) {
        err = e as { reason?: string; message?: string };
      }

      expect(err?.reason).toBe('invalid_path');
      expect(err?.message).toMatch(/changed while waiting for its lock/i);
      // Neither brainA nor brainB was initialized, and brainA's kernel lock was cleanly released.
      expect(existsSync(join(brainA, 'PG_VERSION'))).toBe(false);
      expect(existsSync(join(brainB, 'PG_VERSION'))).toBe(false);
      const reacquired = await acquireKernelLockOnly(brainA, { lockDir: pgliteLockDirFor(brainA), timeoutMs: 500 });
      await releaseLock(reacquired);
    } finally {
      if (heldLock.acquired) await releaseLock(heldLock);
      await raceEngine.disconnect().catch(() => {});
    }
  }, 30_000);

  test('refuses open and releases lock if ancestor symlink becomes dangling during acquireLock wait', async () => {
    const root = mktmp('gbrain-symlink-dangle-race-');
    const parentA = join(root, 'parent-a');
    const brainA = join(parentA, 'brain');
    mkdirSync(brainA, { recursive: true });

    const parentLink = join(root, 'parent-link');
    symlinkSync(parentA, parentLink);
    const dbPath = join(parentLink, 'brain');

    const heldLock = await acquireKernelLockOnly(brainA, { lockDir: pgliteLockDirFor(brainA) });
    let connectPromise: Promise<void> | null = null;
    try {
      connectPromise = raceEngine.connect({ engine: 'pglite', database_path: dbPath });
      connectPromise.catch(() => {});

      await new Promise((r) => setTimeout(r, 75));

      unlinkSync(parentLink);
      symlinkSync(join(root, 'now-missing-parent'), parentLink);
      await releaseLock(heldLock);

      let err: { reason?: string; message?: string } | undefined;
      try {
        await connectPromise;
        throw new Error('connect unexpectedly succeeded on a dangling ancestor symlink');
      } catch (e) {
        err = e as { reason?: string; message?: string };
      }

      expect(err?.reason).toBe('invalid_path');
      expect(err?.message).toMatch(/changed while waiting for its lock/i);
      const reacquired = await acquireKernelLockOnly(brainA, { lockDir: pgliteLockDirFor(brainA), timeoutMs: 500 });
      await releaseLock(reacquired);
    } finally {
      if (heldLock.acquired) await releaseLock(heldLock);
      await raceEngine.disconnect().catch(() => {});
    }
  }, 30_000);

  test('reconnect keeps PGLite pinned to the locked canonical directory when opened via an ancestor symlink', async () => {
    const root = mktmp('gbrain-reconnect-pin-');
    const parentA = join(root, 'parent-a');
    const parentB = join(root, 'parent-b');
    const brainA = join(parentA, 'brain');
    const brainB = join(parentB, 'brain');
    mkdirSync(brainA, { recursive: true });
    mkdirSync(brainB, { recursive: true });

    const parentLink = join(root, 'parent-link');
    symlinkSync(parentA, parentLink);
    const dbPath = join(parentLink, 'brain');
    const realBrainA = realpathSync(brainA);

    const reopenEvents: boolean[] = [];
    const unsubscribe = registerPgliteReopen(ancestorEngine, (sameDatastore) => { reopenEvents.push(sameDatastore); });
    try {
      await ancestorEngine.connect({ engine: 'pglite', database_path: dbPath });
      expect((ancestorEngine as unknown as { _db: { dataDir?: string } })._db.dataDir).toBe(realBrainA);
      expect(openedPgliteDatastore(ancestorEngine)).toBe(realBrainA);

      // Idempotent connect() through the symlinked ancestor must succeed against the pinned canonical path.
      await expect(ancestorEngine.connect({ engine: 'pglite', database_path: dbPath })).resolves.toBeUndefined();

      // Repoint parentLink to parentB after initial open: idempotent connect to repointed path must reject,
      // while reconnect() stays pinned to realBrainA with sameDatastore=true.
      unlinkSync(parentLink);
      symlinkSync(parentB, parentLink);
      await expect(ancestorEngine.connect({ engine: 'pglite', database_path: dbPath })).rejects.toThrow(/another datastore/i);

      await ancestorEngine.reconnect();
      expect((ancestorEngine as unknown as { _db: { dataDir?: string } })._db.dataDir).toBe(realBrainA);
      expect(openedPgliteDatastore(ancestorEngine)).toBe(realBrainA);
      // First open on the reused engine fires sameDatastore=false; reconnect() fires sameDatastore=true.
      expect(reopenEvents).toEqual([false, true]);
      expect(existsSync(join(brainB, 'PG_VERSION'))).toBe(false);
    } finally {
      unsubscribe();
      await ancestorEngine.disconnect().catch(() => {});
    }
  }, 60_000);

  test('repair-failed marker handles trailing slashes, symlinked ancestors, and post-lock appearance', async () => {
    const root = mktmp('gbrain-repair-marker-');
    const realParent = join(root, 'real');
    const brainDir = join(realParent, 'brain');
    mkdirSync(brainDir, { recursive: true });
    const linkParent = join(root, 'link');
    symlinkSync(realParent, linkParent);
    const linkBrain = join(linkParent, 'brain');

    writeRepairFailedMarker(brainDir, { ts: 123, repair: 'failed-restored' });
    expect(readRepairFailedMarker(`${brainDir}/`)?.repair).toBe('failed-restored');
    expect(readRepairFailedMarker(`${linkBrain}/`)?.repair).toBe('failed-restored');
    clearRepairFailedMarker(linkBrain);
    expect(readRepairFailedMarker(brainDir)).toBeNull();

    // Post-lock race: marker appears while acquireLock() waits.
    const heldLock = await acquireKernelLockOnly(brainDir, { lockDir: pgliteLockDirFor(brainDir) });
    let connectPromise: Promise<void> | null = null;
    try {
      connectPromise = raceEngine.connect({ engine: 'pglite', database_path: `${linkBrain}/` });
      connectPromise.catch(() => {});
      await new Promise((r) => setTimeout(r, 75));
      writeRepairFailedMarker(brainDir, { ts: 456, repair: 'failed-restored' });
      await releaseLock(heldLock);

      let refusalErr: { message?: string; fix?: { argv?: string[] } } | undefined;
      try {
        await connectPromise;
        throw new Error('connect unexpectedly succeeded despite post-lock repair-failed marker');
      } catch (e) {
        refusalErr = e as { message?: string; fix?: { argv?: string[] } };
      }
      expect(refusalErr?.message).toMatch(/damaged PGLite brain|needs the user's approval/i);
      // Lock was released BEFORE constructing repairFailedRefusal, so plan_hash matches unlocked diagnosis.
      const unlockedRefusal = repairFailedRefusal(realpathSync(brainDir), { ts: 456, repair: 'failed-restored' }) as unknown as { fix?: { argv?: string[] } };
      expect(refusalErr?.fix?.argv).toEqual(unlockedRefusal.fix?.argv);
      expect(existsSync(join(brainDir, 'PG_VERSION'))).toBe(false);
      const reacquired = await acquireKernelLockOnly(brainDir, { lockDir: pgliteLockDirFor(brainDir), timeoutMs: 500 });
      await releaseLock(reacquired);
    } finally {
      if (heldLock.acquired) await releaseLock(heldLock);
      clearRepairFailedMarker(brainDir);
      await raceEngine.disconnect().catch(() => {});
    }
  }, 30_000);

  test('samePgliteDatastorePath matches nonexistent datastores across symlinked ancestors and leaf symlink connect fails closed without opening PGLite', async () => {
    const root = mktmp('gbrain-path-helpers-');
    const realParent = join(root, 'real');
    mkdirSync(realParent);
    const linkParent = join(root, 'link');
    symlinkSync(realParent, linkParent);

    expect(samePgliteDatastorePath(join(linkParent, 'new.pglite'), join(realParent, 'new.pglite'))).toBe(true);
    expect(samePgliteDatastorePath(join(linkParent, 'new.pglite'), join(realParent, 'other.pglite'))).toBe(false);

    const lockedTarget = join(realParent, 'locked-brain');
    mkdirSync(lockedTarget);
    const leaf = join(root, 'leaf-brain');
    symlinkSync(lockedTarget, leaf);

    try {
      await expect(raceEngine.connect({ engine: 'pglite', database_path: leaf })).rejects.toThrow('ErrnoError (errno 20)');
      // Subsequent reconnect() must keep failing closed on the leaf symlink rather than opening canonicalDir.
      await expect(raceEngine.reconnect()).rejects.toThrow('ErrnoError (errno 20)');
      expect(existsSync(join(lockedTarget, 'PG_VERSION'))).toBe(false);
      const reacquired = await acquireKernelLockOnly(lockedTarget, { lockDir: pgliteLockDirFor(lockedTarget), timeoutMs: 500 });
      await releaseLock(reacquired);
    } finally {
      await raceEngine.disconnect().catch(() => {});
    }
  }, 30_000);

  test('resolveLockedPgliteOpenDir detects swapping a real ancestor directory to a symlink during lock wait', () => {
    const root = realpathSync(mktmp('gbrain-real-ancestor-swap-'));
    const realParent = join(root, 'parent');
    const brainDir = join(realParent, 'brain');
    mkdirSync(brainDir, { recursive: true });
    const otherParent = join(root, 'other');
    const otherBrain = join(otherParent, 'brain');
    mkdirSync(otherBrain, { recursive: true });

    // Pre-wait lockDir captured when realParent was a real directory (no symlinks).
    const lockDir = pgliteLockDirFor(brainDir);

    // Swap the real ancestor directory for a symlink pointing to otherParent.
    renameSync(realParent, join(root, 'parent-moved'));
    symlinkSync(otherParent, realParent);

    let err: { reason?: string; message?: string } | undefined;
    try {
      resolveLockedPgliteOpenDir(brainDir, lockDir);
    } catch (e) {
      err = e as { reason?: string; message?: string };
    }
    expect(err?.reason).toBe('invalid_path');
    expect(err?.message).toMatch(/changed while waiting for its lock/i);
  });

  test('readRepairFailedMarker and clearRepairFailedMarker preserve pre-existing trailing-slash markers written inside dataDir', () => {
    const brainDir = mktmp('gbrain-legacy-slash-marker-');
    const trailingPath = `${brainDir}/`;
    const legacyMarkerPath = `${trailingPath}.repair-failed.json`;
    writeFileSync(legacyMarkerPath, JSON.stringify({ ts: 789, repair: 'failed-restored' }));

    expect(readRepairFailedMarker(trailingPath)?.repair).toBe('failed-restored');
    clearRepairFailedMarker(trailingPath);
    expect(existsSync(legacyMarkerPath)).toBe(false);
    expect(readRepairFailedMarker(trailingPath)).toBeNull();
  });
});
