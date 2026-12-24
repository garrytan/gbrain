/**
 * #13387: when automatic repair of a PGLite brain fails, gbrain records it in the brain's own folder and refuses to open that
 * brain. A backup the user puts in its place, or a new brain created there, is another folder: it opens, it starts without the
 * damaged brain's repair attempts, and a repair of it takes its own backup. The damaged folder stays refused wherever it goes.
 *
 * Real brains opened through PGLiteEngine.connect, as every command does. Unless a test damages a WAL, the failed repair is
 * stood in for by the mark it leaves. Synthetic data only.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { runPgliteRepair } from '../src/commands/pglite-repair.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { walRepairPlan } from '../src/core/pglite-repair-consent.ts';
import { inspectPgliteDataDir, listRepairBackups, recordRepairAttempt, repairFailedMarkerPath, writeRepairFailedMarker } from '../src/core/pglite-repair.ts';
import { acquireKernelLockOnly, pgliteLockDirFor, releaseLock } from '../src/core/pglite-lock.ts';
import { withEnv } from './helpers/with-env.ts';

const REFUSED = { code: 'confirmation_required', reason: 'pglite_repair_failed' };
const FAILED = { ts: 1, repair: 'failed-restored' };

describe('the mark of a failed repair is about one folder (#13387)', () => {
  let home: string, brain: string, backup: string, aside: string;

  const open = (run: (engine: PGLiteEngine) => Promise<unknown>, path = brain) => withEnv({ GBRAIN_HOME: home }, async () => {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: path });
    try { return await run(engine); } finally { await engine.disconnect(); }
  });
  const notes = (path?: string) => open(engine => engine.executeRaw('SELECT body FROM example_notes'), path);
  const create = (body: string) => open(async engine => {
    await engine.executeRaw('CREATE TABLE example_notes (body text)');
    await engine.executeRaw('INSERT INTO example_notes VALUES ($1)', [body]);
  });
  const siblingMark = (path = brain, text = JSON.stringify(FAILED)) => writeFileSync(repairFailedMarkerPath(path), text);
  /** The damaged folder is moved away and the backup is put in its place. */
  const restoreBackup = () => { renameSync(brain, aside); cpSync(backup, brain, { recursive: true }); };
  const putDamagedBack = () => { rmSync(brain, { recursive: true, force: true }); renameSync(aside, brain); };
  const tearWal = () => {
    for (const name of readdirSync(join(brain, 'pg_wal')).filter(n => /^[0-9A-F]{24}$/.test(n))) truncateSync(join(brain, 'pg_wal', name), 1024);
  };
  const wal = (dir: string) => Object.fromEntries(readdirSync(join(dir, 'pg_wal')).filter(n => /^[0-9A-F]{24}$/.test(n)).sort()
    .map(n => [n, Bun.hash(readFileSync(join(dir, 'pg_wal', n))).toString()]));
  /** `gbrain pglite-repair`, approved by the user. */
  const repair = (path = brain) => withEnv({ GBRAIN_HOME: home }, async () => {
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const hash = walRepairPlan(path, inspectPgliteDataDir(path)).plan_hash;
      expect(await runPgliteRepair(['--path', path, '--yes', '--expect', hash, '--json'])).toBe(0);
    } finally { log.mockRestore(); }
    return JSON.parse(lines.join('\n')) as { backup_path: string; backed_up: string[] };
  });

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13387-')));
    [brain, backup, aside] = ['brain.pglite', 'backup', 'aside'].map(name => join(home, name)) as [string, string, string];
    await create('from the backup');
    cpSync(brain, backup, { recursive: true });
  }, 60_000);
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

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

  const attemptsFile = () => join(brain, '.wal-repair-attempt.json');
  const olderAttemptsFile = () => `${brain}.wal-repair-attempt.json`;
  const openWithoutCooldown = (path?: string) => withEnv({ GBRAIN_PGLITE_WAL_REPAIR_COOLDOWN_SECONDS: '0' }, () => notes(path));
  /** What an older version leaves after a repair: its attempts file beside the folder, and no `.unresolved` in the backup. */
  const asOlderVersion = (backupPath: string) => {
    renameSync(attemptsFile(), olderAttemptsFile());
    rmSync(join(backupPath, '.unresolved'));
  };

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

  test('a folder that cannot be written gets the mark beside it', () => {
    chmodSync(brain, 0o555);
    try {
      writeRepairFailedMarker(brain, FAILED);
      expect(existsSync(join(brain, '.repair-failed.json'))).toBe(process.getuid?.() === 0);
      expect(existsSync(repairFailedMarkerPath(brain))).toBe(process.getuid?.() !== 0);
    } finally { chmodSync(brain, 0o755); }
  });
});
