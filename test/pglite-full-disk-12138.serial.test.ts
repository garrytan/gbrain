/**
 * #12138: a disk that stops taking writes must not get a healthy PGLite brain marked as damaged. Real brains under a
 * real file-size limit (`ulimit -f`, EFBIG): the WASM runtime aborts at open there exactly as it does on a torn WAL.
 *
 * .serial: PGLite cold starts, console patching and child processes.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runPgliteRepair } from '../src/commands/pglite-repair.ts';
import { recheckBlockedBrain } from '../src/commands/pglite-repair-recheck.ts';
import { statusReasonForError } from '../src/commands/serve-status.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { asDiskUnwritable } from '../src/core/pglite-disk.ts';
import { NativeLockUnavailableError } from '../src/core/persistence/native-lock.ts';
import { repairFailedRefusal } from '../src/core/pglite-repair-consent.ts';
import { readRepairFailedMarker, readRepairSidecar, recheckRefusal, recordRepairAttempt, repairPgliteWal, writeRepairFailedMarker } from '../src/core/pglite-repair.ts';
import type { EngineConfig } from '../src/core/types.ts';

const TIMEOUT = 120_000;
const config = (dir: string) => ({ engine: 'pglite', database_path: dir }) as EngineConfig;
let root = '';
let crashed = '';

/** A brain as a kill leaves it: copied while open, so its newest page is only in the WAL and the next open must write. */
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-full-disk-')));
  const live = join(root, 'live', 'brain.pglite');
  mkdirSync(dirname(live), { recursive: true });
  const engine = new PGLiteEngine();
  await engine.connect(config(live));
  await engine.initSchema();
  await engine.db.exec('CHECKPOINT');
  await engine.putPage('notes/alice-example', { type: 'note', title: 'Alice', compiled_truth: 'only in the WAL', timeline: '' });
  crashed = join(root, 'crashed.pglite');
  cpSync(live, crashed, { recursive: true, filter: source => basename(source) !== '.gbrain-lock' });
  await engine.disconnect();
}, TIMEOUT);
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

function brain(name: string): string {
  const dir = join(root, name, 'brain.pglite');
  cpSync(crashed, dir, { recursive: true });
  return dir;
}
const siblings = (dir: string) => readdirSync(dirname(dir)).filter(name => /repair|recheck/.test(name));
const files = (dir: string) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile() && !e.parentPath.includes('.gbrain-lock'))
  .map(e => [join(e.parentPath, e.name).slice(dir.length), Bun.hash(readFileSync(join(e.parentPath, e.name))).toString()]));
function damageWal(dir: string): void {
  for (const name of readdirSync(join(dir, 'pg_wal')).filter(f => /^[0-9A-F]{24}$/.test(f))) writeFileSync(join(dir, 'pg_wal', name), Buffer.alloc(16 * 1024 * 1024, 0xff));
}
/** What the old release left behind: a failed, undone automatic repair and the block. */
function block(dir: string): void {
  const backup = `${dir}.wal-repair-backup-1`;
  mkdirSync(backup);
  recordRepairAttempt(dir, 'failed', backup);
  writeRepairFailedMarker(dir, { ts: Date.now(), repair: 'failed-restored', backup_path: backup, detail: 'Aborted()' });
}
async function readAlice(dir: string): Promise<{ text: string | undefined; repaired: boolean }> {
  const engine = new PGLiteEngine();
  await engine.connect(config(dir));
  try { return { text: (await engine.getPage('notes/alice-example'))?.compiled_truth, repaired: engine.walRepairReceipt !== null }; }
  finally { await engine.disconnect(); }
}
async function repairCommand(...args: string[]): Promise<{ exit: number; doc: Record<string, unknown> }> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  try { return { exit: await runPgliteRepair([...args, '--json']), doc: JSON.parse(lines.at(-1)!) }; }
  finally { console.log = log; }
}

describe('a PGLite brain on a disk that takes no writes', () => {
  test('the open names the disk and leaves no block; with space back the brain opens with its data and no repair', async () => {
    const dir = brain('full');
    const script = `const { PGLiteEngine } = await import(${JSON.stringify(join(import.meta.dir, '../src/core/pglite-engine.ts'))});
      try { await new PGLiteEngine().connect({ engine: 'pglite', database_path: ${JSON.stringify(dir)} }); console.log('{}'); }
      catch (e) { console.log(JSON.stringify({ code: e.code, reason: e.reason, message: e.message })); }
      process.exit(0);`;
    const { GBRAIN_PGLITE_WAL_REPAIR: _off, ...env } = process.env;
    const child = Bun.spawnSync(['bash', '-c', 'ulimit -f 128 && exec "$0" -e "$1"', process.execPath, script], { env, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
    const error = JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!);
    expect(error).toMatchObject({ code: 'disk_unwritable', reason: 'EFBIG' });
    expect(error.message).not.toMatch(/damaged|corrupt|pglite-repair/);
    expect(siblings(dir)).toEqual([]);
    expect(await readAlice(dir)).toEqual({ text: 'only in the WAL', repaired: false });
  }, TIMEOUT);

  test('a lock file the disk refuses is reported as the disk, and serve answers in status-only mode', () => {
    const error = asDiskUnwritable(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }), '/brains/example');
    expect(error).toMatchObject({ code: 'disk_unwritable', reason: 'ENOSPC' });
    expect(statusReasonForError(error)).toBe('brain_unopenable');
    const other = new Error('busy');
    expect(asDiskUnwritable(other, '/brains/example')).toBe(other);
  });

  test('the lock addon failing to load is not the disk', () => {
    const addon = new NativeLockUnavailableError('Cannot load the native writer lock addon', Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    expect(asDiskUnwritable(addon, '/brains/example')).toBe(addon);
    const open = new NativeLockUnavailableError('Cannot open the stable writer lock file', Object.assign(new Error('EACCES'), { code: 'EACCES' }), 'open');
    expect(asDiskUnwritable(open, '/brains/example')).toMatchObject({ code: 'disk_unwritable', reason: 'EACCES' });
  });

  test('a disk that fills while the lock is taken leaves no lock behind', async () => {
    const dir = brain('lock-full');
    const real = fs.writeFileSync;
    const spy = spyOn(fs, 'writeFileSync').mockImplementation(((path: string, ...rest: unknown[]) => {
      if (String(path).includes('.gbrain-lock')) throw Object.assign(new Error('ENOSPC: injected'), { code: 'ENOSPC' });
      return (real as (...args: unknown[]) => void)(path, ...rest);
    }) as typeof fs.writeFileSync);
    try { await expect(readAlice(dir)).rejects.toMatchObject({ code: 'disk_unwritable' }); } finally { spy.mockRestore(); }
    expect(await readAlice(dir)).toEqual({ text: 'only in the WAL', repaired: false });
  }, TIMEOUT);

  test.skipIf(process.getuid?.() === 0)('write-ahead log files this user cannot write are named, not reset', async () => {
    const dir = brain('wal-readonly');
    const segments = readdirSync(join(dir, 'pg_wal')).filter(f => /^[0-9A-F]{24}$/.test(f)).map(f => join(dir, 'pg_wal', f));
    for (const segment of segments) chmodSync(segment, 0o400);
    await expect(readAlice(dir)).rejects.toMatchObject({ code: 'disk_unwritable', reason: 'EACCES' });
    expect(siblings(dir)).toEqual([]);
    for (const segment of segments) chmodSync(segment, 0o600);
    expect(await readAlice(dir)).toEqual({ text: 'only in the WAL', repaired: false });
  }, TIMEOUT);

  test('a brain that really is damaged is still repaired automatically, whatever the OS left in its folder', async () => {
    const dir = brain('damaged');
    damageWal(dir);
    writeFileSync(join(dir, '.DS_Store'), 'x', { mode: 0o400 });
    writeFileSync(join(dir, 'base', '.DS_Store'), 'x', { mode: 0o400 });
    expect((await readAlice(dir)).repaired).toBe(true);
  }, TIMEOUT);
});

describe('gbrain pglite-repair --recheck: the way back for a brain already blocked', () => {
  test('a healthy blocked brain is unblocked without a repair, and its files are not touched', async () => {
    const dir = brain('blocked');
    block(dir);
    const before = files(dir);
    await expect(readAlice(dir)).rejects.toMatchObject({ code: 'confirmation_required' });
    expect(repairFailedRefusal(dir, readRepairFailedMarker(dir)!).consent.user_message).toContain('--recheck');
    expect(await repairCommand('--recheck', '--path', dir)).toEqual({ exit: 0, doc: { status: 'ok', action: 'recheck', data_dir: dir, blocked: false, pages: 1, chunks: 0 } });
    expect(files(dir)).toEqual(before);
    expect(siblings(dir).filter(name => name.includes('recheck'))).toEqual([]);
    expect(await readAlice(dir)).toEqual({ text: 'only in the WAL', repaired: false });
  }, TIMEOUT);

  test('a damaged blocked brain stays blocked and untouched', async () => {
    const dir = brain('blocked-damaged');
    damageWal(dir);
    block(dir);
    const before = files(dir);
    const exitCode = process.exitCode;
    expect(await repairCommand('--recheck', '--path', dir)).toMatchObject({ exit: 1, doc: { code: 'recheck_failed' } });
    expect(process.exitCode ?? 0).toBe(exitCode ?? 0);
    expect(files(dir)).toEqual(before);
    expect(readRepairFailedMarker(dir)).not.toBeNull();
    expect(siblings(dir).filter(name => name.includes('recheck'))).toEqual([]);
  }, TIMEOUT);

  test('a trailing slash or a link to the brain is the same brain', async () => {
    const dir = brain('blocked-slash');
    const link = join(root, 'link.pglite');
    symlinkSync(dir, link);
    for (const path of [`${dir}/`, link]) {
      block(dir);
      const before = files(dir);
      expect(await repairCommand('--recheck', '--path', path)).toMatchObject({ exit: 0, doc: { blocked: false, pages: 1 } });
      expect(files(dir)).toEqual(before);
      rmSync(`${dir}.wal-repair-backup-1`, { recursive: true });
    }
  }, TIMEOUT);

  test('refuses, and is not offered, while the original WAL is still in the repair backup', async () => {
    const dir = brain('blocked-wal-moved');
    block(dir);
    mkdirSync(join(readRepairSidecar(dir).episodeBackupPath!, 'pg_wal'));
    for (const path of [dir, `${dir}/`]) expect(await repairCommand('--recheck', '--path', path)).toMatchObject({ exit: 1, doc: { code: 'refused_wal_in_backup' } });
    // The block a cooldown wrote names no backup; the sidecar still does.
    expect(recheckRefusal(`${dir}/`, { ts: 1, repair: 'skipped-cooldown' })).toContain('.wal-repair-backup-1');
    expect(readRepairFailedMarker(dir)).not.toBeNull();
    expect(repairFailedRefusal(dir, readRepairFailedMarker(dir)!).consent.user_message).not.toContain('--recheck');
  }, TIMEOUT);

  test('refuses after a later repair stopped before it was recorded, wherever its backup is and even when it cannot be read', async () => {
    for (const [name, slash] of [['beside', ''], ['inside', '/']] as const) {
      const dir = brain(`blocked-interrupted-${name}`);
      block(dir);
      const { backupPath } = await repairPgliteWal(`${dir}${slash}`);
      const refused = { exit: 1, doc: { code: 'refused_wal_in_backup', message: expect.stringContaining(backupPath) } };
      expect(await repairCommand('--recheck', '--path', dir)).toMatchObject(refused);
      if (process.getuid?.() !== 0) {
        chmodSync(backupPath, 0o000);
        try { expect(await repairCommand('--recheck', '--path', dir)).toMatchObject(refused); } finally { chmodSync(backupPath, 0o700); }
      }
      expect(readRepairFailedMarker(dir)).not.toBeNull();
    }
  }, TIMEOUT);

  test('refuses when nothing proves the log was put back: an unreadable or second block file, an unreadable or missing attempt record', async () => {
    const refused = { exit: 1, doc: { code: 'refused_wal_in_backup' } };
    const damage: Record<string, (dir: string) => void> = {
      truncated: dir => writeFileSync(`${dir}.repair-failed.json`, '{"ts":1,"rep'),
      unrecognized: dir => writeRepairFailedMarker(dir, { ts: 1, repair: 'some-later-outcome' }),
      second: dir => writeFileSync(join(dir, '.repair-failed.json'), JSON.stringify({ ts: 1, repair: 'failed-not-restored' })),
      'attempts-unreadable': dir => writeFileSync(`${dir}.wal-repair-attempt.json`, '{'),
      'cooldown-without-attempts': dir => { rmSync(`${dir}.wal-repair-attempt.json`); writeRepairFailedMarker(dir, { ts: 1, repair: 'skipped-cooldown' }); },
      ...(process.getuid?.() === 0 ? {} : { 'no-permission': (dir: string) => chmodSync(`${dir}.repair-failed.json`, 0o000) }),
    };
    for (const [name, apply] of Object.entries(damage)) {
      const dir = brain(`blocked-unproven-${name}`);
      block(dir);
      apply(dir);
      expect(await repairCommand('--recheck', '--path', dir), name).toMatchObject(refused);
      expect(readRepairFailedMarker(dir), name).not.toBeNull();
    }
  }, TIMEOUT);

  test('refuses when the backup with the original log was moved away to free space', async () => {
    const dir = brain('blocked-backup-moved');
    const { backupPath } = await repairPgliteWal(dir);
    recordRepairAttempt(dir, 'failed', backupPath);
    writeRepairFailedMarker(dir, { ts: Date.now(), repair: 'skipped-cooldown' });
    renameSync(backupPath, join(root, 'moved-backup'));
    expect(await repairCommand('--recheck', '--path', dir)).toMatchObject({ exit: 1, doc: { code: 'refused_wal_in_backup', message: expect.stringContaining('not there now') } });
    // The same over a log that was not reset: the missing backup alone is enough to refuse.
    const other = brain('blocked-backup-gone');
    block(other);
    writeRepairFailedMarker(other, { ts: Date.now(), repair: 'skipped-cooldown' });
    rmSync(`${other}.wal-repair-backup-1`, { recursive: true });
    expect(await repairCommand('--recheck', '--path', other)).toMatchObject({ exit: 1, doc: { code: 'refused_wal_in_backup', message: expect.stringContaining('not there now') } });
    for (const blocked of [dir, other]) expect(readRepairFailedMarker(blocked)).not.toBeNull();
  }, TIMEOUT);

  test('refuses when a later repair stopped before it was recorded and its backup is gone', async () => {
    const dir = brain('blocked-interrupted-gone');
    block(dir);
    renameSync((await repairPgliteWal(dir)).backupPath, join(root, 'interrupted-backup'));
    expect(await repairCommand('--recheck', '--path', dir)).toMatchObject({ exit: 1, doc: { code: 'refused_wal_in_backup', message: expect.stringContaining('looks like the empty one') } });
    expect(readRepairFailedMarker(dir)).not.toBeNull();
  }, TIMEOUT);

  test('a block file that cannot be found again under the lock is not taken for no block', async () => {
    const dir = brain('blocked-lookup-fails');
    block(dir);
    await repairPgliteWal(dir);
    const real = fs.existsSync;
    const spy = spyOn(fs, 'existsSync').mockImplementation(path => !String(path).endsWith('.repair-failed.json') && real(path)); // what existsSync answers on EACCES
    try { expect(await recheckBlockedBrain(dir)).toMatchObject({ ok: false }); } finally { spy.mockRestore(); }
    expect(readRepairFailedMarker(dir)).not.toBeNull();
  }, TIMEOUT);

  test('the emptied backup of a repair that put its log back may be deleted', async () => {
    const dir = brain('blocked-emptied-backup');
    block(dir);
    rmSync(`${dir}.wal-repair-backup-1`, { recursive: true });
    expect(await repairCommand('--recheck', '--path', dir)).toMatchObject({ exit: 0, doc: { blocked: false, pages: 1 } });
  }, TIMEOUT);

  test.skipIf(process.getuid?.() === 0)('a temporary copy that cannot be deleted is named, and does not fail the check', async () => {
    const dir = brain('blocked-leftover');
    block(dir);
    mkdirSync(join(dir, 'extra'));
    writeFileSync(join(dir, 'extra', 'file.txt'), 'x');
    chmodSync(join(dir, 'extra'), 0o500);
    const spy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await repairCommand('--recheck', '--path', dir)).toMatchObject({ exit: 0, doc: { blocked: false } });
      expect(spy.mock.calls.flat().join(' ')).toContain('.recheck-');
    } finally {
      spy.mockRestore();
      for (const path of [dir, ...siblings(dir).filter(name => name.includes('recheck')).map(name => join(dirname(dir), name, 'brain.pglite'))]) chmodSync(join(path, 'extra'), 0o700);
    }
  }, TIMEOUT);

  test('the backup of an earlier repair the brain has opened after does not count', async () => {
    const dir = brain('blocked-later');
    recordRepairAttempt(dir, 'failed', (await repairPgliteWal(dir)).backupPath); // what an approved manual repair records
    await readAlice(dir);
    await Bun.sleep(5);
    block(dir);
    expect(await repairCommand('--recheck', '--path', dir)).toMatchObject({ exit: 0, doc: { blocked: false } });
  }, TIMEOUT);

  test('the refusal and the repair command agree on the plan for a configured path that ends in a slash', async () => {
    const dir = brain('blocked-slash');
    block(dir);
    rmSync(join(dir, 'postmaster.pid'), { force: true });
    const { plan_hash } = (await repairCommand('--dry-run', '--path', `${dir}/`)).doc;
    expect(repairFailedRefusal(`${dir}/`, readRepairFailedMarker(dir)!).consent.plan_hash).toBe(String(plan_hash));
  }, TIMEOUT);

  test('a repair approved while the brain was blocked is not run after the recheck cleared it', async () => {
    const dir = brain('blocked-approved');
    block(dir);
    const { plan_hash } = (await repairCommand('--dry-run', '--path', dir)).doc;
    expect(repairFailedRefusal(dir, readRepairFailedMarker(dir)!).consent.plan_hash).toBe(String(plan_hash));
    expect((await repairCommand('--recheck', '--path', dir)).exit).toBe(0);
    const before = files(dir);
    await expect(repairCommand('--yes', '--expect', String(plan_hash), '--path', dir)).rejects.toThrow('plan changed since it was approved');
    expect(files(dir)).toEqual(before);
  }, TIMEOUT);

  test.skipIf(process.getuid?.() === 0)('a file the check cannot read keeps the block and says so', async () => {
    const dir = brain('blocked-unreadable');
    block(dir);
    chmodSync(join(dir, 'base'), 0o000);
    try { expect(await repairCommand('--recheck', '--path', dir)).toMatchObject({ exit: 1, doc: { status: 'error' } }); }
    finally { chmodSync(join(dir, 'base'), 0o700); }
    expect(readRepairFailedMarker(dir)).not.toBeNull();
    expect(siblings(dir).filter(name => name.includes('recheck'))).toEqual([]);
  }, TIMEOUT);

  test('on a full disk neither the recheck nor the repair touches the brain, and both name the disk', async () => {
    const dir = brain('blocked-full');
    block(dir);
    const before = files(dir);
    const { plan_hash } = (await repairCommand('--dry-run', '--path', dir)).doc;
    const spy = spyOn(fs, 'writeSync').mockImplementation(() => { throw Object.assign(new Error('ENOSPC: injected'), { code: 'ENOSPC' }); });
    try {
      for (const args of [['--recheck'], ['--yes', '--expect', String(plan_hash)]]) {
        expect(await repairCommand(...args, '--path', dir)).toMatchObject({ exit: 1, doc: { code: 'disk_unwritable' } });
      }
    } finally { spy.mockRestore(); }
    expect(files(dir)).toEqual(before);
    expect(readRepairFailedMarker(dir)).not.toBeNull();
    expect(siblings(dir).filter(name => name.includes('recheck'))).toEqual([]);
  }, TIMEOUT);

  test('says so when nothing is blocked, and refuses to be combined with a repair', async () => {
    const dir = brain('open');
    const mtime = statSync(dir).mtimeMs;
    expect(await repairCommand('--recheck', '--path', dir)).toMatchObject({ exit: 0, doc: { blocked: false } });
    expect(existsSync(`${dir}.repair-failed.json`)).toBe(false);
    expect(statSync(dir).mtimeMs).toBe(mtime);
    expect((await repairCommand('--recheck', '--yes', '--path', dir)).exit).toBe(2);
  });
});
