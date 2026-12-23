/**
 * gbrain#13519, rows 11 to 17: on a disk without hard links (exFAT, FAT, some network shares) `gbrain backup create`
 * wrote the whole archive and then deleted it, and gbrain could not create its own state files there.
 *
 * Seam: linkSync answers with the code such a filesystem gives. Synthetic data only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeReconcilePreview } from '../src/commands/source-reconcile.ts';
import { readBackupArchive, writeBackupArchive } from '../src/core/backup/archive.ts';
import { publishExclusive } from '../src/core/fs-durable.ts';
import { localHostId, persistenceHome, readLocalWriter, registerLocalWriter, verifyLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { appendSpoolEvent } from '../src/core/usage-ledger/index.ts';
import { writePrivateTokenFile } from '../src/relay-session/paths.ts';
import { WAVE1B_FIXTURES } from './fixtures/usage-ledger/wave1b-contract-v1.fixtures.ts';
import { withEnv } from './helpers/with-env.ts';

const EVENT_TIME = Date.parse('2026-12-08T00:01:00.000Z');
const EVENT = { ...WAVE1B_FIXTURES.pricing_cases[0].event, event_id: 'oc:drive:usage_events:1', source_db_id: 'drive', source_row_id: 1, timestamp_ms: EVENT_TIME };
let root: string;
let output: string;
let spies: Array<{ mockRestore(): void }> = [];

function noHardLinks(code = 'EPERM', before: () => void = () => {}): void {
  spies.push(spyOn(fs, 'linkSync').mockImplementation(() => {
    before();
    throw Object.assign(new Error(`${code}: operation not permitted, link`), { code });
  }));
}
/** Runs `then` right after the empty file has taken the name. */
function onceNameIsTaken(path: string, then: () => void): void {
  const open = fs.openSync;
  const close = fs.closeSync;
  let taken: number | undefined;
  spies.push(spyOn(fs, 'openSync').mockImplementation(((file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (file === path) taken = fd;
    return fd;
  }) as typeof fs.openSync));
  spies.push(spyOn(fs, 'closeSync').mockImplementation(fd => {
    close(fd);
    if (fd === taken) { taken = undefined; then(); }
  }));
}
const backUp = () => writeBackupArchive(output, { kind: 'test' }, [{ path: 'files/note.md', file: join(root, 'note.md') }]);
const inHome = <T>(run: () => T | Promise<T>) => withEnv({ GBRAIN_HOME: join(root, 'home') }, async () => run());

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'gbrain-no-links-')));
  fs.mkdirSync(join(root, 'drive'));
  fs.mkdirSync(join(root, 'home'));
  output = join(root, 'drive', 'brain.gbrain-backup');
  fs.writeFileSync(join(root, 'note.md'), '# Garden\n');
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  spies = [];
  fs.rmSync(root, { recursive: true, force: true });
});

for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) {
  test(`a backup is saved on a disk without hard links, and can be read (${code})`, async () => {
    noHardLinks(code);
    await backUp();
    expect(fs.readdirSync(join(root, 'drive'))).toEqual(['brain.gbrain-backup']);
    fs.mkdirSync(join(root, 'restored'));
    readBackupArchive(output, join(root, 'restored'));
    expect(fs.readFileSync(join(root, 'restored/files/note.md'), 'utf8')).toBe('# Garden\n');
  });
}

test('another link error still stops the backup and leaves nothing', async () => {
  noHardLinks('EIO');
  await expect(backUp()).rejects.toMatchObject({ code: 'EIO' });
  expect(fs.readdirSync(join(root, 'drive'))).toEqual([]);
});

test('a file that takes the name first is not replaced', async () => {
  noHardLinks('EPERM', () => fs.writeFileSync(output, 'another backup'));
  await expect(backUp()).rejects.toMatchObject({ code: 'EEXIST' });
  expect(fs.readFileSync(output, 'utf8')).toBe('another backup');
  expect(fs.readdirSync(join(root, 'drive'))).toEqual(['brain.gbrain-backup']);
});

test('what another program writes into the empty file is not replaced', async () => {
  noHardLinks();
  onceNameIsTaken(output, () => fs.writeFileSync(output, 'another backup'));
  await expect(backUp()).rejects.toMatchObject({ code: 'EEXIST' });
  expect(fs.readFileSync(output, 'utf8')).toBe('another backup');
});

test('a file that another program moves onto the empty one is not replaced', async () => {
  noHardLinks();
  const theirs = join(root, 'drive', 'theirs');
  fs.writeFileSync(theirs, '');
  const open = fs.openSync;
  spies.push(spyOn(fs, 'openSync').mockImplementation(((file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (file === output) fs.renameSync(theirs, output);
    return fd;
  }) as typeof fs.openSync));
  await expect(backUp()).rejects.toMatchObject({ code: 'EEXIST' });
  expect(fs.readFileSync(output, 'utf8')).toBe('');
});

test('when the finished archive cannot take the name, no empty file stays behind', async () => {
  noHardLinks();
  spies.push(spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); }));
  await expect(backUp()).rejects.toThrow('EIO');
  expect(fs.readdirSync(join(root, 'drive'))).toEqual([]);
});

test('when the archive cannot take the name, the empty file another program put there is kept', async () => {
  noHardLinks();
  const theirs = join(root, 'drive', 'theirs');
  fs.writeFileSync(theirs, '');
  const inode = fs.statSync(theirs).ino;
  const rename = fs.renameSync;
  spies.push(spyOn(fs, 'renameSync').mockImplementation(() => {
    rename(theirs, output);
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  }));
  await expect(backUp()).rejects.toThrow('EIO');
  expect(fs.statSync(output).ino).toBe(inode);
});

test('when a small file cannot be written under its name, no part of it stays behind', () => {
  noHardLinks();
  const temporary = join(root, 'drive', 'finished');
  fs.writeFileSync(temporary, 'finished');
  spies.push(spyOn(fs, 'fsyncSync').mockImplementation(() => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); }));
  expect(() => publishExclusive(temporary, output)).toThrow('ENOSPC');
  expect(fs.readdirSync(join(root, 'drive'))).toEqual(['finished']);
});

test('the identity of this installation is created once and then kept', () => inHome(() => {
  noHardLinks();
  const id = localHostId();
  expect(localHostId()).toBe(id);
  expect(fs.readdirSync(persistenceHome())).toEqual(['host.json']);
}));

test('an identity that another process creates at the same moment is kept', () => inHome(() => {
  const other = '11111111-1111-4111-8111-111111111111';
  noHardLinks('EPERM', () => fs.writeFileSync(join(persistenceHome(), 'host.json'), JSON.stringify({ version: 1, id: other })));
  expect(localHostId()).toBe(other);
}));

test.skipIf(process.platform === 'win32')('an identity file that another process is about to fill is waited for', () => inHome(async () => {
  const other = '11111111-1111-4111-8111-111111111111';
  const path = join(persistenceHome(), 'host.json');
  fs.mkdirSync(persistenceHome(), { recursive: true });
  fs.writeFileSync(path, '');
  fs.writeFileSync(`${path}.full`, JSON.stringify({ version: 1, id: other }));
  const child = Bun.spawn(['sh', '-c', 'sleep 0.05; mv "$1.full" "$1"', 'sh', path]);
  expect(localHostId()).toBe(other);
  await child.exited;
}));

test('an identity file that stays empty is named, and is not replaced', () => inHome(() => {
  const path = join(persistenceHome(), 'host.json');
  fs.mkdirSync(persistenceHome(), { recursive: true });
  fs.writeFileSync(path, '');
  expect(() => localHostId()).toThrow(`${path} is empty`);
  expect(fs.readFileSync(path, 'utf8')).toBe('');
}));

test('a usage lock that is still empty is not taken away because the disk has a slower clock', () => {
  const spoolDir = join(root, 'spool');
  fs.mkdirSync(spoolDir, { mode: 0o700 });
  const lock = join(spoolDir, '.spool.lock');
  fs.writeFileSync(lock, '');
  const now = Date.now;
  let ahead = 60_000;
  spies.push(spyOn(Date, 'now').mockImplementation(() => now() + (ahead += 700)));
  expect(() => appendSpoolEvent(EVENT, { spoolDir, nowMs: EVENT_TIME })).toThrow('Timed out');
  expect(fs.existsSync(lock)).toBe(true);
});

test('a process whose usage lock was taken away does not go on as if it had it', () => {
  const spoolDir = join(root, 'spool');
  const lock = join(spoolDir, '.spool.lock');
  noHardLinks();
  const sync = fs.fsyncSync;
  let taken = false;
  spies.push(spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    sync(fd);
    if (taken || !fs.existsSync(lock)) return;
    taken = true;
    fs.unlinkSync(lock);
    fs.writeFileSync(lock, `${process.pid}:other`);
  }));
  const now = Date.now;
  let ahead = 0;
  spies.push(spyOn(Date, 'now').mockImplementation(() => now() + (ahead += 700)));
  expect(() => appendSpoolEvent(EVENT, { spoolDir, nowMs: EVENT_TIME })).toThrow('Timed out');
  expect(fs.readFileSync(lock, 'utf8')).toBe(`${process.pid}:other`);
  expect(fs.existsSync(join(spoolDir, 'pending.jsonl'))).toBe(false);
});

test('a usage lock that cannot be read back once does not stay behind', () => {
  const spoolDir = join(root, 'spool');
  const lock = join(spoolDir, '.spool.lock');
  const read = fs.readFileSync;
  let failed = false;
  spies.push(spyOn(fs, 'readFileSync').mockImplementation(((path, options) => {
    if (path === lock && !failed) { failed = true; throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); }
    return read(path, options);
  }) as typeof fs.readFileSync));
  appendSpoolEvent(EVENT, { spoolDir, nowMs: EVENT_TIME });
  expect(failed).toBe(true);
  expect(fs.existsSync(lock)).toBe(false);
});

test('a usage event, a relay token and a reconcile preview are written, and none replaces a file', () => {
  noHardLinks();
  const spoolDir = join(root, 'spool');
  appendSpoolEvent(EVENT, { spoolDir, nowMs: EVENT_TIME });
  appendSpoolEvent(EVENT, { spoolDir, nowMs: EVENT_TIME });
  expect(fs.readFileSync(join(spoolDir, 'pending.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
  expect(fs.readdirSync(spoolDir).filter(name => name.includes('lock'))).toEqual([]);

  const token = join(root, 'home', 'token');
  writePrivateTokenFile(token, 'synthetic-token');
  expect(() => writePrivateTokenFile(token, 'other')).toThrow('Refusing to overwrite');
  expect(fs.readFileSync(token, 'utf8')).toBe('synthetic-token');

  const preview = join(root, 'home', 'preview.json');
  writeReconcilePreview(preview, { format_version: 1 });
  expect(() => writeReconcilePreview(preview, { format_version: 2 })).toThrow();
  expect(JSON.parse(fs.readFileSync(preview, 'utf8'))).toEqual({ format_version: 1 });
  expect(fs.readdirSync(join(root, 'home')).sort()).toEqual(['preview.json', 'token']);
});

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });

test('replacing the local writer credential leaves the new one in use, and keeps the old one beside it', () => inHome(async () => {
  noHardLinks();
  const old = await registerLocalWriter(engine, 'cli');
  const next = await registerLocalWriter(engine, 'cli', undefined, true);
  expect(await readLocalWriter(engine, 'cli')).toEqual(next);
  expect((await verifyLocalWriter(engine, next)).principal.id).toBe(next.id);
  await expect(verifyLocalWriter(engine, old)).rejects.toMatchObject({ code: 'permission_denied' });
  const kept = fs.readdirSync(persistenceHome()).filter(name => name.includes('.revoked.'));
  expect(kept).toHaveLength(1);
  expect(JSON.parse(fs.readFileSync(join(persistenceHome(), kept[0]!), 'utf8'))).toEqual(old);
}));
