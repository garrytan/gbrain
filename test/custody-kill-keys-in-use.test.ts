/** A kill at any step never makes a key that is in use look unneeded, and what it leaves is named and stays. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanMachines, findLeaks, folderStorage, machine, memoryStorage, owner, piped, tree } from './helpers/custody-home.ts';
import { afterRestart, confirmIn, followLine, found, keyFiles, kill, named, PLAIN, ready, unfinished, whole } from './helpers/custody-stopped.ts';
import { machineKeyIdOf, newIdentity, recipientOf } from '../src/core/custody/envelope.ts';
import { __setStatForTest, stampedName } from '../src/core/custody/state.ts';

beforeEach(() => __setStatForTest(afterRestart));
afterEach(() => __setStatForTest(null));
afterEach(cleanMachines);

/** A process that is killed can't clean up. So the destination is searched after a kill at every single step. */
describe('a forced kill at every step', () => {
  test('a key that is in use is never called unneeded, at any moment around the commit, by any command, also when gbrain cannot tell', async () => {
    const CHANGES = [['init', '--recovery-out'], ['init', '--start-over', '--recovery-out'], ['recovery', 'rotate', '--recovery-key-stdin', '--recovery-out'], ['machine-key', 'new', '--recovery-key-stdin']];
    for (const change of CHANGES) {
      let committed = 0;
      for (let at = 1; ; at++) {
        const m = machine(), fresh = change.length === 2, { key } = fresh ? { key: '' } : await m.init(), next = join(m.root, 'next.key'), old = readdirSync(existsSync(m.keys) ? m.keys : m.root).filter(name => /^mk_/.test(name));
        if (!fresh) await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
        const { signal } = kill(m, String(at), [...change, ...(change.at(-1) === '--recovery-out' ? [next] : [])], key);
        // What the next writing command really uses decides, and not what gbrain says about it.
        const first = join(m.root, 'first-home'); renameSync(m.gbrain, first); cpSync(first, m.gbrain, { recursive: true }); const keysCopy = join(m.root, 'keys-copy'); if (existsSync(m.keys)) cpSync(m.keys, keysCopy, { recursive: true });
        await m.run(['auto-backup', 'off']);
        const used = existsSync(join(m.custody, 'state.json')) ? m.state() : null;
        rmSync(m.gbrain, { recursive: true }); renameSync(first, m.gbrain);
        if (existsSync(keysCopy)) { rmSync(m.keys, { recursive: true, force: true }); cpSync(keysCopy, m.keys, { recursive: true }); rmSync(keysCopy, { recursive: true }); }
        const live = [...(used ? [used.machine_key.path] : []), ...(used?.recovery.written_to === next ? [next] : [])];
        if (live.includes(next) || live.some(path => !old.some(name => path.endsWith(name)))) committed++;
        const records = unfinished(m).filter(name => name.endsWith('.json'));
        for (const command of [['list'], ['status'], ['doctor'], ['remove', '--leftover-notices'], ['auto-backup', 'off']]) {
          const { json } = await m.run(command), said = await m.text(command), all = said.out + said.err;
          for (const path of live) expect([change, at, command, existsSync(path), [...(json.leftovers ?? []), ...(json.notices ?? []).filter((item: any) => item.code.startsWith('custody_leftover')).map((item: any) => item.detail)].some((item: any) => item.path === path), new RegExp(`${path}[^\\n]*(?:never deletes|To delete it)|(?:needs? that key|deleted now)[^\\n]*${path}`).test(all)]).toEqual([change, at, command, true, false, false]);
        }
        if (used) { const out = join(m.root, 'read'); if (!fresh && change[1] !== '--start-over') { expect((await m.run(['get', 'one', '--out', out], owner)).exit).toBe(0); rmSync(out); } }
        // The same moment with a record of the store that can't be read: every key stays, and gbrain says that it can't tell.
        if (used && signal && records.length > 0 && live.length > 0) {
          const lines = JSON.stringify(change[0] === 'machine-key' ? { machine_key: { id: used.machine_key.id, path: used.machine_key.path } } : { recovery_key: { id: used.recovery.recovery_id, path: next } }), path = change[0] === 'machine-key' ? used.machine_key.path : next;
          if (existsSync(path) && existsSync(join(m.custody, 'state.json')) && (change[0] === 'machine-key' || used.recovery.written_to === next)) {
            writeFileSync(join(m.gbrain, 'custody-unfinished', `${stampedName({ home: m.gbrain })}.json`), lines, { mode: 0o600 }); writeFileSync(join(m.custody, 'state.json'), '{', { mode: 0o600 });
            for (const command of [['doctor'], ['auto-backup', 'off'], ['remove', '--leftover-notices'], ['doctor']]) {
              const said = await m.text(command), all = said.out + said.err;
              expect([change, at, command, existsSync(path), all.includes(path), all.includes('cannot tell whether a store here uses it'), all.includes('Keep that file.')]).toEqual([change, at, command, true, true, true, true]);
            }
          }
        }
        if (!signal) { expect([change, at > 4, committed > 1]).toEqual([change, true, true]); break; }
        cleanMachines();
      }
    }
  }, 600_000);

  test('a key that a store moved aside may need is kept, also when the record of that store cannot be read', async () => {
    const m = machine(), { key } = await m.init(), old = m.state().machine_key;
    expect((await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
    const aside = join(m.gbrain, readdirSync(m.gbrain).find(name => name.startsWith('custody.old-'))!), record = join(m.gbrain, 'custody-unfinished', `${stampedName({ home: m.gbrain })}.json`);
    const stale = () => { mkdirSync(join(m.gbrain, 'custody-unfinished'), { mode: 0o700, recursive: true }); writeFileSync(record, JSON.stringify({ machine_key: { id: old.id, path: old.path } }), { mode: 0o600 }); };
    stale(); await named(m, []);
    await m.run(['auto-backup', 'off']); expect([existsSync(old.path), existsSync(record)]).toEqual([true, false]);
    stale(); writeFileSync(join(aside, 'state.json'), '{');
    for (const command of [['auto-backup', 'off'], ['remove', '--leftover-notices']]) { const said = await m.text(command); expect([existsSync(old.path), existsSync(record), (said.out + said.err).includes('Keep that file.')]).toEqual([true, true, true]); }
    await named(m, [{ kind: 'machine_key', path: old.path, keep: 'unknown_use' }]);
  });

  test.skipIf(!existsSync('/dev/shm'))('an unused key on another disk than the home is named and never deleted', async () => {
    const m = machine(); await m.init(); const other = mkdtempSync('/dev/shm/custody-key-'), path = join(other, 'mk.key'), line = `${await newIdentity()}\n`, id = machineKeyIdOf(await recipientOf(line.trim()));
    try {
      mkdirSync(join(m.gbrain, 'custody-unfinished'), { mode: 0o700, recursive: true }); writeFileSync(path, line, { mode: 0o600 }); writeFileSync(join(m.gbrain, 'custody-unfinished', `${stampedName({ home: m.gbrain })}.json`), JSON.stringify({ machine_key: { id, path } }), { mode: 0o600 });
      await m.run(['auto-backup', 'off']); await named(m, [{ kind: 'machine_key', path, keep: 'other_disk' }]);
      await m.run(['remove', '--leftover-notices']); await named(m, []); expect(readFileSync(path, 'utf8')).toBe(line);
    } finally { rmSync(other, { recursive: true }); }
  });

  test('a key file that is not whole is named until the owner deletes it, and its record stays', async () => {
    const m = machine(); await m.init();
    const cut = join(m.keys, 'mk_0123456789abcdef.key'), record = join(m.gbrain, 'custody-unfinished', `${stampedName({ home: m.gbrain })}.json`);
    mkdirSync(join(m.gbrain, 'custody-unfinished'), { mode: 0o700, recursive: true });
    writeFileSync(cut, 'AGE-SECRET-KEY-PQ-1QQ', { mode: 0o600 }); writeFileSync(record, JSON.stringify({ machine_key: { id: 'mk_0123456789abcdef', path: cut } }), { mode: 0o600 });
    for (const command of [['auto-backup', 'off'], ['remove', '--leftover-notices'], ['auto-backup', 'off']]) {
      const said = await m.text(command);
      expect([command, (said.out + said.err).includes(cut), (said.out + said.err).includes('not whole'), existsSync(cut), existsSync(record)]).toEqual([command, true, true, true, true]);
    }
    await named(m, [{ kind: 'machine_key', path: cut, keep: 'cut_off' }]);
    expect((await m.run(['status', '--require-protected'], { target: memoryStorage().target })).json.leftovers).toEqual([{ kind: 'machine_key', path: cut, keep: 'cut_off' }]);
    rmSync(cut); await m.run(['auto-backup', 'off']);
    expect(unfinished(m)).toEqual([]);
  });

  test('a preview changes nothing at all, and names what is left', async () => {
    const { m, key, folder, args } = await ready(), out = join(m.root, 'o', 'c.age');
    await m.run(args.slice(0, -2).concat('--apply', '--expect', (await m.run(args.slice(0, -2), piped(key))).json.hash), piped(key));
    const yes = ['accept', 'file-0', '--owner-checked']; await m.run([...yes, '--apply', '--expect', (await m.run(yes)).json.hash], owner);
    expect(kill(m, `place ${out}`, ['backup', '--out', out], key).signal).toBe('SIGKILL');
    const before = tree(m.root), left = join(m.root, 'o', readdirSync(join(m.root, 'o'))[0]!); expect([left, readdirSync(left)]).toEqual([expect.stringMatching(/\/\.gbrain-custody-[0-9a-f]{16}$/), ['file']]);
    for (const command of [args, ['accept', 'file-1'], ['remove', 'file-0'], ['backup', '--list'], ['list']]) { const { json } = await m.run(command, { ...piped(key), target: memoryStorage().target }); expect([command[0], tree(m.root), json.code ?? null, json.notices.some((item: any) => item.detail?.path === left)]).toEqual([command[0], before, null, true]); }
    expect(existsSync(folder)).toBe(false);
  }, 60_000);

  test('starting over leaves the old machine key, the new one or both, and names every other one', async () => {
    for (let at = 1; ; at++) {
      const m = machine(), { key } = await m.init(), before = m.state().machine_key.id;
      const { signal } = kill(m, String(at), ['init', '--start-over', '--use-existing', '--recovery-key-stdin'], key);
      expect([at, keyFiles(m).filter(path => !whole(path))]).toEqual([at, []]);
      const said = await m.run(['auto-backup', 'off']), used = [before, m.state().machine_key.id].map(id => `${id}.key`);
      expect([at, used.every(name => existsSync(join(m.keys, name))), readdirSync(m.keys).filter(name => !used.includes(name) && !said.out.includes(`rm -- ${join(m.keys, name)}`))]).toEqual([at, true, []]);
      if (!signal) { expect(at).toBeGreaterThan(4); break; }
      cleanMachines();
    }
  }, 180_000);

  test('the trial restore keeps its key and copies in one private folder, which stays until the owner deletes it, and the next trial makes a new one', async () => {
    let seen = 0;
    for (let at = 1; ; at++) {
      const m = machine(), { key, keyFile } = await m.init(), temporary = join(m.root, 'temporary'), storage = join(m.root, 'storage'); rmSync(keyFile); mkdirSync(temporary);
      await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
      expect((await m.run(['backup', '--to-storage'], { target: folderStorage(storage) })).json).toMatchObject({ ok: true });
      const { signal } = kill(m, String(at), ['recovery', 'confirm', '--recovery-key-stdin'], key, PLAIN, { CUSTODY_TEST_STORAGE: storage, TMPDIR: temporary });
      const proofs = () => readdirSync(temporary).filter(name => name.startsWith('gbrain-custody-proof-'));
      seen += proofs().length;
      expect([at, proofs().map(name => statSync(join(temporary, name)).mode & 0o777), keyFiles(m).filter(path => !whole(path)), found(m)]).toEqual([at, proofs().map(() => 0o700), [], []]);
      const left = proofs().map(name => join(temporary, name)), before = tree(temporary);
      await named(m, left.map(path => ({ kind: 'trial_restore', path })));
      for (const command of [['auto-backup', 'off'], ['remove', '--leftover-notices']]) { await m.run(command); expect([at, command, tree(temporary)]).toEqual([at, command, before]); }
      const strict = await m.run(['status', '--require-protected'], { target: folderStorage(storage) });
      expect([at, left.length === 0 || strict.exit === 1, strict.json.leftovers.map((item: any) => item.path)]).toEqual([at, true, left]);
      if (left.length > 0) {
        // The next trial takes a new folder, deletes only that one, and names the old one.
        const next = await confirmIn(temporary, m, key, storage); expect([at, next.exit, next.json.restore_proven, tree(temporary), next.out.includes(left[0]!)]).toEqual([at, 0, true, before, true]);
        const said = await m.text(['status']), secrets = [key.trim(), 'readable text of one', ...findLeaks(temporary, [Buffer.from('AGE-SECRET-KEY-')]).map(path => readFileSync(path, 'latin1').trim())];
        expect(secrets.filter(text => (said.out + said.err).includes(text))).toEqual([]);
        await followLine(m, left[0]!); await m.run(['auto-backup', 'off']);
      }
      expect([at, proofs(), keyFiles(m).length, unfinished(m)]).toEqual([at, [], 1, []]);
      if (!signal) { expect(at).toBeGreaterThan(8); break; }
      cleanMachines();
    }
    expect(seen).toBeGreaterThan(3);
  }, 180_000);
});
