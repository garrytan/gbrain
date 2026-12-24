/** A home that was copied in the middle of a change never touches the files and keys of the first one. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanMachines, folderStorage, machine, owner, piped, tree } from './helpers/custody-home.ts';
import { afterRestart, followLine, kill, PLAIN, ready } from './helpers/custody-stopped.ts';
import { __setStatForTest, folderStamp } from '../src/core/custody/state.ts';

beforeEach(() => __setStatForTest(afterRestart));
afterEach(() => __setStatForTest(null));
afterEach(cleanMachines);

describe('a home that was copied while a command was changing it', () => {
  const COMMANDS = [['init', '--recovery-out'], ['init', '--start-over', '--recovery-out'], ['recovery', 'rotate', '--recovery-key-stdin', '--recovery-out'], ['machine-key', 'new', '--recovery-key-stdin']];
  for (const change of COMMANDS) test(`${change.slice(0, 2).join(' ')}: the copy never deletes a key or moves a file of the first home, and says whose key it is`, async () => {
    let named = 0;
    for (let at = 1; ; at++) {
      const a = machine(), b = machine(), fresh = change.length === 2, { key } = fresh ? { key: '' } : await a.init(), next = join(a.root, 'next.key');
      if (!fresh) await a.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
      const words = [...change, ...(change.at(-1) === '--recovery-out' ? [next] : [])], { signal } = kill(a, String(at), words, key);
      if (existsSync(a.gbrain)) cpSync(a.gbrain, b.gbrain, { recursive: true });
      named += ((await b.run(['status'])).json.leftovers ?? []).filter((item: any) => item.keep === 'other_home').length;
      await a.run(['auto-backup', 'off']);
      const first = tree(a.root), keys = [...(existsSync(a.keys) ? readdirSync(a.keys).map(name => join(a.keys, name)) : []), ...(existsSync(next) ? [next] : [])];
      for (const command of [['auto-backup', 'off'], ['init', '--recovery-out', join(b.root, 'b.key')], ['init', '--start-over', '--recovery-out', join(b.root, 'c.key')], ['remove', '--leftover-notices'], ['doctor']]) {
        const said = await b.text(command);
        expect([at, command, tree(a.root)]).toEqual([at, command, first]);
        for (const path of keys) expect(said.out + said.err).not.toMatch(new RegExp(`(?:Deleted|deleted now|Delete|To delete it)[^\\n]*${path}|No credential or backup needs that key[^\\n]*${path}`));
      }
      // The owner can end the notice, and the key stays.
      expect((await b.run(['status'])).json.leftovers.filter((item: any) => item.keep === 'other_home')).toEqual([]);
      if (!signal) break;
      cleanMachines();
    }
    expect(named).toBeGreaterThan(1);
  }, 240_000);

  test('a look makes no lock, and says the same without one', async () => {
    const { m, key, folder, apply } = await ready(); expect(kill(m, 'exported', await apply(), key).signal).toBe('SIGKILL');
    rmSync(join(m.gbrain, 'custody.lock')); const before = tree(m.root);
    for (const look of [['status'], ['doctor'], ['list']]) expect([look, (await m.text(look)).out.includes(join(folder, 'files', 'file-0')), tree(m.root)]).toEqual([look, true, before]);
  });

  test('a home is known by its number and creation time: the disk may get another number, a copy never counts as the same, and a disk without creation times still works', () => {
    const m = machine(); mkdirSync(m.gbrain, { recursive: true }); const copy = join(m.root, 'copy'); cpSync(m.gbrain, copy, { recursive: true });
    for (const born of [true, false]) {
      __setStatForTest(path => { const stat = statSync(path, { bigint: true }); if (!born) stat.birthtimeNs = 0n; return stat; }); const before = folderStamp(m.gbrain);
      writeFileSync(join(m.gbrain, `later-${born}`), ''); __setStatForTest(path => { const stat = afterRestart(path); if (!born) stat.birthtimeNs = 0n; return stat; });
      expect([folderStamp(m.gbrain) === before, folderStamp(copy) === before]).toEqual([true, false]);
    }
  });

  test('on a disk without creation times every command names what a kill left and how to delete it, deletes nothing, and still makes a trial restore', async () => {
    const born = (which: (path: string) => boolean, repeats = false) => __setStatForTest(path => { const stat = afterRestart(path); if (which(path) || repeats) stat.birthtimeNs = repeats ? stat.ctimeNs : 0n; return stat; });
    // A disk without creation times says 0, or the runtime repeats the last change.
    for (const repeats of [false, true]) {
      const { m, key, folder, args, apply } = await ready(); born(path => path === m.gbrain, repeats);
      expect(kill(m, 'exported', await apply(), key).signal).toBe('SIGKILL');
      const files = [0, 1].map(at => join(folder, 'files', `file-${at}`)), before = tree(folder);
      for (const command of [['status'], ['doctor'], ['auto-backup', 'off']]) { const said = await m.text(command); expect([command, files.every(path => said.out.includes(path))]).toEqual([command, true]); }
      expect([(await m.run([...args.slice(0, -1), join(m.root, 'second')], piped(key))).json.reason, tree(folder)]).toEqual(['readable_files_left', before]);
      const said = (await m.text(['remove', '--leftover-notices'])).out; expect([said.includes('did not delete it: '), tree(folder), (await m.run(['status'])).json.readable_pending]).toEqual([true, before, null]);
    }
    const m = machine(), { key } = await m.init(), out = join(m.root, 'o', 'c.age'), temporary = join(m.root, 'temporary'), storage = join(m.root, 'storage'); mkdirSync(temporary); born(path => path === m.gbrain);
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one')); await m.run(['backup', '--to-storage'], { target: folderStorage(storage) });
    expect(kill(m, `place ${out}`, ['backup', '--out', out], key).signal).toBe('SIGKILL');
    const [left] = (await m.run(['status'])).json.leftovers; expect(left).toMatchObject({ kind: 'temporary_file', keep: 'unknown_home' });
    expect([(await m.text(['auto-backup', 'off'])).out.includes(left.path), existsSync(left.path)]).toEqual([true, true]);
    await m.run(['remove', '--leftover-notices']); expect([existsSync(left.path), (await m.run(['status'])).json.leftovers]).toEqual([true, []]);
    expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), target: folderStorage(storage) })).json.restore_proven).toBe(true);
  }, 60_000);

  test('a copy of a home that made its first store and then finished it leaves the first home\'s credentials readable', async () => {
    const a = machine(), b = machine(), out = join(a.root, 'read');
    expect(kill(a, 'new_ready', ['init', '--recovery-out', join(a.root, 'r.key')], '').signal).toBe('SIGKILL');
    cpSync(a.gbrain, b.gbrain, { recursive: true });
    const building = readdirSync(a.gbrain).find(name => name.startsWith('custody.new-'))!; renameSync(join(a.gbrain, building), a.custody);
    await a.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    const path = a.state().machine_key.path;
    expect((await b.run(['status'])).json.leftovers).toContainEqual({ kind: 'machine_key', path, keep: 'other_home' });
    expect((await b.run(['init', '--recovery-out', join(b.root, 'b.key')])).exit).toBe(0);
    expect((await a.run(['get', 'one', '--out', out], owner)).exit).toBe(0);
    const said = (await b.text(['remove', '--leftover-notices'])).out; expect([said.includes('did not delete it: '), said.includes(path)]).toEqual([true, true]);
    expect([existsSync(path), (await b.run(['status'])).json.leftovers]).toEqual([true, []]);
  });

  test('the copy never deletes a readable file, a temporary file or a trial restore of the first home', async () => {
    const a = machine(), { key } = await a.init(), out = join(a.root, 'o', 'c.age'), temporary = join(a.root, 'temporary'), storage = join(a.root, 'storage'); mkdirSync(temporary);
    await a.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    await a.run(['backup', '--to-storage'], { target: folderStorage(storage) });
    const cases: Array<[string, string[], string, Record<string, string>]> = [['temporary_file', ['backup', '--out', out], `place ${out}`, {}], ['trial_restore', ['recovery', 'confirm', '--recovery-key-stdin'], 'new_published', { CUSTODY_TEST_STORAGE: storage, TMPDIR: temporary }]];
    for (const [kind, command, step, more] of cases) {
      const b = machine();
      expect(kill(a, step, command, key, PLAIN, more).signal).toBe('SIGKILL'); cpSync(a.gbrain, b.gbrain, { recursive: true });
      const before = tree(a.root), left = (await b.run(['status'])).json.leftovers.filter((item: any) => item.kind === kind); expect(left).toMatchObject([{ kind, keep: 'other_home' }]);
      for (const each of [['auto-backup', 'off'], ['remove', '--leftover-notices']]) { await b.run(each); expect([kind, each, tree(a.root)]).toEqual([kind, each, before]); }
      expect((await b.run(['status'])).json.leftovers.filter((item: any) => item.kind === kind)).toEqual([]);
      for (const item of (await a.run(['status'])).json.leftovers) await followLine(a, item.path);
      await a.run(['auto-backup', 'off']);
    }
  }, 60_000);

  test('the copy names readable files of the first home, never deletes them, and refuses to forget them', async () => {
    const { m: a, key, folder, args, apply } = await ready(), b = machine();
    expect(kill(a, 'exported', await apply(), key).signal).toBe('SIGKILL');
    cpSync(a.home, b.home, { recursive: true }); const before = tree(folder), again = [...args.slice(0, -1), join(b.root, 'second')];
    const said = await b.text(['auto-backup', 'off']); expect([said.out.includes('is a copy'), said.out.includes(join(folder, 'files', 'file-0'))]).toEqual([true, true]);
    expect((await b.run(again, piped(key))).json.reason).toBe('readable_files_left');
    expect((await b.text(['remove', '--leftover-notices'])).out).toContain('did not delete it: ');
    expect([tree(folder), (await b.run(['status'])).json.readable_pending, (await b.run(again, piped(key))).exit]).toEqual([before, null, 0]);
  });

  test('an unfinished start-over that was copied moves the copy\'s credentials inside the copy', async () => {
    const a = machine(), b = machine(), { key } = await a.init();
    await a.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    const again = ['init', '--start-over', '--use-existing', '--recovery-key-stdin'];
    expect(kill(a, 'switch_recorded', again, key).signal).toBe('SIGKILL');
    cpSync(a.gbrain, b.gbrain, { recursive: true }); const first = tree(a.root);
    expect((await b.run(again, piped(key))).exit).toBe(0);
    expect(tree(a.root)).toBe(first);
    expect(readdirSync(b.gbrain).filter(name => name.startsWith('custody.old-') && existsSync(join(b.gbrain, name, 'creds', 'one.yaml.age'))).length).toBe(1);
  });
});

describe('older versions', () => {
  test('are named by the preview and after --write-files, with the exact line that gets each', async () => {
    const a = machine(); const { key } = await a.init();
    for (const value of ['the first value', 'the second value']) await a.run(['put', 'mail', '--type', 'secret_file', '--stdin', ...(value.includes('second') ? ['--replace', '--accept-loss'] : [])], piped(value));
    await a.run(['put', 'single', '--type', 'secret_file', '--stdin'], piped('only one'));
    const file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
    const m = machine(), folder = join(m.root, 'opened'), args = ['restore', file, '--recovery-key-stdin', '--write-files', folder];
    const plan = await m.run(args, piped(key)), line = 'gbrain custody get mail --previous --out <new-file>';
    expect(plan.json.older).toEqual([{ id: 'mail', version_ids: [expect.any(String)], option: '--previous' }]);
    expect((await m.text(args, piped(key))).out).toContain(line);
    const done = await m.text([...args, '--apply', '--expect', plan.json.hash], piped(key));
    expect(done.out).toContain('Only the newest version of each was written.'); expect(done.out).toContain(line); expect(done.out).not.toContain('get single');
    const out = join(m.root, 'older');
    expect((await m.run([...line.split(' ').slice(2, 6), out, '--recovery-key-stdin'], piped(key))).exit).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('the first value');
  });
});
