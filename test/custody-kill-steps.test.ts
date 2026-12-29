/** What a kill can leave at any step of a restore, a `get`, a first start or a new key: whole files only, named by every command and deleted by none. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanMachines, machine, owner, piped, tree } from './helpers/custody-home.ts';
import { afterRestart, bare, followLine, found, get, keyFiles, kill, named, NAMED, PLAIN, twoSmall, unfinished, whole } from './helpers/custody-stopped.ts';
import { __setStatForTest } from '../src/core/custody/state.ts';
import { __setUnnamedForTest } from '../src/core/custody/unnamed.ts';

beforeEach(() => __setStatForTest(afterRestart));
afterEach(() => __setStatForTest(null));
afterEach(cleanMachines);

/** A process that is killed can't clean up. So the destination is searched after a kill at every single step. */
describe('a forced kill at every step', () => {
  test('restore --write-files leaves readable text only between the first name and the end, and one line deletes it', async () => {
    const { key, bytes } = await twoSmall();
    const prepare = async () => {
      const m = machine(), file = join(m.root, 'b.age'), folder = join(m.root, 'opened'); writeFileSync(file, bytes);
      const args = ['restore', file, '--recovery-key-stdin', '--write-files', folder];
      return { m, folder, apply: [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash] };
    };
    const whole = await prepare(), { steps, exit } = kill(whole.m, '0', whole.apply, key);
    expect(exit).toBe(0);
    const names = steps.flatMap((step, at) => step.startsWith('name ') && step.includes('/files/') ? [at + 1] : []);
    expect([names.length, names[1]! - names[0]!, steps.filter(step => step.startsWith('write ') && step.includes('/files/') && step.endsWith(' unnamed')).length]).toEqual([2, 1, 2]);
    for (let at = 1; at <= steps.length; at++) {
      const { m, folder, apply } = await prepare();
      expect(kill(m, String(at), apply, key).signal).toBe('SIGKILL');
      const left = found(m), files = join(folder, 'files');
      expect([steps[at - 1], left]).toEqual([steps[at - 1], at <= names[0]! ? [] : at === names[1] ? [join(files, 'one')] : [join(files, 'one'), join(files, 'two')]]);
      // The restore was saved as done, but nobody was told where its files are. So they are named until they are gone.
      if (steps[at - 1] === 'settled') { await named(m, [{ kind: 'readable_files', path: folder }]); await followLine(m, folder); }
      else if (left.length > 0) {
        const { notices } = (await m.run(['list'])).json;
        expect(notices.find((item: any) => item.code === 'custody_restore_partial').detail).toEqual({ folder, files: left, fix: null });
        for (const command of [['auto-backup', 'off'], ['remove', '--leftover-notices']]) { await m.run(command); expect([at, found(m)]).toEqual([at, left]); }
        await followLine(m, folder);
      }
      expect([found(m), existsSync(folder) && left.length > 0]).toEqual([[], false]);
      cleanMachines();
    }
  }, 180_000);

  test('restore --write-files and get --out are refused on a disk without unnamed files, before anything is written', async () => {
    const { key, bytes } = await twoSmall();
    for (const kind of ['a new machine', 'a machine with a store']) {
      const m = machine(), file = join(m.root, 'b.age'), folder = join(m.root, 'opened'); writeFileSync(file, bytes);
      if (kind !== 'a new machine') { await m.run(['init', '--use-existing', '--recovery-key-stdin'], piped(key)); await m.run(['put', 'own', '--type', 'secret_file', '--stdin'], piped('readable text of own')); }
      const plain = ['restore', file, '--recovery-key-stdin'], args = [...plain, '--write-files', folder], { hash } = (await m.run(args, piped(key))).json, out = join(m.root, 'out'), before = tree(m.root);
      const refused: string[][] = [args, [...args, '--apply', '--expect', hash], ...(kind === 'a new machine' ? [] : [['get', 'own', '--recovery-key-stdin', '--out', out]])];
      __setUnnamedForTest(false);
      try {
        for (const words of refused) {
          const { exit, json } = await m.run(words, piped(key));
          expect([kind, words.slice(0, 2), exit, json.code, json.reason, json.changed]).toEqual([kind, words.slice(0, 2), 2, 'custody_destination_unsafe', 'no_unnamed_files', 'nothing']);
          const { err } = await m.text(words, piped(key)); for (const way of ['Choose a folder on another disk of this computer.', 'Inside a container, use a mounted volume.', '/dev/shm']) expect(err).toContain(way);
        }
        expect(tree(m.root)).toBe(before);
        expect((await m.run([...plain, '--apply', '--expect', (await m.run(plain, piped(key))).json.hash], piped(key))).exit).toBe(0);
      } finally { __setUnnamedForTest(true); }
      expect((await get(m, 'one', key, out)).exit).toBe(0);
    }
  }, 60_000);

  test('get --out leaves nothing, or the whole file that was asked for', async () => {
    const { key, bytes } = await twoSmall();
    for (let at = 1; ; at++) {
      const m = machine(), file = join(m.root, 'b.age'), folder = join(m.root, 'out'), out = join(folder, 'file'); writeFileSync(file, bytes); mkdirSync(folder);
      const restore = ['restore', file, '--recovery-key-stdin']; await m.run([...restore, '--apply', '--expect', (await m.run(restore, piped(key))).json.hash], piped(key));
      const accept = ['accept', 'one', '--owner-checked']; await m.run([...accept, '--apply', '--expect', (await m.run(accept)).json.hash], owner);
      const { signal } = kill(m, String(at), ['get', 'one', '--recovery-key-stdin', '--out', out], key);
      const left = found(m);
      if (!signal) { expect([at > 3, left]).toEqual([true, [out]]); break; }
      expect([at, left, readdirSync(folder)]).toEqual([at, existsSync(out) ? [out] : [], existsSync(out) ? ['file'] : []]);
      if (existsSync(out)) expect(readFileSync(out, 'utf8')).toBe('readable text of one');
      await named(m, []);
      await m.run(['auto-backup', 'off']); await m.run(['remove', '--leftover-notices']); expect([at, found(m), unfinished(m)]).toEqual([at, left, []]);
      cleanMachines();
    }
  }, 180_000);

  for (const disk of [PLAIN, NAMED]) test(`init leaves whole key files only${disk.length ? ', on a disk without unnamed files,' : ''} and no command deletes one`, async () => {
    let empty = 0;
    for (let at = 1; ; at++) {
      const m = machine(), first = join(m.root, 'first.key'), second = join(m.root, 'second.key');
      const { signal } = kill(m, String(at), ['init', '--recovery-out', first], '', disk), left = keyFiles(m);
      expect([at, left.filter(path => !whole(path)), left.length <= 2]).toEqual([at, [], true]);
      if (!signal) { expect([at > 8, left.length, empty > 0]).toEqual([true, 2, disk === NAMED]); break; }
      const kept = existsSync(first) ? readFileSync(first, 'latin1') : null, ready = existsSync(join(m.custody, 'state.json')), unused = existsSync(m.keys) ? readdirSync(m.keys).map(name => join(m.keys, name)) : [];
      await named(m, ready ? [] : [...(kept === null ? [] : [{ kind: 'recovery_key', path: first, ...bare(first) }]), ...unused.map(path => ({ kind: 'machine_key', path, ...bare(path) }))]);
      if (!ready) expect((await m.run(['init', '--recovery-out', second])).exit).toBe(0);
      else await m.run(['auto-backup', 'off']);
      // gbrain never deletes a key file, also not one that nothing needs.
      expect(ready || unused.every(path => existsSync(path))).toBe(true);
      if (!ready) for (const path of unused) { if (bare(path).keep) empty++; rmSync(path); }
      expect([at, existsSync(first) ? readFileSync(first, 'latin1') : null, readdirSync(m.keys)]).toEqual([at, kept, [`${m.state().machine_key.id}.key`]]);
      await named(m, ready || kept === null ? [] : [{ kind: 'recovery_key', path: first, ...bare(first) }]);
      rmSync(first, { force: true }); await m.run(['auto-backup', 'off']);
      expect([at, unfinished(m)]).toEqual([at, []]);
      cleanMachines();
    }
  }, 180_000);

  for (const disk of [PLAIN, NAMED]) test(`a new machine or recovery key${disk.length ? ', on a disk without unnamed files,' : ''} is whole or absent, and every credential still opens`, async () => {
    for (const change of [['machine-key', 'new'], ['recovery', 'rotate']]) for (let at = 1; ; at++) {
      const m = machine(), { key } = await m.init(), next = join(m.root, 'next.key'), before = m.state().machine_key.id;
      await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
      const { signal } = kill(m, String(at), [...change, '--recovery-key-stdin', ...(change[0] === 'recovery' ? ['--recovery-out', next] : [])], key, disk);
      expect([change, at, keyFiles(m).filter(path => !whole(path)), found(m)]).toEqual([change, at, [], []]);
      // The empty file of the disk check is the one thing that nothing names. It holds nothing.
      for (const name of readdirSync(m.keys).filter(item => item.endsWith('.tmp'))) { expect([change, disk, statSync(join(m.keys, name)).size]).toEqual([change, NAMED, 0]); rmSync(join(m.keys, name)); }
      const { machine_key: now, recovery } = m.state(), extra = readdirSync(m.keys).filter(name => name !== `${before}.key` && name !== `${now.id}.key`);
      await named(m, [...extra.map(name => ({ kind: 'machine_key', path: join(m.keys, name), ...bare(join(m.keys, name)) })), ...(existsSync(next) && recovery.written_to !== next ? [{ kind: 'recovery_key', path: next, ...bare(next) }] : [])]);
      await m.run(['auto-backup', 'off']);
      for (const name of extra) if (name !== `${m.state().machine_key.id}.key`) { expect(existsSync(join(m.keys, name))).toBe(true); rmSync(join(m.keys, name)); }
      const { machine_key: used } = m.state();
      expect([change, at, readdirSync(m.keys).sort()]).toEqual([change, at, [...new Set([before, used.id])].map(id => `${id}.key`).sort()]);
      const out = join(m.root, 'read'); await m.run(['get', 'one', '--out', out], owner);
      expect(readFileSync(out, 'utf8')).toBe('readable text of one');
      if (!signal) { expect(at).toBeGreaterThan(8); break; }
      cleanMachines();
    }
  }, 240_000);
});
