/**
 * #13537: a persistent PGLite brain puts every confirmed commit on the disk. A real power cut needs a virtual disk, so
 * these pin what decides it: the sync settings Postgres runs with, a sync that reaches the operating system before the
 * commit returns, a disk error that is never reported as a save, and a brain that opens again with the lock file a cut leaves.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as checkpoint from '../src/core/import-checkpoint.ts';
import { runImport } from '../src/commands/import.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { preparePgliteDirAfterPowerCut, syncCommits, syncFd, withCommitsSyncedTogether } from '../src/core/pglite-durability.ts';

/** A Mac syncs the write-ahead log through fcntl, which a spy on fsyncSync does not see. */
const onMac = process.platform === 'darwin';
const dirs: string[] = [];
const newDir = () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-power-cut-')); dirs.push(dir); return join(dir, 'brain.pglite'); };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function open(dir?: string): Promise<PGLiteEngine> {
  const engine = new PGLiteEngine();
  await engine.connect(dir ? { engine: 'pglite', database_path: dir } : { engine: 'pglite' });
  return engine;
}
const setting = async (engine: PGLiteEngine, name: string) => (await engine.executeRaw<{ v: string }>(`SELECT current_setting('${name}') AS v`))[0]!.v;

describe('a brain on disk', () => {
  test('runs with fsync on and a wal_sync_method that does something, in memory it keeps the PGLite defaults', async () => {
    const disk = await open(newDir());
    try {
      expect(await setting(disk, 'fsync')).toBe('on');
      expect(await setting(disk, 'wal_sync_method')).toBe('fsync');
      expect(await setting(disk, 'synchronous_commit')).toBe('on');
    } finally { await disk.disconnect(); }
    const memory = await open();
    try { expect(await setting(memory, 'fsync')).toBe('off'); } finally { await memory.disconnect(); }
  }, 60_000);

  test('syncs the write-ahead log before a commit returns, and a read syncs nothing', async () => {
    const engine = await open(newDir());
    const synced: string[] = [];
    const real = fs.fsyncSync;
    try {
      await engine.executeRaw('CREATE TABLE cut_probe (n int)');
      const spy = spyOn(fs, 'fsyncSync').mockImplementation(fd => { synced.push(process.platform === 'linux' ? fs.readlinkSync(`/proc/self/fd/${fd}`) : ''); real(fd); });
      try {
        await engine.executeRaw('SELECT count(*) FROM cut_probe');
        expect(synced).toEqual([]);
        await engine.executeRaw('INSERT INTO cut_probe VALUES (1)');
        if (process.platform === 'linux') expect(synced.some(path => path.includes('/pg_wal/'))).toBe(true);
      } finally { spy.mockRestore(); }
    } finally { await engine.disconnect(); }
  }, 60_000);

  test.skipIf(onMac)('a filesystem that cannot sync works as before', async () => {
    const engine = await open(newDir());
    const spy = spyOn(fs, 'fsyncSync').mockImplementation(() => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); });
    try {
      await engine.executeRaw('CREATE TABLE cut_probe (n int)');
      expect(spy).toHaveBeenCalled();
    } finally { spy.mockRestore(); await engine.disconnect(); }
  }, 60_000);

  test.skipIf(onMac)('a disk that fails to sync stops the process before the save is confirmed, and the brain opens again', async () => {
    const dir = newDir();
    const script = `
      import * as fs from 'node:fs'; import { spyOn } from 'bun:test'; import { PGLiteEngine } from ${JSON.stringify(join(import.meta.dir, '../src/core/pglite-engine.ts'))};
      const engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite', database_path: ${JSON.stringify(dir)} });
      await engine.executeRaw('CREATE TABLE cut_probe (n int)'); await engine.executeRaw('INSERT INTO cut_probe VALUES (1)');
      spyOn(fs, 'fsyncSync').mockImplementation(() => { throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); });
      await engine.transaction(async tx => { await tx.executeRaw('INSERT INTO cut_probe VALUES (2)'); });
      console.log('CONFIRMED');`;
    const file = join(dir, '..', 'failing-disk.ts');
    writeFileSync(file, script);
    const run = Bun.spawnSync([process.execPath, file], { timeout: 45_000, stdout: 'pipe', stderr: 'pipe' });
    expect(run.exitCode).toBe(1);
    expect(run.stdout.toString()).not.toContain('CONFIRMED');
    expect(run.stderr.toString()).toContain('The save in progress is not confirmed');
    const after = await open(dir);
    try { expect((await after.executeRaw<{ n: number }>('SELECT n FROM cut_probe ORDER BY n'))[0]).toEqual({ n: 1 }); }
    finally { await after.disconnect(); }
  }, 90_000);

  test.if(onMac)('a Mac uses its full sync for the write-ahead log and pg_control, and the plain one for the rest', () => {
    const dir = newDir();
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(join(dir, 'file'), 'w');
    const spy = spyOn(fs, 'fsyncSync');
    try {
      syncFd(fd, join(dir, 'pg_wal/000000010000000000000001'));
      syncFd(fd, join(dir, 'global/pg_control'));
      expect(spy).not.toHaveBeenCalled();
      syncFd(fd, join(dir, 'base/1/1259'));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); fs.closeSync(fd); }
  });
});

describe('an import, which confirms all its pages at once', () => {
  const unsynced = async (engine: PGLiteEngine) => (await engine.executeRaw<{ v: boolean }>('SELECT pg_current_wal_insert_lsn() > pg_current_wal_flush_lsn() AS v'))[0]!.v;

  test('commits stop waiting one by one, syncCommits puts them all on the disk, and afterwards every commit waits again', async () => {
    const engine = await open(newDir());
    try {
      await engine.executeRaw('CREATE TABLE cut_probe (n int)');
      await withCommitsSyncedTogether(engine, async () => {
        await engine.executeRaw('INSERT INTO cut_probe VALUES (1)');
        expect(await unsynced(engine)).toBe(true);
        await syncCommits(engine);
        expect(await unsynced(engine)).toBe(false);
        await engine.executeRaw('INSERT INTO cut_probe VALUES (2)');
      });
      expect(await unsynced(engine)).toBe(false);
      await engine.executeRaw('INSERT INTO cut_probe VALUES (3)');
      expect(await unsynced(engine)).toBe(false);
      await expect(withCommitsSyncedTogether(engine, async () => {
        await engine.executeRaw('INSERT INTO cut_probe VALUES (4)');
        throw new Error('stopped');
      })).rejects.toThrow('stopped');
      expect(await unsynced(engine)).toBe(false);
      expect(await setting(engine, 'synchronous_commit')).toBe('on');
    } finally { await engine.disconnect(); }
  }, 60_000);

  test('syncs before the resume file names pages as done and before it reports them', async () => {
    const dir = newDir();
    const notes = join(dir, '..', 'notes');
    mkdirSync(notes, { recursive: true });
    for (let i = 0; i < 100; i++) writeFileSync(join(notes, `note-${i}.md`), `# Note ${i}\n\nSynthetic body ${i}.\n`);
    const engine = await open(dir);
    await engine.initSchema();
    const events: string[] = [];
    const { transaction, executeRaw } = PGLiteEngine.prototype;
    const spies = [
      spyOn(engine, 'transaction').mockImplementation(async function (this: PGLiteEngine, run) { const result = await transaction.call(this, run); events.push('commit'); return result as never; }),
      spyOn(engine, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, sql, params, opts) { const rows = await executeRaw.call(this, sql, params, opts); if (sql.includes('pg_logical_emit_message')) events.push('synced'); return rows as never; }),
      spyOn(checkpoint, 'saveCheckpoint').mockImplementation(() => { events.push('resume file'); }),
      spyOn(console, 'log').mockImplementation(line => { if (String(line).includes('Import complete')) events.push('report'); }),
      spyOn(console, 'error').mockImplementation(() => {}),
    ];
    try { await withCommitsSyncedTogether(engine, () => runImport(engine, [notes, '--no-embed'])); }
    finally { for (const spy of spies) spy.mockRestore(); await engine.disconnect(); }
    for (const said of ['resume file', 'report']) {
      expect(events).toContain(said);
      expect(events[events.indexOf(said) - 1]).toBe('synced');
    }
  }, 90_000);
});

describe('a brain that was cut off', () => {
  test('opens with the empty postmaster.pid a power cut leaves, keeps its rows and says what it did', async () => {
    const dir = newDir();
    const before = await open(dir);
    await before.executeRaw('CREATE TABLE cut_probe (n int)');
    await before.executeRaw('INSERT INTO cut_probe VALUES (7)');
    await before.disconnect();
    writeFileSync(join(dir, 'postmaster.pid'), '');
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const after = await open(dir);
      try { expect(await after.executeRaw<{ n: number }>('SELECT n FROM cut_probe')).toEqual([{ n: 7 }]); }
      finally { await after.disconnect(); }
      const said = warn.mock.calls.map(call => call.join(' ')).join('\n');
      expect(said).toContain('removed the empty lock file');
      expect(said).toContain('Saves from just before the cut may be missing');
      expect(said).toContain('gbrain import <folder>');
      expect(said).toContain('only in the database cannot be brought back');
    } finally { warn.mockRestore(); }
  }, 60_000);

  test('leaves a postmaster.pid that names a process alone', () => {
    const dir = newDir();
    fs.mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'postmaster.pid'), '42\n');
    preparePgliteDirAfterPowerCut(dir);
    expect(existsSync(join(dir, 'postmaster.pid'))).toBe(true);
  });
});
