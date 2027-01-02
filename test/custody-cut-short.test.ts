/** A restore that was cut short stays unfinished in every answer, and nothing is lost on a disk or in a store that is in trouble. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanMachines, folderStorage, machine, memoryStorage, owner, piped, tree, type Machine } from './helpers/custody-home.ts';
import { afterRestart, cutShort, followLine, kill, named, NAMED, PLAIN, ready, run, unfinished } from './helpers/custody-stopped.ts';
import { __setOwnerOnlyForTest, decidedElsewhere, listSharesRead, mountOf, requireOwnerOnly } from '../src/core/custody/owner-only.ts';
import { withPlatform } from './helpers/win32-flush-semantics.ts';
import { __setStatForTest } from '../src/core/custody/state.ts';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';
import { __setUnnamedForTest } from '../src/core/custody/unnamed.ts';

beforeEach(() => __setStatForTest(afterRestart));
afterEach(() => __setStatForTest(null));
afterEach(cleanMachines);

describe('a restore that was cut short', () => {
  test('status, doctor and the strict check call it unfinished from the first write on, until the same restore is done or the owner ends the notice', async () => {
    const a = machine(); const { key } = await a.init(); for (const id of ['one', 'two']) await a.run(['put', id, '--type', 'secret_file', '--stdin'], piped(`readable text of ${id}`));
    const kept = mkdtempSync(join(tmpdir(), 'custody-kept-')), file = join(kept, 'b.age'), other = join(kept, 'c.age'), source = (await a.run(['backup', '--out', file])).json.bundle_id; await a.run(['backup', '--out', other]);
    let exported = 0, settled = 0;
    for (const existing of [false, true]) for (const write of [false, true]) for (let at = 1; ; at++) {
      const m = machine(); if (existing) await m.init();
      const args = (from: string, folder: string) => ['restore', from, '--recovery-key-stdin', ...(write ? ['--write-files', join(m.root, folder)] : [])];
      const apply = async (from: string, folder: string) => [...args(from, folder), '--apply', '--expect', (await m.run(args(from, folder), piped(key))).json.hash];
      const { signal } = kill(m, String(at), await apply(file, 'opened'), key), files = join(m.root, 'opened', 'files');
      const row = { kind: 'restore', path: m.gbrain, keep: 'unfinished', source };
      if (!signal) { expect([at > 8, await cutShort(m)]).toEqual([true, []]); break; }
      // The first two steps write and sync the record itself, before anything else of the restore is there.
      if (at <= 2) { expect([at, readdirSync(m.gbrain).filter(name => name.startsWith('custody.new-')), existsSync(join(m.root, 'opened'))]).toEqual([at, [], false]); cleanMachines(); continue; }
      const left = await m.run(['status']);
      if (write && left.json.readable_pending && left.json.leftovers.length === 0) {
        // The restore is over and only the last write is missing, so its complete files are still named.
        exported++; expect([left.json.readable_pending, (await m.run(['status', '--require-protected'], { target: memoryStorage().target })).exit]).toEqual([join(m.root, 'opened'), 1]);
        await m.run(['auto-backup', 'off']); expect([existsSync(join(m.root, 'opened')), await cutShort(m)]).toEqual([true, []]); cleanMachines(); continue;
      }
      // Saved as done: it is not unfinished any more, and both files are whole.
      if (write && left.json.leftovers.every((item: any) => item.kind === 'readable_files')) { settled++; expect(left.json.leftovers.map((item: any) => item.path)).toEqual([join(m.root, 'opened')]); expect([readdirSync(files).map(name => readFileSync(join(files, name), 'utf8')).sort(), m.state().unverified.length]).toEqual([['readable text of one', 'readable text of two'], 2]); cleanMachines(); continue; }
      expect([existing, write, at, await cutShort(m), (await m.text(['doctor'])).out.includes(source)]).toEqual([existing, write, at, [row], true]);
      const strict = await m.run(['status', '--require-protected'], { target: memoryStorage().target }); expect([at, strict.exit, strict.json.code, strict.json.leftovers.some((item: any) => item.kind === 'restore')]).toEqual([at, 1, 'custody_not_protected', true]);
      await m.run(['auto-backup', 'off']); rmSync(join(m.root, 'opened'), { recursive: true, force: true });
      if (at % 3 === 0) { await m.run(['remove', '--leftover-notices']); expect(await cutShort(m)).toEqual([]); }
      else {
        // Another backup proves nothing about this one.
        expect([at, (await m.run(await apply(other, 'other'), piped(key))).exit, await cutShort(m)]).toEqual([at, 0, [row]]);
        expect([(await m.run(await apply(file, 'again'), piped(key))).exit, await cutShort(m)]).toEqual([0, []]);
      }
      cleanMachines();
    }
    expect([exported > 0, exported < 12, settled]).toEqual([true, true, 2]);
    rmSync(kept, { recursive: true });
  }, 600_000);

  test('a restore of one credential does not finish the restore of all of them', async () => {
    const a = machine(); const { key } = await a.init(); for (const id of ['one', 'two']) await a.run(['put', id, '--type', 'secret_file', '--stdin'], piped(`readable text of ${id}`));
    const m = machine(), file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
    const restore = async (...only: string[]) => { const args = ['restore', file, '--recovery-key-stdin', ...(only.length ? ['--only', only.join(',')] : [])]; return [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash]; };
    expect(kill(m, 'new_ready', await restore(), key).signal).toBe('SIGKILL');
    expect([(await m.run(await restore('one'), piped(key))).exit, (await cutShort(m)).length]).toEqual([0, 1]);
    expect([(await m.run(await restore(), piped(key))).exit, await cutShort(m)]).toEqual([0, []]);
    expect(kill(m, 'delete', await restore('one'), key).signal).toBe('SIGKILL'); expect((await cutShort(m)).length).toBe(1);
    expect([(await m.run(await restore('one', 'two'), piped(key))).exit, await cutShort(m)]).toEqual([0, []]);
  });

  test('a restore of an empty backup with --write-files is finished when it says so', async () => {
    const a = machine(), { key } = await a.init(), m = machine(), file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
    const args = ['restore', file, '--recovery-key-stdin', '--write-files', join(m.root, 'opened')], done = await m.run([...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash], piped(key));
    expect([done.exit, m.state().readable_pending, (await m.run(['doctor'])).json.findings.filter((item: any) => item.code === 'custody_restore_partial')]).toEqual([0, null, []]);
  });

  test('a restore that fails and says so leaves no such notice', async () => {
    const { m, key, folder, args, apply } = await ready();
    expect(run(m, 'ENOSPC', 1, await apply(), key).status).toBe(1);
    expect([existsSync(folder), await cutShort(m), args.length]).toEqual([false, [], 5]);
  });
});

describe('a disk that does not keep a file to its owner', () => {
  afterEach(() => __setOwnerOnlyForTest(null));
  test('Windows explains how to use WSL before creating a probe file', () => {
    const { root } = machine(), before = readdirSync(root), steps: string[] = [];
    __setChangeStepForTest(step => steps.push(step));
    try {
      withPlatform('win32', () => {
        expect(() => requireOwnerOnly(join(root, 'recovery.key'), 'recovery-out')).toThrow(expect.objectContaining({ reason: 'not_owner_only', suggestion: expect.stringContaining('WSL') }));
      });
    } finally { __setChangeStepForTest(null); }
    expect(steps).toEqual([]);
    expect(readdirSync(root)).toEqual(before);
  });

  test('no key and no readable secret is written there, whatever the reason, and an encrypted backup is', async () => {
    const m = machine(), { key } = await m.init(); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    const file = join(m.root, 'o', 'b.age'); await m.run(['backup', '--out', file]);
    const other = machine(), at = (name: string) => join(m.root, name), there = (name: string) => join(other.root, name), restore = ['restore', file, '--recovery-key-stdin'], { hash } = (await other.run(restore, piped(key))).json;
    for (const problem of ['windows', 'other_owner', 'modes_ignored', 'owners_ignored', 'shared_by_list', 'decided_elsewhere', 'unknown'] as const) {
      __setOwnerOnlyForTest(problem);
      const before = [tree(m.root), tree(other.root)];
      const cases: Array<[Machine, string[], string]> = [
        [other, ['init', '--recovery-out', there('r.key')], 'recovery-out'], [m, ['init', '--start-over', '--recovery-out', at('s.key')], 'recovery-out'], [m, ['init', '--start-over', '--use-existing', '--recovery-key-stdin'], 'machine-key'],
        [m, ['recovery', 'rotate', '--recovery-key-stdin', '--recovery-out', at('n.key')], 'recovery-out'], [m, ['machine-key', 'new', '--recovery-key-stdin'], 'machine-key'], [m, ['recovery', 'confirm', '--recovery-key-stdin'], 'temporary'],
        [m, ['get', 'one', '--recovery-key-stdin', '--out', at('one')], 'out'], [other, [...restore, '--write-files', there('opened')], 'out'], [other, [...restore, '--apply', '--expect', hash], 'machine-key'],
      ];
      for (const [who, words, field] of cases) {
        const { exit, json } = await who.run(words, { ...piped(key), target: memoryStorage().target });
        expect([problem, words.slice(0, 2), exit, json.code, json.reason, json.changed, json.detail?.field ?? json.field]).toEqual([problem, words.slice(0, 2), 2, 'custody_destination_unsafe', 'not_owner_only', 'nothing', field]);
      }
      expect([tree(m.root), tree(other.root)].map(text => text.split('\n').filter(row => !/custody-unfinished|\.gbrain$/.test(row)))).toEqual(before.map(text => text.split('\n').filter(row => !/custody-unfinished|\.gbrain$/.test(row))));
      const said = await other.text(['init', '--recovery-out', there('r.key')]);
      for (const way of problem === 'windows' ? ['Linux or macOS', 'WSL'] : ['password manager', 'encrypted disk that keeps permissions', 'USB drive']) expect(said.err).toContain(way);
      expect((await m.run(['backup', '--out', at(`o/${problem}.age`)])).exit).toBe(0);
      expect([problem, readdirSync(at('o')).filter(name => name.startsWith('.')), (await m.run(['status'])).json.leftovers]).toEqual([problem, [], []]);
    }
  }, 60_000);

  test('a disk of Windows or of another computer is known by its mount, the innermost one', () => {
    const table = ['/dev/sda / ext4 rw 0 0', 'C:\\134 /mnt/c 9p rw,aname=drvfs;path=C:\\;uid=1000;metadata 0 0', '//server/x /mnt/my\\040share cifs rw,vers=3.1.1 0 0', 'tmpfs /mnt/c/memory tmpfs rw 0 0', 'none /gofer 9p rw,trans=fd 0 0', 'server:/x /nfs nfs4 rw 0 0', 'share /shared virtiofs rw 0 0', 'a /f1 fuse.x rw,user_id=0,allow_other 0 0', 'b /f2 fuseblk rw,default_permissions,allow_other 0 0', 'c /f3 fuse.x rw,user_id=1000 0 0'].join('\n');
    const says = (path: string) => { const mount = mountOf(path, table)!; return [mount.kind, decidedElsewhere(mount)]; };
    expect([['/home/a'], ['/mnt/c/Users/a'], ['/mnt/c/memory/a'], ['/mnt/my share/a'], ['/mnt/cc'], ['/gofer/a'], ['/nfs/a'], ['/shared/a'], ['/f1/a'], ['/f2/a'], ['/f3/a']].map(([path]) => says(path!))).toEqual([['ext4', false], ['9p', true], ['tmpfs', false], ['cifs', true], ['ext4', false], ['9p', true], ['nfs4', false], ['virtiofs', true], ['fuse.x', true], ['fuseblk', false], ['fuse.x', false]]);
    expect(decidedElsewhere(mountOf('/home/a', 'root / virtiofs rw 0 0')!)).toBe(false);
  });

  test('a version 4 list of a network disk counts when it lets someone else read', () => {
    const list = (...rows: Array<[number, number, string]>) => Buffer.concat([rows.length, ...rows.flatMap(([kind, mask, who]) => [kind, 0, mask, who.length, Buffer.from(who.padEnd(Math.ceil(who.length / 4) * 4, '\0'))])].map(item => { if (typeof item !== 'number') return item; const word = Buffer.alloc(4); word.writeUInt32BE(item); return word; }));
    expect([list([0, 0x1601bf, 'OWNER@'], [0, 0x120088, 'GROUP@'], [0, 0x120088, 'EVERYONE@']), list([0, 0x1601bf, 'OWNER@'], [0, 0x1200a9, 'bob@example']), list([1, 0x1, 'bob@example'], [0, 0x3, 'OWNER@']), list([0, 1, 'EVERYONE@']), list()].map(listSharesRead)).toEqual([false, true, false, true, false]);
  });

  test('an encrypted backup also goes to a disk that has no unnamed files, whole or not at all', async () => {
    const m = machine(); await m.init(); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    mkdirSync(join(m.root, 'usb')); let stayed = 0;
    const hidden = (of: Machine): string[] => readdirSync(join(of.root, 'usb')).filter(name => name.startsWith('.')).map(name => join(of.root, 'usb', name));
    for (let at = 1; ; at++) {
      const out = join(m.root, 'usb', `${at}.age`), { signal, exit } = kill(m, String(at), ['backup', '--out', out], '', NAMED);
      if (existsSync(out)) expect(readFileSync(out).length).toBeGreaterThan(1000);
      if (!signal) { expect([exit, at > 5, existsSync(out)]).toEqual([0, true, true]); break; }
      await m.run(['auto-backup', 'off']);
      const [left] = hidden(m); if (left) { stayed++; await named(m, [{ kind: 'temporary_file', path: left }]); await followLine(m, left); await m.run(['auto-backup', 'off']); await named(m, []); }
      expect([at, hidden(m)]).toEqual([at, []]);
    }
    expect(stayed).toBeGreaterThan(3);
    const last = join(m.root, 'usb', 'last.age'); expect([(await m.run(['backup', '--out', last])).exit, (await m.run(['backup', '--out', last])).json.code]).toEqual([0, 'custody_destination_exists']);
  }, 60_000);
});

describe('cleaning up when the store itself is in trouble', () => {
  test('a record whose key does not fit its own id never makes the key in use look unneeded', async () => {
    const m = machine(), { key } = await m.init(), path = join(m.custody, 'state.json'); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    expect(kill(m, 'committed', ['machine-key', 'new', '--recovery-key-stdin'], key).signal).toBe('SIGKILL');
    const good = readFileSync(path, 'utf8'), { id, path: used } = m.state().machine_key, last = id.at(-1) === '0' ? '1' : '0'; writeFileSync(path, good.replace(`"${id}"`, `"${id.slice(0, -1)}${last}"`), { mode: 0o600 });
    for (const command of ['status', 'doctor']) { const said = await m.text([command]), all = said.out + said.err; expect([command, all.includes(used), all.includes('Nothing here needs that key')]).toEqual([command, true, false]); }
    for (const command of [['remove', '--leftover-notices'], ['auto-backup', 'off'], ['machine-key', 'new', '--recovery-key-stdin']]) { await m.run(command, piped(key)); expect([command, existsSync(used)]).toEqual([command, true]); }
    writeFileSync(path, good, { mode: 0o600 }); expect((await m.run(['get', 'one', '--out', join(m.root, 'got')], owner)).exit).toBe(0);
  });

  test('starting over from a record that cannot be trusted still names the readable files on its list', async () => {
    for (const how of ['mode', 'id']) {
      const { m, folder, key, apply } = await ready(), path = join(m.custody, 'state.json'); expect(kill(m, 'exported', await apply(), key).signal).toBe('SIGKILL');
      const { id } = m.state().machine_key; if (how === 'mode') chmodSync(path, 0o640); else writeFileSync(path, readFileSync(path, 'utf8').replace(`"${id}"`, `"${id.slice(0, -1)}${id.at(-1) === '0' ? '1' : '0'}"`), { mode: 0o600 });
      expect((await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
      const said = await m.text(['remove', '--leftover-notices']); expect([how, said.out.includes(join(folder, 'files', 'file-0')) || (await m.text(['status'])).out.includes(join(folder, 'files', 'file-0'))]).toEqual([how, true]);
      expect((await m.run(['status'])).json.readable_pending).toBe(folder); cleanMachines();
    }
  });

  test('a new key that does not read back stays, and is named with the line that deletes it', async () => {
    const keys = (m: Machine): string[] => existsSync(m.keys) ? readdirSync(m.keys) : [];
    for (const command of [['machine-key', 'new', '--recovery-key-stdin'], ['recovery', 'rotate', '--recovery-key-stdin', '--recovery-out', 'next.key'], ['init', '--recovery-out', 'next.key']]) for (const disk of [PLAIN, NAMED]) {
      const m = machine(), { key } = command[0] === 'init' ? { key: '' } : await m.init(), before = keys(m), next = join(m.root, 'next.key'); if (disk === NAMED) __setUnnamedForTest(false);
      __setChangeStepForTest(step => { if (/^check .*\.key$/.test(step)) throw Object.assign(new Error('stub'), { code: 'EIO' }); });
      const done = await m.run(command.map(word => word === 'next.key' ? next : word), piped(key)); __setChangeStepForTest(null); __setUnnamedForTest(true);
      const left = command[0] === 'machine-key' ? keys(m).filter(name => !before.includes(name)).map(name => join(m.keys, name)) : [next];
      expect([command, done.exit, left.length, left.every(path => existsSync(path) && done.out.includes(`rm -- ${path}`)), keys(m).length]).toEqual([command, 1, 1, true, before.length + (command[0] === 'machine-key' ? 1 : 0)]);
      await m.run(['auto-backup', 'off']); await m.run(['remove', '--leftover-notices']); await named(m, left.map(path => ({ kind: command[0] === 'machine-key' ? 'machine_key' : 'recovery_key', path })));
      for (const path of left) rmSync(path); await m.run(['remove', '--leftover-notices']); expect([(await m.run(['status'])).json.leftovers, unfinished(m)]).toEqual([[], []]); cleanMachines();
    }
  });

  test('the temporary folder of a killed backup is named with a damaged record, a missing machine key or an unfinished start-over, and never deleted', async () => {
    for (const how of ['damaged', 'no key', 'switch']) {
      const m = machine(), { key } = await m.init(), out = join(m.root, 'o', 'c.age');
      await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
      expect(kill(m, `place ${out}`, ['backup', '--out', out], key).signal).toBe('SIGKILL');
      const records = join(m.gbrain, 'custody-unfinished'), aside = join(m.root, 'aside'), all = () => tree(join(m.root, 'o')), left = all(), folder = join(m.root, 'o', readdirSync(join(m.root, 'o'))[0]!); expect(readdirSync(folder)).toEqual(['file']);
      if (how === 'damaged') writeFileSync(join(m.custody, 'state.json'), '{');
      if (how === 'no key') rmSync(m.keys, { recursive: true });
      if (how === 'switch') { renameSync(records, aside); expect(kill(m, 'switch_recorded', ['init', '--start-over', '--use-existing', '--recovery-key-stdin'], key).signal).toBe('SIGKILL'); rmSync(records, { recursive: true, force: true }); renameSync(aside, records); }
      for (const command of [['doctor'], ['remove', '--leftover-notices'], ['auto-backup', 'off']]) { const said = await m.text(command); expect([how, command, (said.out + said.err).includes(`rm -r -- ${folder}`), all()]).toEqual([how, command, true, left]); }
      expect([how, (await m.run(['remove', '--leftover-notices'])).exit === 0]).toEqual([how, false]);
      cleanMachines();
    }
  });

  test('the trial restore is found again when the temporary folder is reached through a link', async () => {
    const m = machine(), { key } = await m.init(), storage = join(m.root, 'storage'), real = join(m.root, 'real'), link = join(m.root, 'link'); mkdirSync(real); symlinkSync(real, link);
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one')); await m.run(['backup', '--to-storage'], { target: folderStorage(storage) });
    expect(kill(m, 'new_published', ['recovery', 'confirm', '--recovery-key-stdin'], key, PLAIN, { CUSTODY_TEST_STORAGE: storage, TMPDIR: link }).signal).toBe('SIGKILL');
    const [left] = readdirSync(real); expect(left).toMatch(/^gbrain-custody-proof-/);
    await named(m, [{ kind: 'trial_restore', path: join(real, left!) }]);
    await followLine(m, join(real, left!)); await m.run(['auto-backup', 'off']);
    expect([readdirSync(real), unfinished(m)]).toEqual([[], []]);
  });
});
