/**
 * #13537: a persistent PGLite brain puts every confirmed commit on the disk. A real power cut needs a virtual disk, so
 * these pin what decides it: the sync settings Postgres runs with, a sync that reaches the operating system before the
 * commit returns, a disk error that is never reported as a save, and a brain that opens again with the lock file a cut leaves.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import * as checkpoint from '../src/core/import-checkpoint.ts';
import { run as runImportCommand } from '../src/cli/commands/import.ts';
import { runImport } from '../src/commands/import.ts';
import { getEmbeddedPgliteOptions } from '../src/core/pglite-embedded-assets.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { repairPgliteWal } from '../src/core/pglite-repair.ts';
import { preparePgliteDirAfterPowerCut, syncCommits, syncFd, withCommitsSyncedTogether } from '../src/core/pglite-durability.ts';

/** A Mac syncs the write-ahead log through fcntl, which a spy on fsyncSync does not see. */
const onMac = process.platform === 'darwin';
const onLinux = process.platform === 'linux';
const dirs: string[] = [];
const newDir = () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-power-cut-')); dirs.push(dir); return join(dir, 'brain.pglite'); };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function open(dir?: string): Promise<PGLiteEngine> {
  const engine = new PGLiteEngine();
  await engine.connect(dir ? { engine: 'pglite', database_path: dir } : { engine: 'pglite' });
  return engine;
}
/** Every path synced while `run` runs (Linux names an open file under /proc). */
async function syncedPaths(run: () => Promise<unknown>): Promise<string[]> {
  const paths: string[] = [];
  const real = fs.fsyncSync;
  const spy = spyOn(fs, 'fsyncSync').mockImplementation(fd => { paths.push(fs.readlinkSync(`/proc/self/fd/${fd}`)); real(fd); });
  try { await run(); } finally { spy.mockRestore(); }
  return paths;
}
function runScript(dir: string, body: string) {
  const file = join(dir, '..', 'script.ts');
  const from = (path: string) => JSON.stringify(join(import.meta.dir, '../src', path));
  writeFileSync(file, `import * as fs from 'node:fs'; import { spyOn } from 'bun:test'; import { PGLiteEngine } from ${from('core/pglite-engine.ts')}; import { run as runImportCommand } from ${from('cli/commands/import.ts')};
    const engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite', database_path: ${JSON.stringify(dir)} });
    ${body}`);
  return Bun.spawnSync([process.execPath, file], { timeout: 60_000, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, HOME: join(dir, '..'), GBRAIN_HOME: join(dir, '..') } });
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
    const run = runScript(dir, `
      await engine.executeRaw('CREATE TABLE cut_probe (n int)'); await engine.executeRaw('INSERT INTO cut_probe VALUES (1)');
      spyOn(fs, 'fsyncSync').mockImplementation(() => { throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); });
      await engine.transaction(async tx => { await tx.executeRaw('INSERT INTO cut_probe VALUES (2)'); });
      console.log('CONFIRMED');`);
    expect(run.exitCode).toBe(1);
    expect(run.stdout.toString()).not.toContain('CONFIRMED');
    expect(run.stderr.toString()).toContain('The save in progress is not confirmed');
    const after = await open(dir);
    try { expect((await after.executeRaw<{ n: number }>('SELECT n FROM cut_probe ORDER BY n'))[0]).toEqual({ n: 1 }); }
    finally { await after.disconnect(); }
  }, 90_000);

  test.if(onLinux)('a new log segment whose name cannot be synced stops the process too', async () => {
    const dir = newDir();
    const run = runScript(dir, `
      await engine.executeRaw('CREATE TABLE cut_probe (n int)'); await engine.executeRaw('CHECKPOINT');
      const real = fs.fsyncSync;
      spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (fs.readlinkSync('/proc/self/fd/' + fd).endsWith('/pg_wal')) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); real(fd); });
      for (let n = 1; n <= 80; n++) { await engine.executeRaw('INSERT INTO cut_probe VALUES (' + n + ')'); console.log('CONFIRMED'); await engine.executeRaw('SELECT pg_switch_wal()'); }`);
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain('storage_error');
    const confirmed = run.stdout.toString().split('CONFIRMED').length - 1;
    expect(confirmed).toBeLessThan(80);
    const after = await open(dir);
    try { expect((await after.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM cut_probe'))[0]!.n).toBeGreaterThanOrEqual(confirmed); }
    finally { await after.disconnect(); }
  }, 120_000);

  test.if(onLinux)('a checkpoint that cannot sync a folder stops the process, and every earlier save is still there', async () => {
    const dir = newDir();
    const run = runScript(dir, `
      await engine.executeRaw('CREATE TABLE cut_probe (n int)'); await engine.executeRaw('INSERT INTO cut_probe VALUES (1)');
      const real = fs.fsyncSync;
      spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); real(fd); });
      try { await engine.executeRaw('CHECKPOINT'); } catch {}
      await engine.transaction(async tx => { await tx.executeRaw('INSERT INTO cut_probe VALUES (2)'); });
      console.log('CONFIRMED');`);
    expect(run.exitCode).toBe(1);
    expect(run.stdout.toString()).not.toContain('CONFIRMED');
    const after = await open(dir);
    try { expect(await after.executeRaw<{ n: number }>('SELECT n FROM cut_probe')).toEqual([{ n: 1 }]); }
    finally { await after.disconnect(); }
  }, 60_000);

  test('a full sync that fails is an error, one the drive does not know falls back to the plain sync, an interrupted one runs again', () => {
    const dir = newDir();
    mkdirSync(join(dir, 'pg_wal'), { recursive: true });
    const path = join(dir, 'pg_wal/000000010000000000000001');
    const fd = fs.openSync(path, 'w');
    const spy = spyOn(fs, 'fsyncSync');
    try {
      expect(() => syncFd(fd, path, () => 5)).toThrow('errno 5');
      expect(spy).not.toHaveBeenCalled();
      const answers = [4, 0];
      syncFd(fd, path, () => answers.shift()!);
      expect(answers).toEqual([]);
      expect(spy).not.toHaveBeenCalled();
      syncFd(fd, path, () => 45);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); fs.closeSync(fd); }
  });

  test.if(onLinux)('syncs every file an older release, a copy or a crash may have left unsynced, and none after its own clean close', async () => {
    const dir = newDir();
    const older = async (sql: string) => { const db = await PGlite.create({ dataDir: dir, ...(await getEmbeddedPgliteOptions()) }); await db.exec(sql); const { rows } = await db.query<{ p: string }>("SELECT pg_relation_filepath('new_notes') AS p"); await db.close(); return rows[0]!.p; };
    const table = await older('CREATE TABLE new_notes (n int); INSERT INTO new_notes VALUES (1); CHECKPOINT');
    const openAndClose = (at: string) => syncedPaths(async () => { const engine = await open(at); await engine.disconnect(); });
    const has = (paths: string[], at: string) => paths.includes(join(realpathSync(at), table));
    expect(has(await openAndClose(dir), dir)).toBe(true);
    expect(has(await openAndClose(dir), dir)).toBe(false);
    await older('INSERT INTO new_notes VALUES (2)');
    expect(has(await openAndClose(dir), dir)).toBe(true);
    const copy = `${dir}-copy`;
    cpSync(dir, copy, { recursive: true, preserveTimestamps: true });
    expect(has(await openAndClose(copy), copy)).toBe(true);
    expect(runScript(dir, 'process.exit(0);').exitCode).toBe(0);
    expect(has(await openAndClose(dir), dir)).toBe(true);
  }, 120_000);

  test.if(onLinux)('a first sync that did not finish is never taken for a finished one', async () => {
    const dir = newDir();
    const failsOnce = (fail: () => void) => { let failed = false; return () => { if (!failed) { failed = true; fail(); } }; };
    const eio = failsOnce(() => { throw Object.assign(new Error('EIO: i/o error, scandir'), { code: 'EIO', syscall: 'scandir' }); });
    const realReaddir = fs.readdirSync;
    const readdir = spyOn(fs, 'readdirSync').mockImplementation(((path: string, options: { withFileTypes?: boolean }) => {
      if (path === realpathSync(dir) && options?.withFileTypes) eio();
      return realReaddir(path, options as never);
    }) as never);
    try { await expect(open(dir)).rejects.toThrow('EIO'); } finally { readdir.mockRestore(); }
    const version = join(realpathSync(dir), 'PG_VERSION');
    const openAndClose = () => syncedPaths(async () => { const engine = await open(dir); await engine.disconnect(); });
    expect(await openAndClose()).toContain(version);
    expect(await openAndClose()).not.toContain(version);

    fs.rmSync(`${dir}.gbrain-synced`);
    const realSync = fs.fsyncSync;
    const refused = spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (fs.readlinkSync(`/proc/self/fd/${fd}`) === version) throw Object.assign(new Error('EPERM: fsync'), { code: 'EPERM', syscall: 'fsync' }); realSync(fd); });
    try { await expect(open(dir)).rejects.toMatchObject({ code: 'storage_error' }); } finally { refused.mockRestore(); }
    expect(existsSync(`${dir}.gbrain-synced`)).toBe(false);

    writeFileSync(join(dir, 'locked'), 'x', { mode: 0o000 });
    if (process.getuid!() === 0) return;
    expect(await openAndClose()).toContain(version);
    expect(await openAndClose()).not.toContain(version);
    fs.rmSync(`${dir}.gbrain-synced`);
    const control = join(dir, 'global', 'pg_filenode.map');
    fs.chmodSync(control, 0o000);
    try { await expect(open(dir)).rejects.toMatchObject({ code: 'storage_error' }); } finally { fs.chmodSync(control, 0o600); }
    expect(await openAndClose()).toContain(version);
  }, 60_000);

  test('a folder that cannot be read for a moment refuses the open and never resets the log, whatever the path says', async () => {
    const dir = join(dirname(newDir()), 'unreachable', 'brain.pglite');
    mkdirSync(dirname(dir));
    const cut = runScript(dir, `await engine.executeRaw('CREATE TABLE cut_probe (n int)'); await engine.executeRaw('INSERT INTO cut_probe VALUES (1)'); await engine.executeRaw('CHECKPOINT');
      await engine.executeRaw('INSERT INTO cut_probe VALUES (88)'); process.exit(0);`);
    expect(cut.exitCode).toBe(0);
    const base = join(realpathSync(dir), 'base');
    const realReaddir = fs.readdirSync;
    let failed = 0;
    const readdir = spyOn(fs, 'readdirSync').mockImplementation(((path: string, options: { withFileTypes?: boolean }) => {
      if (path === base && options?.withFileTypes && failed++ === 0) throw Object.assign(new Error(`EACCES: permission denied, scandir '${base}'`), { code: 'EACCES', syscall: 'scandir' });
      return realReaddir(path, options as never);
    }) as never);
    const opened = await open(dir).then(engine => ({ engine }), error => ({ error })) as { engine?: PGLiteEngine; error?: unknown };
    readdir.mockRestore();
    const engine = opened.engine ?? await open(dir);
    try { expect(await engine.executeRaw<{ n: number }>('SELECT n FROM cut_probe ORDER BY n')).toEqual([{ n: 1 }, { n: 88 }]); } finally { await engine.disconnect(); }
    expect(failed).toBeGreaterThan(0);
    expect(opened.error).toMatchObject({ code: 'storage_error' });
    expect(fs.readdirSync(dirname(dir)).filter(name => /repair/.test(name))).toEqual([]);
  }, 60_000);

  test('a brain at the root of a mounted disk opens although only root may read its lost+found', async () => {
    const dir = newDir();
    const lostAndFound = join(dir, 'lost+found');
    mkdirSync(lostAndFound, { recursive: true });
    fs.chmodSync(lostAndFound, 0o000);
    try {
      await (await open(dir)).disconnect();
      rmSync(`${dir}.gbrain-synced`);
      await (await open(dir)).disconnect();
    } finally { fs.chmodSync(lostAndFound, 0o700); }
  }, 60_000);

  test('leaves a file named like the marker alone when gbrain did not write it', async () => {
    const dir = newDir();
    await (await open(dir)).disconnect();
    const marker = `${dir}.gbrain-synced`;
    expect(fs.readFileSync(marker, 'utf8')).toMatch(/^gbrain power-cut marker v1\n\d+:\d+:\d+\n$/);
    for (const text of ['my notes', '12:34:56', '']) {
      writeFileSync(marker, text);
      await (await open(dir)).disconnect();
      expect(fs.readFileSync(marker, 'utf8')).toBe(text);
    }
    const elsewhere = join(dir, '..', 'elsewhere.txt');
    writeFileSync(elsewhere, '');
    rmSync(marker);
    fs.symlinkSync(elsewhere, marker);
    await (await open(dir)).disconnect();
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('');
    expect(fs.readdirSync(dirname(dir)).filter(name => name.includes('gbrain-synced'))).toEqual(['brain.pglite.gbrain-synced']);
  }, 60_000);

  test('an engine that opened a private restore copy without syncing opens the next brain with it', async () => {
    const staged = newDir();
    await (await open(staged)).disconnect();
    const engine = new PGLiteEngine();
    await engine.connectForRestore({ engine: 'pglite', database_path: staged }, { callerSyncsFiles: true });
    expect(await setting(engine, 'fsync')).toBe('off');
    await engine.disconnect();
    await engine.connect({ engine: 'pglite', database_path: newDir() });
    try { expect(await setting(engine, 'fsync')).toBe('on'); } finally { await engine.disconnect(); }
  }, 60_000);

  test.if(onLinux)('a repair that fails after it wrote its new log puts the old one back', async () => {
    const dir = realpathSync(dirname(newDir())) + '/brain.pglite';
    const engine = await open(dir);
    await engine.executeRaw('CREATE TABLE cut_probe (n int)');
    await engine.disconnect();
    const real = fs.fsyncSync;
    const failing = spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (fs.readlinkSync(`/proc/self/fd/${fd}`) === join(dir, 'pg_wal')) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); real(fd); });
    try { await expect(repairPgliteWal(dir)).rejects.toMatchObject({ restore: { restored: true } }); } finally { failing.mockRestore(); }
    const after = await open(dir);
    try { expect((await after.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM cut_probe'))[0]!.n).toBe(0); } finally { await after.disconnect(); }
  }, 60_000);

  test.if(onLinux)('a new brain syncs the folders made for it, and a repaired one the names of its new log and its backup', async () => {
    const root = realpathSync(dirname(newDir()));
    const dir = join(root, 'outer', 'new', 'brain.pglite');
    const created = await syncedPaths(async () => { const engine = await open(dir); await engine.disconnect(); });
    for (const folder of [root, join(root, 'outer'), join(root, 'outer', 'new'), dir]) expect(created).toContain(folder);
    const failing = spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (fs.readlinkSync(`/proc/self/fd/${fd}`) === dir) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); });
    try { await expect(repairPgliteWal(dir)).rejects.toThrow('EIO'); } finally { failing.mockRestore(); }
    const kept = await open(dir);
    await kept.disconnect();
    const repaired = await syncedPaths(() => repairPgliteWal(dir));
    expect(repaired).toContain(dir);
    expect(repaired).toContain(dirname(dir));
  }, 60_000);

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
      const executeRaw = PGLiteEngine.prototype.executeRaw;
      const spy = spyOn(engine, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, sql, params, opts) {
        if (sql.includes('pg_logical_emit_message')) throw new Error('refused');
        return executeRaw.call(this, sql, params, opts) as never;
      });
      try { await expect(withCommitsSyncedTogether(engine, async () => {})).rejects.toThrow('refused'); } finally { spy.mockRestore(); }
      expect(await setting(engine, 'synchronous_commit')).toBe('on');
    } finally { await engine.disconnect(); }
  }, 60_000);

  test('folder rules are on the disk when the import says they apply', async () => {
    const dir = newDir();
    const notes = join(dir, '..', 'notes');
    mkdirSync(join(notes, '.gbrain'), { recursive: true });
    writeFileSync(join(notes, '.gbrain', 'access.yml'), 'version: 1\nrules:\n  - prefix: private/\n    readable_by: [alice-example]\n');
    writeFileSync(join(notes, 'note.md'), '# Note\n\nSynthetic.\n');
    const run = runScript(dir, `
      await engine.initSchema();
      for (const name of ['log', 'error']) { const real = console[name]; console[name] = (...a) => { real(...a); if (String(a[0]).startsWith('Folder rules from')) process.exit(0); }; }
      await runImportCommand(engine, [${JSON.stringify(notes)}, '--no-embed']);
      process.exit(7);`);
    expect({ code: run.exitCode, said: (run.stdout.toString() + run.stderr.toString()).slice(-600) }).toMatchObject({ code: 0 });
    const after = await open(dir);
    try { expect((await after.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM access_policy_revisions'))[0]!.n).toBe(1); }
    finally { await after.disconnect(); }
  }, 90_000);

  test('an import of calls keeps waiting for every commit, because each call\'s readers are saved after its page', async () => {
    const dir = newDir();
    const calls = join(dir, '..', 'calls');
    mkdirSync(calls, { recursive: true });
    writeFileSync(join(calls, '2026-03-04 acme-example renewal.txt'), 'Alice: hello\n');
    const engine = await open(dir);
    const said: string[] = [];
    const log = spyOn(console, 'log').mockImplementation(line => { said.push(String(line)); });
    try {
      await engine.initSchema();
      const spy = spyOn(engine, 'executeRaw');
      await runImportCommand(engine, [calls, '--calls']);
      expect(said.join('\n')).toContain('1 imported');
      expect(spy.mock.calls.filter(([sql]) => sql.startsWith('SET synchronous_commit'))).toEqual([]);
      spy.mockRestore();
    } finally { log.mockRestore(); await engine.disconnect(); }
  }, 60_000);

  test('syncs before the resume file names pages as done and before it reports them', async () => {
    const dir = newDir();
    const notes = join(dir, '..', 'notes');
    mkdirSync(notes, { recursive: true });
    for (let i = 0; i < 100; i++) writeFileSync(join(notes, `note-${i}.md`), `# Note ${i}\n\nSynthetic body ${i}.\n`);
    const engine = await open(dir);
    await engine.initSchema();
    const events: string[] = [];
    let refuse = false;
    const { transaction, executeRaw } = PGLiteEngine.prototype;
    const spies = [
      spyOn(engine, 'transaction').mockImplementation(async function (this: PGLiteEngine, run) { const result = await transaction.call(this, run); events.push('commit'); return result as never; }),
      spyOn(engine, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, sql, params, opts) { if (refuse && sql.includes('pg_logical_emit_message')) throw new Error('refused'); const rows = await executeRaw.call(this, sql, params, opts); if (sql.includes('pg_logical_emit_message')) events.push('synced'); return rows as never; }),
      spyOn(checkpoint, 'saveCheckpoint').mockImplementation(() => { events.push('resume file'); }),
      spyOn(console, 'log').mockImplementation(line => { if (String(line).includes('Import complete')) events.push('report'); }),
      spyOn(console, 'error').mockImplementation(() => {}),
    ];
    let completed: string[] = [];
    try {
      await runImport(engine, [notes, '--no-embed'], { ownsProcess: true });
      completed = events.splice(0);
      const late = join(dir, '..', 'late');
      mkdirSync(late);
      writeFileSync(join(late, 'late.md'), '# Late\n\nSynthetic.\n');
      refuse = true;
      await expect(runImport(engine, [late, '--no-embed'], { ownsProcess: true })).rejects.toThrow('refused');
      expect(events).not.toContain('resume file');
      events.splice(0, events.length, ...completed);
    }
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
