/**
 * #13387: when automatic repair of a PGLite brain fails, gbrain records it in the brain's own folder and refuses to open that
 * brain. A backup the user puts in its place, or a new brain created there, is another folder: it opens, it starts without the
 * damaged brain's repair attempts, and a repair of it takes its own backup. The damaged folder stays refused wherever it goes.
 *
 * Real brains opened through PGLiteEngine.connect, as every command does. Unless a test damages a WAL, the failed repair is
 * stood in for by the mark it leaves. Synthetic data only.
 * Which old backups the cleanup keeps is in part 2.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordRepairAttempt, repairFailedMarkerPath, writeRepairFailedMarker } from '../src/core/pglite-repair.ts';
import { acquireKernelLockOnly, pgliteLockDirFor, releaseLock } from '../src/core/pglite-lock.ts';
import { FAILED, aside, asOlderVersion, attemptsFile, brain, create, home, newBrainWithBackup, notes, putDamagedBack, removeHome, repair, restoreBackup, siblingMark, tearWal, wal } from './helpers/failed-repair-brain.ts';

const REFUSED = { code: 'confirmation_required', reason: 'pglite_repair_failed' };

describe('the mark of a failed repair is about one folder (#13387)', () => {
  beforeEach(newBrainWithBackup, 60_000);
  afterEach(removeHome);

  test('a backup put in place of the damaged folder opens, and the damaged folder is refused again when put back', async () => {
    writeRepairFailedMarker(brain, FAILED);
    await expect(notes()).rejects.toMatchObject(REFUSED);
    restoreBackup();
    expect(await notes()).toEqual([{ body: 'from the backup' }]);
    putDamagedBack();
    await expect(notes()).rejects.toMatchObject(REFUSED);
  }, 60_000);

  test('a copy of the damaged folder is refused, at its old path and at another one', async () => {
    writeRepairFailedMarker(brain, FAILED);
    cpSync(brain, aside, { recursive: true });
    await expect(notes(aside)).rejects.toMatchObject(REFUSED);
    rmSync(brain, { recursive: true });
    cpSync(aside, brain, { recursive: true });
    await expect(notes()).rejects.toMatchObject(REFUSED);
  }, 60_000);

  for (const [name, mark] of [['this version', () => writeRepairFailedMarker(brain, FAILED)], ['an older version', () => siblingMark()]] as const) {
    test(`with the damaged folder moved away, a new brain is created and opens again; put back, the damaged one is refused (mark from ${name})`, async () => {
      mark();
      renameSync(brain, aside);
      await create('new');
      expect(await notes()).toEqual([{ body: 'new' }]);
      putDamagedBack();
      await expect(notes()).rejects.toMatchObject(REFUSED);
    }, 60_000);
  }

  test('a mark from an older version, or one that cannot be read, refuses whatever folder is there', async () => {
    for (const text of [JSON.stringify(FAILED), '{not json', 'null']) {
      siblingMark(brain, text);
      await expect(notes()).rejects.toMatchObject(REFUSED);
    }
    restoreBackup();
    await expect(notes()).rejects.toMatchObject(REFUSED);
  }, 60_000);

  test('a path that only looks absent does not remove an older mark: a missing part before "..", or a link whose disk is not connected', async () => {
    siblingMark();
    await expect(notes(`${home}/missing/../brain.pglite`)).rejects.toMatchObject(REFUSED);

    const link = join(home, 'link.pglite');
    symlinkSync(brain, link);
    for (const text of [JSON.stringify(FAILED), '{not json']) {
      rmSync(repairFailedMarkerPath(brain), { force: true });
      siblingMark(link, text);
      renameSync(brain, aside);
      await expect(notes(link)).rejects.toMatchObject(REFUSED);
      putDamagedBack();
      await expect(notes(link)).rejects.toMatchObject(REFUSED);
    }
  }, 60_000);

  test('the damaged folder put back while a new brain waits for the lock is refused', async () => {
    siblingMark();
    renameSync(brain, aside);
    const held = await acquireKernelLockOnly(brain, { lockDir: pgliteLockDirFor(brain) });
    const opening = notes().then(() => 'opened', error => error);
    try {
      await Bun.sleep(300);
      putDamagedBack();
    } finally { await releaseLock(held); }
    expect(await opening).toMatchObject(REFUSED);
    await expect(notes()).rejects.toMatchObject(REFUSED);
  }, 60_000);

  test('a backup with a torn WAL is repaired by itself despite the damaged brain\'s recent attempt, and both failures are remembered', async () => {
    recordRepairAttempt(brain, 'failed', null);
    writeRepairFailedMarker(brain, FAILED);
    restoreBackup();
    tearWal();
    expect(await notes()).toEqual([{ body: 'from the backup' }]);

    writeRepairFailedMarker(brain, { ...FAILED, repair: 'about the backup' });
    await expect(notes()).rejects.toMatchObject(REFUSED);
    putDamagedBack();
    await expect(notes()).rejects.toMatchObject(REFUSED);
  }, 60_000);

  for (const version of ['this version', 'an older version'] as const) {
    test(`a repair of the restored backup keeps its WAL and leaves the damaged brain's backup alone (damaged brain repaired by ${version})`, async () => {
      tearWal();
      const damaged = await repair();
      const damagedWal = wal(damaged.backup_path);
      if (version === 'an older version') asOlderVersion(damaged.backup_path);
      restoreBackup();
      tearWal();
      truncateSync(join(brain, 'pg_wal', Object.keys(wal(brain))[0]!), 2048);
      const restoredWal = wal(brain);

      const restored = await repair();
      expect(restored.backed_up).toContain('pg_wal/');
      expect(restored.backup_path).not.toBe(damaged.backup_path);
      expect(wal(restored.backup_path)).toEqual(restoredWal);
      expect(wal(damaged.backup_path)).toEqual(damagedWal);
      expect(await notes()).toEqual([{ body: 'from the backup' }]);
      expect(wal(damaged.backup_path)).toEqual(damagedWal);
    }, 60_000);
  }

  test('a repair keeps the WAL written since the last repair, also when an older version opened the brain in between', async () => {
    tearWal();
    const first = await repair();
    const attempts = readFileSync(attemptsFile());
    await notes();
    writeFileSync(attemptsFile(), attempts); // an older version closes the episode in its own file only
    tearWal();
    truncateSync(join(brain, 'pg_wal', Object.keys(wal(brain))[0]!), 2048);
    const newer = wal(brain);
    const second = await repair();
    expect(second.backup_path).not.toBe(first.backup_path);
    expect(wal(second.backup_path)).toEqual(newer);
  }, 60_000);

  test('a folder that cannot be written gets the mark beside it', () => {
    chmodSync(brain, 0o555);
    try {
      writeRepairFailedMarker(brain, FAILED);
      expect(existsSync(join(brain, '.repair-failed.json'))).toBe(process.getuid?.() === 0);
      expect(existsSync(repairFailedMarkerPath(brain))).toBe(process.getuid?.() !== 0);
    } finally { chmodSync(brain, 0o755); }
  });
});
