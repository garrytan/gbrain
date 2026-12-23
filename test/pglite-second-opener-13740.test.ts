/**
 * #13740: the kernel lock of a PGLite brain is a file beside its data dir. A container that mounts only the data dir
 * takes a lock file of its own, so only the owner's record inside the data dir can keep a second process out.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireKernelLockOnly, acquireLock, readMetadata, releaseLock, type LockHandle, type LockMetadata } from '../src/core/pglite-lock.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const roots: string[] = [], locks: LockHandle[] = [];
afterEach(async () => {
  for (const lock of locks.splice(0)) await releaseLock(lock);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function store(): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-13740-'));
  roots.push(root);
  return join(root, 'brain.pglite');
}
/** A brain opened here before, now carrying the record an owner elsewhere wrote `age` milliseconds ago. */
async function recorded(change: Partial<LockMetadata>, age = 5_000): Promise<{ dataDir: string; record: string }> {
  const dataDir = store();
  const own = await acquireLock(dataDir, { timeoutMs: 1_000 });
  const written = readMetadata(own.lockDir)!;
  await releaseLock(own);
  mkdirSync(own.lockDir);
  const record = join(own.lockDir, 'lock');
  writeFileSync(record, JSON.stringify({ ...written, pid: 2 ** 22 + 12_345, owner_token: 'elsewhere', acquired_at: Date.now() - 600_000, refreshed_at: Date.now() - age, ...change }));
  aged(record, age);
  aged(own.lockDir, 600_000);
  return { dataDir, record };
}
function aged(record: string, age: number): void {
  const at = new Date(Date.now() - age);
  utimesSync(record, at, at);
}
const CONTAINER = { pid_ns: 'pid:[1]', kernel_lock: 'linux:1:1' };
const COMPUTER = { boot_id: '00000000-0000-4000-8000-000000000000' };

describe('an owner this process cannot check', () => {
  for (const [name, change] of Object.entries<Partial<LockMetadata>>({
    'in a container with its own lock file': CONTAINER,
    'in a container, recorded by a gbrain from before this check': { pid_ns: 'pid:[1]', kernel_lock: undefined },
    'on another kernel, even when its lock file has the same number': COMPUTER,
    'under another path of the same computer': { pid: process.ppid, kernel_lock: 'linux:1:1' },
    'in this very process, under another path': { pid: process.pid, kernel_lock: 'linux:1:1' },
    'whose clock is two minutes behind': { ...CONTAINER, refreshed_at: Date.now() - 125_000 },
    'whose clock is an hour ahead': { ...CONTAINER, refreshed_at: Date.now() + 3_600_000 },
    'that hides its boot and PID namespace': { boot_id: null, pid_ns: null, kernel_lock: 'linux:1:1' },
  })) {
    test(`${name} keeps the brain closed, and nothing is written into its lock folder`, async () => {
      const { dataDir, record } = await recorded(change);
      const before = readFileSync(record, 'utf8');
      await expect(acquireLock(dataDir, { timeoutMs: 60 })).rejects.toMatchObject({ code: 'pglite_busy', retryable: true, message: expect.stringMatching(/Close the other session, then retry\. If that session crashed, the brain opens again 90 seconds after its last report\./) });
      await expect(acquireKernelLockOnly(dataDir, { lockDir: join(dataDir, '.gbrain-lock'), timeoutMs: 60 })).rejects.toMatchObject({ code: 'pglite_busy' });
      expect(readFileSync(record, 'utf8')).toBe(before);
      expect(Date.now() - statSync(join(record, '..')).mtimeMs).toBeGreaterThan(500_000);
      expect(readdirSync(dataDir)).toEqual(['.gbrain-lock']);
    });
  }

  for (const [name, [change, age]] of Object.entries<[Partial<LockMetadata>, number]>({
    'a container that missed three heartbeats': [CONTAINER, 91_000],
    'a container that missed three heartbeats, its clock a minute ahead': [{ ...CONTAINER, refreshed_at: Date.now() - 31_000 }, 91_000],
    'a computer that missed three heartbeats': [COMPUTER, 91_000],
    'a restarted container with the same lock file': [{ pid_ns: 'pid:[1]' }, 5_000],
    'a crash on this computer': [{}, 5_000],
    'a crash on this computer, recorded by a gbrain from before this check': [{ kernel_lock: undefined }, 5_000],
  })) {
    test(`${name} lets the next open in`, async () => {
      const { dataDir } = await recorded(change, age);
      const lock = await acquireLock(dataDir, { timeoutMs: 60 });
      locks.push(lock);
      expect(readMetadata(lock.lockDir)?.owner_token).toBe(lock.ownerToken);
    });
  }

  for (const subcommand of ['put', 'serve']) {
    test(`a crashed container running ${subcommand} lets in a place that never opened the brain`, async () => {
      const { dataDir, record } = await recorded({ ...CONTAINER, pid: 1, subcommand });
      rmSync(`${dataDir}.gbrain-owner.json`);
      await expect(acquireLock(dataDir, { timeoutMs: 60 })).rejects.toMatchObject({ code: 'pglite_busy', message: expect.stringContaining('Close the other session') });
      aged(record, 91_000);
      locks.push(await acquireLock(dataDir, { timeoutMs: 60 }));
    });
  }

  test.skipIf(process.getuid?.() === 0)('whose record this user may not read keeps the brain closed until it stops reporting', async () => {
    const { dataDir, record } = await recorded(CONTAINER);
    chmodSync(record, 0o000);
    await expect(acquireLock(dataDir, { timeoutMs: 60 })).rejects.toMatchObject({ code: 'pglite_busy' });
    await expect(acquireKernelLockOnly(dataDir, { lockDir: join(dataDir, '.gbrain-lock'), timeoutMs: 60 })).rejects.toMatchObject({ code: 'pglite_busy' });
    expect(statSync(record).mode & 0o777).toBe(0);
    aged(record, 91_000);
    locks.push(await acquireLock(dataDir, { timeoutMs: 60 }));
  });

  test.skipIf(process.getuid?.() === 0)('whose lock folder this user may not enter does not leave the kernel lock taken', async () => {
    const { dataDir } = await recorded(CONTAINER);
    const lockDir = join(dataDir, '.gbrain-lock');
    chmodSync(lockDir, 0o000);
    try { await expect(acquireKernelLockOnly(dataDir, { lockDir, timeoutMs: 60 })).rejects.toMatchObject({ code: 'EACCES' }); }
    finally { chmodSync(lockDir, 0o700); }
    rmSync(lockDir, { recursive: true });
    locks.push(await acquireLock(dataDir, { timeoutMs: 60 }));
  });

  test.skipIf(process.platform !== 'linux')('keeps the brain closed when neither side can read its boot id or PID namespace', async () => {
    const hidden = { boot_id: null, pid_ns: null, kernel_lock: 'linux:1:1' };
    const open = (dataDir: string) => Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures/pglite-hidden-system-ids.ts'), dataDir], { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' }).stdout.toString().trim();
    expect(open((await recorded(hidden)).dataDir)).toBe('pglite_busy');
    expect(open((await recorded(hidden, 91_000)).dataDir)).toBe('opened');
  });

  test('that closes while the second one waits lets it in', async () => {
    const { dataDir } = await recorded(CONTAINER);
    const waiting = acquireLock(dataDir, { timeoutMs: 5_000 });
    await Bun.sleep(100);
    rmSync(join(dataDir, '.gbrain-lock'), { recursive: true });
    locks.push(await waiting);
  });
});

let first: PGLiteEngine, again: PGLiteEngine, restored: PGLiteEngine;
beforeAll(() => { first = new PGLiteEngine(); again = new PGLiteEngine(); restored = new PGLiteEngine(); });
afterAll(async () => { await first.disconnect(); await again.disconnect(); await restored.disconnect(); });

test('a second process that has its own lock file is refused, and every page of the first is kept', async () => {
  const dataDir = store();
  await first.connect({ database_path: dataDir });
  await first.initSchema();
  const save = (engine: PGLiteEngine, slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'synthetic', timeline: '' });
  await save(first, 'notes/before');
  renameSync(`${dataDir}.gbrain-owner.lock`, `${dataDir}.elsewhere`);
  const second = Bun.spawnSync([process.execPath, '-e', `
    const { acquireLock } = await import(${JSON.stringify(join(import.meta.dir, '../src/core/pglite-lock.ts'))});
    try { await acquireLock(${JSON.stringify(dataDir)}, { timeoutMs: 200 }); console.log('opened'); process.exit(0); }
    catch (error) { console.log(error.code); process.exit(3); }`], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  expect(second.stdout.toString().trim()).toBe('pglite_busy');
  await save(first, 'notes/after');
  await first.disconnect();
  await again.connect({ database_path: dataDir });
  expect([(await again.getPage('notes/before'))?.slug, (await again.getPage('notes/after'))?.slug]).toEqual(['notes/before', 'notes/after']);
  await again.disconnect();
}, 60_000);

test('a brain opened under a lock taken without a record publishes its owner first, and is refused when another owner came in between', async () => {
  const { dataDir, record } = await recorded(CONTAINER, 91_000);
  const lockDir = join(dataDir, '.gbrain-lock');
  const lock = await acquireKernelLockOnly(dataDir, { lockDir, timeoutMs: 60 });
  locks.push(lock);
  aged(record, 1_000);
  await expect(restored.connectWithHeldLock({ engine: 'pglite', database_path: dataDir }, lock)).rejects.toMatchObject({ code: 'pglite_busy' });
  expect(readMetadata(lockDir)?.owner_token).toBe('elsewhere');
  rmSync(lockDir, { recursive: true });
  await restored.connectWithHeldLock({ engine: 'pglite', database_path: dataDir }, lock);
  expect(readMetadata(lockDir)).toMatchObject({ pid: process.pid, owner_token: lock.ownerToken!, protocol: 'kernel-v1' });
  await restored.disconnect();
}, 60_000);
