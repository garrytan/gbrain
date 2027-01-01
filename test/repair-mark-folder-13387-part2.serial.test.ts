/** Part 2 of repair-mark-folder-13387.serial.test.ts: cleaning up old repair backups never removes the damaged brain's. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { listRepairBackups } from '../src/core/pglite-repair.ts';
import { aside, asOlderVersion, attemptsFile, brain, home, newBrainWithBackup, notes, olderAttemptsFile, openWithoutCooldown, removeHome, repair, restoreBackup, tearWal, wal } from './helpers/failed-repair-brain.ts';

describe('the mark of a failed repair is about one folder (#13387), part 2', () => {
  beforeEach(newBrainWithBackup, 60_000);
  afterEach(removeHome);

  /** Four later repairs of the folder now at the path, each followed by an open: more than the number of old backups kept. */
  const repairFourTimes = async () => {
    for (let i = 0; i < 4; i++) { tearWal(); await openWithoutCooldown(); }
  };
  const cases: Array<[string, () => Promise<{ backup_path: string }>]> = [
    ['repaired by this version', () => repair()],
    ['repaired by this version with a relative path', async () => {
      const cwd = process.cwd();
      process.chdir(home);
      try { return { backup_path: join(home, (await repair('./brain.pglite')).backup_path.split('/').at(-1)!) }; } finally { process.chdir(cwd); }
    }],
    ['repaired by an older version', async () => { const done = await repair(); asOlderVersion(done.backup_path); return done; }],
    ['repaired by an older version with a relative path', async () => {
      const done = await repair();
      asOlderVersion(done.backup_path);
      writeFileSync(olderAttemptsFile(), readFileSync(olderAttemptsFile(), 'utf8').replaceAll(home, '.'));
      return done;
    }],
    ['repaired by an older version through a linked parent folder', async () => {
      const done = await repair();
      asOlderVersion(done.backup_path);
      symlinkSync(home, `${home}-link`);
      writeFileSync(olderAttemptsFile(), readFileSync(olderAttemptsFile(), 'utf8').replaceAll(home, `${home}-link`));
      return done;
    }],
  ];
  for (const [name, repaired] of cases) {
    test(`cleaning up old repair backups keeps the damaged brain's (${name})`, async () => {
      tearWal();
      const damaged = await repaired();
      const damagedWal = wal(damaged.backup_path);
      try {
        restoreBackup();
        await openWithoutCooldown();
        await repairFourTimes();
        expect(wal(damaged.backup_path)).toEqual(damagedWal);
        expect(listRepairBackups(brain).length).toBe(4); // the newest three and the damaged brain's
      } finally { rmSync(`${home}-link`, { force: true }); }
    }, 90_000);
  }

  test('a brain moved here from another folder does not release a backup that only has the same name as its own', async () => {
    tearWal();
    const damaged = await repair();
    const other = join(home, 'other');
    mkdirSync(other);
    cpSync(brain, join(other, 'brain.pglite'), { recursive: true });
    cpSync(damaged.backup_path, join(other, basename(damaged.backup_path)), { recursive: true });
    const attempts = join(other, 'brain.pglite', '.wal-repair-attempt.json');
    writeFileSync(attempts, readFileSync(attempts, 'utf8').replaceAll(home, other));

    renameSync(brain, aside);
    renameSync(join(other, 'brain.pglite'), brain);
    await notes();
    expect(existsSync(join(damaged.backup_path, '.unresolved'))).toBe(true);
    await repairFourTimes();
    expect(existsSync(join(damaged.backup_path, 'pg_wal'))).toBe(true);
  }, 90_000);

  test('the restored folder\'s own repair history does not hide an older version\'s unresolved backup from the cleanup', async () => {
    tearWal();
    await notes();
    const history = readFileSync(attemptsFile());
    rmSync(attemptsFile());
    tearWal();
    const damaged = await repair();
    asOlderVersion(damaged.backup_path);
    restoreBackup();
    writeFileSync(attemptsFile(), history);
    await repairFourTimes();
    expect(existsSync(join(damaged.backup_path, 'pg_wal'))).toBe(true);
  }, 90_000);
});
