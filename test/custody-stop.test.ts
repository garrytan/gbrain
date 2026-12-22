/** A command that is stopped or killed, or whose disk fails, while a readable file is half written leaves nothing readable. What a kill can leave at any other moment is named by the next command. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanMachines, findLeaks, folderStorage, machine, memoryStorage, owner, piped, tree, type Answer, type Machine } from './helpers/custody-home.ts';
import { machineKeyIdOf, newIdentity, recipientOf } from '../src/core/custody/envelope.ts';
import { __setOwnerOnlyForTest, decidedElsewhere, listSharesRead, mountOf } from '../src/core/custody/owner-only.ts';
import { __setStatForTest, folderStamp, stampedName } from '../src/core/custody/state.ts';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';
import { __setUnnamedForTest } from '../src/core/custody/unnamed.ts';

// A restart can give a disk another number. So for every command here except the ones that are stopped or killed, each disk has another number than it had for them.
const afterRestart = (path: string) => { const stat = statSync(path, { bigint: true }); stat.dev += 1n; return stat; };
beforeEach(() => __setStatForTest(afterRestart));
afterEach(() => __setStatForTest(null));
afterEach(cleanMachines);
const CHILD = join(import.meta.dir, 'helpers', 'custody-stop-child.ts'), CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
const big = (label: string): Buffer => Buffer.from(`${label}\n`.repeat(Math.ceil(700_000 / (label.length + 1))));
const values = [big('a synthetic secret line, number one'), big('a synthetic secret line, number two')];
const environment = (m: Machine): Record<string, string> => Object.fromEntries(Object.entries({ ...process.env, ...m.env, NODE_ENV: undefined }).filter((item): item is [string, string] => item[1] !== undefined));
/** Files get no name until they are complete. `NAMED` is a disk that can't do that: keys still go there, readable secrets don't. */
const PLAIN: string[] = [], NAMED = ['named'];
const run = (m: Machine, how: string, which: number | string, args: string[], input: string, more: Record<string, string> = {}) => spawnSync(process.execPath, [CHILD, how, String(which), ...args], { env: { ...environment(m), ...more }, input });
const KILL = join(import.meta.dir, 'helpers', 'custody-kill-child.ts');
const kill = (m: Machine, at: string, args: string[], input: string, disk = PLAIN, more: Record<string, string> = {}): { signal: string | null; steps: string[]; exit: number } => {
  // With no umask, a file that is created open and restricted afterwards would show.
  const done = spawnSync('bash', ['-c', 'umask 000; exec "$@"', 'bash', process.execPath, KILL, ...disk, at, ...args], { env: { ...environment(m), ...more }, input });
  return done.signal ? { signal: done.signal, steps: [], exit: -1 } : { signal: null, ...JSON.parse(done.stdout.toString()) };
};

/** A second machine that is about to restore two large files from a backup. `folder` is where they go. */
async function ready(): Promise<{ m: Machine; key: string; folder: string; args: string[]; apply: () => Promise<string[]> }> {
  const a = machine(); const { key } = await a.init();
  for (const [at, value] of values.entries()) await a.run(['put', `file-${at}`, '--type', 'secret_file', '--stdin'], piped(value));
  const file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
  const m = machine(), folder = join(m.root, 'opened'), args = ['restore', file, '--recovery-key-stdin', '--write-files', folder];
  return { m, key, folder, args, apply: async () => [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash] };
}
const readable = (m: Machine): string[] => findLeaks(m.root, [Buffer.from('a synthetic secret line, number one'), Buffer.from('a synthetic secret line, number two')]);
/** The record of a restore that was cut short stays, so it has tests of its own. */
const unfinished = (m: Machine): string[] => existsSync(join(m.gbrain, 'custody-unfinished')) ? readdirSync(join(m.gbrain, 'custody-unfinished')).filter(name => { const record = join(m.gbrain, 'custody-unfinished', name.replace(/(?:lock|made)$/, 'json')); return !existsSync(record) || !readFileSync(record, 'utf8').includes('"restore"'); }) : [];
const cutShort = async (m: Machine): Promise<any[]> => (await m.run(['status'])).json.leftovers.filter((item: any) => item.kind === 'restore');
const get = (m: Machine, id: string, key: string, out: string): Promise<Answer> => m.run(['get', id, '--recovery-key-stdin', '--out', out], piped(key));

/** Every file with readable text. Whatever the step, each is the owner's alone from the moment it has a name. */
const found = (m: Machine): string[] => {
  const files = findLeaks(m.root, [Buffer.from('readable text of')]).sort();
  expect(files.map(path => (statSync(path).mode & 0o777).toString(8))).toEqual(files.map(() => '600'));
  return files;
};

/** `status`, `doctor` and `list` name each thing that is left, and change nothing at all. */
const named = async (m: Machine, left: Array<{ kind: string; path: string; keep?: string }>): Promise<void> => {
  const before = tree(m.root), all = (await m.run(['status'])).json;
  expect(all.leftovers.filter((item: any) => item.kind !== 'restore').toSorted((a: any, b: any) => a.path < b.path ? -1 : 1)).toEqual(left.map(item => ({ keep: null, ...item })).toSorted((a, b) => a.path < b.path ? -1 : 1));
  for (const command of ['status', 'list', 'doctor']) { const said = await m.text([command]); for (const { path } of left) expect([command, (said.out + said.err).includes(path)]).toEqual([command, true]); }
  expect(tree(m.root)).toBe(before);
};

describe('an ordinary stop while a readable file is half written', () => {
  for (const how of ['SIGINT', 'SIGTERM', 'SIGHUP', 'EIO', 'ENOSPC']) {
    test(`${how} during restore --write-files leaves the encrypted copies only`, async () => {
      for (const which of [1, 2]) {
        const { m, key, folder, args, apply } = await ready();
        const done = run(m, how, which, await apply(), key);
        expect([which, done.signal, done.status]).toEqual([which, null, CODES[how as 'SIGINT'] ?? 1]);
        expect(`${done.stdout}${done.stderr}`).toMatch(/Encrypted recovery: complete\.[^]*Readable files: failed\. The ones that this command had written were deleted\./);
        expect([existsSync(folder), readable(m), m.state().readable_pending, readdirSync(join(m.custody, 'versions')).length, unfinished(m)]).toEqual([false, [], null, 2, []]);
        const out = join(m.root, 'again');
        expect((await get(m, 'file-0', key, out)).exit).toBe(0);
        expect(readFileSync(out).equals(values[0]!)).toBe(true);
        rmSync(out);
        const again = await m.run(args, piped(key));
        expect((await m.run([...args, '--apply', '--expect', again.json.hash], piped(key))).json.readable_export).toBe('complete');
        expect(readFileSync(join(folder, 'files', 'file-1')).equals(values[1]!)).toBe(true);
      }
    }, 60_000);

    test(`${how} during get leaves nothing, and an existing file as it was`, async () => {
      const { m, key } = await ready();
      await m.run(['init', '--use-existing', '--recovery-key-stdin'], piped(key));
      await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped(values[0]!));
      const folder = join(m.root, 'out'), out = join(folder, 'file'); mkdirSync(folder);
      const done = run(m, how, 1, ['get', 'one', '--recovery-key-stdin', '--out', out], key);
      expect([done.signal, done.status, readdirSync(folder), readable(m)]).toEqual([null, CODES[how as 'SIGINT'] ?? 1, [], []]);
      writeFileSync(out, 'what was there');
      const over = run(m, how, 1, ['get', 'one', '--recovery-key-stdin', '--out', out, '--replace'], key);
      expect([over.status, readdirSync(folder), readFileSync(out, 'utf8'), readable(m)]).toEqual([CODES[how as 'SIGINT'] ?? 1, ['file'], 'what was there', []]);
    }, 60_000);
  }

  test('the same with the real command and a signal at any moment', async () => {
    const { m, key, folder, args } = await ready();
    let stopped = 0;
    for (let at = 0; at < 12; at++) {
      const { hash } = (await m.run(args, piped(key))).json;
      const child = spawn(process.execPath, [CLI, 'custody', ...args, '--allow-unchecked-destination', '--apply', '--expect', hash], { env: environment(m), stdio: ['pipe', 'ignore', 'ignore'] });
      child.stdin.end(key);
      const ended = new Promise<void>(resolve => child.on('exit', () => resolve()));
      for (const until = Date.now() + 20_000; !existsSync(folder) && child.exitCode === null && Date.now() < until;) await Bun.sleep(1);
      await Bun.sleep(at); child.kill((['SIGINT', 'SIGTERM', 'SIGHUP'] as const)[at % 3]);
      await ended;
      if (existsSync(folder)) { expect(readdirSync(join(folder, 'files')).map(name => readFileSync(join(folder, 'files', name)).length)).toEqual(values.map(value => value.length)); rmSync(folder, { recursive: true }); }
      else stopped++;
      expect([at, readable(m), m.state().readable_pending]).toEqual([at, [], null]);
    }
    expect(stopped).toBeGreaterThan(0);
  }, 120_000);

  test('at the very end, after the files have their names', async () => {
    for (const how of ['SIGTERM', 'SIGINT', 'EIO']) for (const step of ['sync <folder>/files$', 'delete <record>', 'exported']) {
      const { m, folder, key, apply } = await ready(), at = step.replace('<folder>', folder).replace('<record>', join(m.gbrain, 'custody-unfinished'));
      const done = run(m, how, at, await apply(), key);
      expect([how, step, done.status, readable(m), existsSync(folder), m.state().readable_pending]).toEqual([how, step, how === 'EIO' ? 1 : CODES[how as keyof typeof CODES], [], false, null]);
      const out = join(m.root, 'folder', 'out'); mkdirSync(join(m.root, 'folder'));
      // A file that `get` has given its name is whole, so it stays in the owner's own folder, and the answer names it.
      if (step.startsWith('sync')) for (const at of ['name', 'sync']) {
        const got = run(m, how, at === 'name' ? `name ${out}$` : `sync ${join(m.root, 'folder')}$`, ['get', 'file-0', '--recovery-key-stdin', '--out', out], key), said = String(got.stdout) + String(got.stderr), whole = at === 'sync' || how !== 'EIO';
        expect([how, at, got.status, existsSync(out) && readFileSync(out).equals(values[0]!)]).toEqual([how, at, how === 'EIO' ? 1 : CODES[how as keyof typeof CODES], whole]);
        if (whole) { expect([how, at, said.includes(how === 'EIO' ? `rm -- ${out}` : 'Wrote ')]).toEqual([how, at, true]); rmSync(out); }
      }
      cleanMachines();
    }
  }, 60_000);

  test('a disk that really has no room for the second half', async () => {
    const { m, key, folder, args } = await ready();
    const first = await m.run(args.slice(0, -2), piped(key));
    await m.run([...args.slice(0, -2), '--apply', '--expect', first.json.hash], piped(key));
    const { hash } = (await m.run(args, piped(key))).json;
    const limited = (words: string[]) => spawnSync('bash', ['-c', `trap '' XFSZ; ulimit -f 400; exec "$@"`, 'bash', process.execPath, CLI, 'custody', ...words, '--allow-unchecked-destination'], { env: environment(m), input: key });
    const done = limited([...args, '--apply', '--expect', hash]);
    expect([done.status, String(done.stderr).includes('Readable files: failed. The ones that this command had written were deleted.'), existsSync(folder), readable(m)]).toEqual([1, true, false, []]);
    const one = limited(['get', 'file-0', '--recovery-key-stdin', '--out', join(m.root, 'one')]);
    expect([one.status, readable(m)]).toEqual([1, []]);
  }, 60_000);
});

describe('a forced kill while the readable files get their names', () => {
  const killed = async () => {
    const all = await ready();
    expect(kill(all.m, `name ${join(all.folder, 'files', 'file-1')}`, await all.apply(), all.key).signal).toBe('SIGKILL');
    return all;
  };
  const LINE = 'gbrain custody remove --readable-files';

  test('every command names the files and the exact line that deletes them, also one that only reads or fails', async () => {
    const { m, key, folder } = await killed();
    const left = join(folder, 'files', 'file-0');
    expect(readable(m)).toEqual([left]);
    for (const args of [['list'], ['status'], ['doctor'], ['status', '--require-protected'], ['status', 'nothing'], ['get', 'nothing', '--recovery-key-stdin', '--out', join(m.root, 'x')], ['backup', '--list'], ['remove', 'nothing'], ['get', 'file-1', '--recovery-key-stdin', '--out', join(folder, 'mine')]]) {
      const { out } = await m.run(args, piped(key)), text = await m.text(args, piped(key));
      for (const said of [out, text.out + text.err]) expect([args.join(' '), said.includes(left), said.includes(LINE)]).toEqual([args.join(' '), true, true]);
    }
    expect(readable(m).sort()).toEqual([left, join(folder, 'mine')].sort());
    const before = tree(m.creds) + readdirSync(join(m.custody, 'versions')).join();
    const done = await m.run(LINE.split(' ').slice(2));
    expect(done.json).toEqual({ ok: true, removed: [left], kept: [], folder });
    expect([readdirSync(folder), readable(m), tree(m.creds) + readdirSync(join(m.custody, 'versions')).join()]).toEqual([['mine'], [join(folder, 'mine')], before]);
    expect((await m.run(['list'])).out).not.toContain(LINE);
  }, 60_000);

  test('a file that was edited since, or that somebody else put there, is named and never deleted', async () => {
    const { m, key, folder } = await killed();
    const left = join(folder, 'files', 'file-0'), other = join(folder, 'files', 'other');
    writeFileSync(left, 'my own edit'); writeFileSync(other, 'not from gbrain');
    for (const args of [['remove', '--readable-files'], ['auto-backup', 'off'], ['remove', '--readable-files']]) {
      const done = await m.run(args);
      expect([done.exit, done.out.includes(left), done.out.includes('never deletes'), done.out.includes(other)]).toEqual([0, true, true, false]);
    }
    expect([readFileSync(left, 'utf8'), readFileSync(other, 'utf8')]).toEqual(['my own edit', 'not from gbrain']);
    expect((await m.run(['status', '--require-protected'], { target: memoryStorage().target })).json.readable_pending).toBe(folder);
    expect((await get(m, 'file-0', key, join(m.root, 'fine'))).exit).toBe(0);
    rmSync(left); await m.run(['auto-backup', 'off']);
    expect(m.state().readable_pending).toBeNull();
  }, 60_000);

  test('without a record nothing is deleted, and the answer says so', async () => {
    const { m, folder } = await killed();
    writeFileSync(join(m.custody, 'state.json'), JSON.stringify({ ...m.state(), readable_pending: null }));
    const before = tree(folder);
    expect((await m.run(['remove', '--readable-files'])).json).toEqual({ ok: true, removed: [], kept: [], folder: null });
    expect((await m.text(['remove', '--readable-files'])).out).toContain('nothing was deleted');
    expect(tree(folder).split('\n').filter(row => row.includes('file-0'))).toEqual(before.split('\n').filter(row => row.includes('file-0')));
    for (const more of [['name'], ['--accept-loss'], ['--pending', 'cb_0000000000000001']]) expect((await m.run(['remove', ...more, '--readable-files'])).json.code).toBe('custody_input_invalid');
  }, 60_000);

  test('starting over deletes them first, or names them when the old key is gone', async () => {
    for (const lost of [false, true]) {
      const { m, key, folder } = await killed();
      const left = join(folder, 'files', 'file-0');
      if (lost) rmSync(m.keys, { recursive: true });
      const done = await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key));
      expect([lost, done.exit, existsSync(left), done.out.includes(left)]).toEqual([lost, 0, lost, lost]);
      if (lost) expect((await m.run(['remove', '--readable-files'])).out).toContain(left);
      expect(existsSync(left)).toBe(lost);
    }
  }, 60_000);
});

/** A process that is killed can't clean up. So the destination is searched after a kill at every single step. */
describe('a forced kill at every step', () => {
  const twoSmall = async (): Promise<{ key: string; bytes: Buffer }> => {
    const a = machine(); const { key } = await a.init();
    for (const id of ['one', 'two']) await a.run(['put', id, '--type', 'secret_file', '--stdin'], piped(`readable text of ${id}`));
    const file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
    const bytes = readFileSync(file); cleanMachines();
    return { key, bytes };
  };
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
      if (left.length > 0) {
        const { notices } = (await m.run(['list'])).json;
        expect(notices.find((item: any) => item.code === 'custody_restore_partial').detail).toEqual({ folder, files: left, fix: 'gbrain custody remove --readable-files' });
        await m.run(['remove', '--readable-files']);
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
      const refused: string[][] = [args, [...args, '--apply', '--expect', hash], ...(kind === 'a new machine' ? [] : [['get', 'own', '--recovery-key-stdin', '--out', out], ['get', 'own', '--recovery-key-stdin', '--out', file, '--replace']])];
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
    for (const more of [[], ['--replace']]) for (let at = 1; ; at++) {
      const m = machine(), file = join(m.root, 'b.age'), folder = join(m.root, 'out'), out = join(folder, 'file'); writeFileSync(file, bytes); mkdirSync(folder);
      const restore = ['restore', file, '--recovery-key-stdin']; await m.run([...restore, '--apply', '--expect', (await m.run(restore, piped(key))).json.hash], piped(key));
      const accept = ['accept', 'one', '--owner-checked']; await m.run([...accept, '--apply', '--expect', (await m.run(accept)).json.hash], owner);
      if (more.length) writeFileSync(out, 'what was there');
      const { signal } = kill(m, String(at), ['get', 'one', '--recovery-key-stdin', '--out', out, ...more], key);
      const left = found(m);
      if (!signal) { expect([at > 3, left]).toEqual([true, [out]]); break; }
      const temporary = left.filter(path => path !== out);
      expect(temporary.every(path => more.length > 0 && /^\.gbrain-custody-[0-9a-f]{16}\.tmp$/.test(path.slice(folder.length + 1)))).toBe(true);
      if (existsSync(out)) expect(['readable text of one', ...(more.length ? ['what was there'] : [])]).toContain(readFileSync(out, 'utf8'));
      await named(m, temporary.map(path => ({ kind: 'temporary_file', path })));
      await m.run(['auto-backup', 'off']);
      expect([found(m).filter(path => path !== out), unfinished(m)]).toEqual([[], []]);
      cleanMachines();
    }
  }, 180_000);

  /** The files that hold a private key, whole or cut off, each private from the moment it has a name. */
  const keyFiles = (m: Machine): string[] => {
    const files = findLeaks(m.root, [Buffer.from('AGE-SECRET-KEY-PQ-1')]).filter(path => /AGE-SECRET-KEY-PQ-1[A-Z0-9]{20}/.test(readFileSync(path, 'latin1'))).sort();
    expect(files.map(path => (statSync(path).mode & 0o777).toString(8))).toEqual(files.map(() => '600'));
    return files;
  };
  const whole = (path: string): boolean => /^AGE-SECRET-KEY-[A-Z0-9-]+\n$/.test(readFileSync(path, 'latin1'));

  /** On a disk without unnamed files a kill can leave a new key file empty. Nothing shows whose it is, so gbrain leaves it to the owner. */
  const bare = (path: string): { keep?: string } => statSync(path).size === 0 ? { keep: 'cut_off' } : {};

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
        for (const command of [['list'], ['status'], ['doctor'], ['remove', '--readable-files'], ['auto-backup', 'off']]) {
          const { json } = await m.run(command), said = await m.text(command), all = said.out + said.err;
          for (const path of live) expect([change, at, command, existsSync(path), [...(json.leftovers ?? []), ...(json.notices ?? []).filter((item: any) => item.code.startsWith('custody_leftover')).map((item: any) => item.detail)].some((item: any) => item.path === path), new RegExp(`${path}[^\\n]*(?:never deletes|To delete it)|(?:needs? that key|deleted now)[^\\n]*${path}`).test(all)]).toEqual([change, at, command, true, false, false]);
        }
        if (used) { const out = join(m.root, 'read'); if (!fresh && change[1] !== '--start-over') { expect((await m.run(['get', 'one', '--out', out], owner)).exit).toBe(0); rmSync(out); } }
        // The same moment with a record of the store that can't be read: every key stays, and gbrain says that it can't tell.
        if (used && signal && records.length > 0 && live.length > 0) {
          const lines = JSON.stringify(change[0] === 'machine-key' ? { machine_key: { id: used.machine_key.id, path: used.machine_key.path } } : { recovery_key: { id: used.recovery.recovery_id, path: next } }), path = change[0] === 'machine-key' ? used.machine_key.path : next;
          if (existsSync(path) && existsSync(join(m.custody, 'state.json')) && (change[0] === 'machine-key' || used.recovery.written_to === next)) {
            writeFileSync(join(m.gbrain, 'custody-unfinished', `${stampedName({ home: m.gbrain })}.json`), lines, { mode: 0o600 }); writeFileSync(join(m.custody, 'state.json'), '{', { mode: 0o600 });
            for (const command of [['doctor'], ['auto-backup', 'off'], ['remove', '--readable-files'], ['doctor']]) {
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
    for (const command of [['auto-backup', 'off'], ['remove', '--readable-files']]) { const said = await m.text(command); expect([existsSync(old.path), existsSync(record), (said.out + said.err).includes('Keep that file.')]).toEqual([true, true, true]); }
    await named(m, [{ kind: 'machine_key', path: old.path, keep: 'unknown_use' }]);
  });

  test.skipIf(!existsSync('/dev/shm'))('an unused key on another disk than the home is named and never deleted', async () => {
    const m = machine(); await m.init(); const other = mkdtempSync('/dev/shm/custody-key-'), path = join(other, 'mk.key'), line = `${await newIdentity()}\n`, id = machineKeyIdOf(await recipientOf(line.trim()));
    try {
      mkdirSync(join(m.gbrain, 'custody-unfinished'), { mode: 0o700, recursive: true }); writeFileSync(path, line, { mode: 0o600 }); writeFileSync(join(m.gbrain, 'custody-unfinished', `${stampedName({ home: m.gbrain })}.json`), JSON.stringify({ machine_key: { id, path } }), { mode: 0o600 });
      await m.run(['auto-backup', 'off']); await named(m, [{ kind: 'machine_key', path, keep: 'other_disk' }]);
      await m.run(['remove', '--readable-files']); await named(m, []); expect(readFileSync(path, 'utf8')).toBe(line);
    } finally { rmSync(other, { recursive: true }); }
  });

  test('a key file that is not whole is named until the owner deletes it, and its record stays', async () => {
    const m = machine(); await m.init();
    const cut = join(m.keys, 'mk_0123456789abcdef.key'), record = join(m.gbrain, 'custody-unfinished', `${stampedName({ home: m.gbrain })}.json`);
    mkdirSync(join(m.gbrain, 'custody-unfinished'), { mode: 0o700, recursive: true });
    writeFileSync(cut, 'AGE-SECRET-KEY-PQ-1QQ', { mode: 0o600 }); writeFileSync(record, JSON.stringify({ machine_key: { id: 'mk_0123456789abcdef', path: cut } }), { mode: 0o600 });
    for (const command of [['auto-backup', 'off'], ['remove', '--readable-files'], ['auto-backup', 'off']]) {
      const said = await m.text(command);
      expect([command, (said.out + said.err).includes(cut), (said.out + said.err).includes('not whole'), existsSync(cut), existsSync(record)]).toEqual([command, true, true, true, true]);
    }
    await named(m, [{ kind: 'machine_key', path: cut, keep: 'cut_off' }]);
    expect((await m.run(['status', '--require-protected'], { target: memoryStorage().target })).json.leftovers).toEqual([{ kind: 'machine_key', path: cut, keep: 'cut_off' }]);
    rmSync(cut); await m.run(['auto-backup', 'off']);
    expect(unfinished(m)).toEqual([]);
  });

  test('a preview changes nothing at all, and names what is left', async () => {
    const { m, key, folder, args } = await ready(), out = join(m.root, 'out', 'file'); mkdirSync(join(m.root, 'out'));
    await m.run(args.slice(0, -2).concat('--apply', '--expect', (await m.run(args.slice(0, -2), piped(key))).json.hash), piped(key));
    const yes = ['accept', 'file-0', '--owner-checked']; await m.run([...yes, '--apply', '--expect', (await m.run(yes)).json.hash], owner);
    writeFileSync(out, 'what was there');
    expect(kill(m, `place ${out}`, ['get', 'file-0', '--recovery-key-stdin', '--out', out, '--replace'], key).signal).toBe('SIGKILL');
    const before = tree(m.root), [left] = readable(m); expect(left).toMatch(/\/\.gbrain-custody-[0-9a-f]{16}\.tmp$/);
    for (const command of [args, ['accept', 'file-1'], ['remove', 'file-0'], ['backup', '--list'], ['list']]) { const { json } = await m.run(command, { ...piped(key), target: memoryStorage().target }); expect([command[0], tree(m.root), json.code ?? null, json.notices.some((item: any) => item.detail?.path === left)]).toEqual([command[0], before, null, true]); }
    expect(existsSync(folder)).toBe(false);
  }, 60_000);

  test('starting over leaves the old machine key, the new one or both, and never a third', async () => {
    for (let at = 1; ; at++) {
      const m = machine(), { key } = await m.init(), before = m.state().machine_key.id;
      const { signal } = kill(m, String(at), ['init', '--start-over', '--use-existing', '--recovery-key-stdin'], key);
      expect([at, keyFiles(m).filter(path => !whole(path))]).toEqual([at, []]);
      await m.run(['auto-backup', 'off']);
      expect([at, readdirSync(m.keys).sort()]).toEqual([at, [...new Set([before, m.state().machine_key.id])].map(id => `${id}.key`).sort()]);
      if (!signal) { expect(at).toBeGreaterThan(4); break; }
      cleanMachines();
    }
  }, 180_000);

  test('the trial restore keeps its key and copies in one private folder, and the next command deletes it', async () => {
    let seen = 0, unproven = 0;
    for (let at = 1; ; at++) {
      const m = machine(), { key, keyFile } = await m.init(), temporary = join(m.root, 'temporary'), storage = join(m.root, 'storage'); rmSync(keyFile); mkdirSync(temporary);
      await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
      expect((await m.run(['backup', '--to-storage'], { target: folderStorage(storage) })).json).toMatchObject({ ok: true });
      const { signal } = kill(m, String(at), ['recovery', 'confirm', '--recovery-key-stdin'], key, PLAIN, { CUSTODY_TEST_STORAGE: storage, TMPDIR: temporary });
      const proofs = () => readdirSync(temporary).filter(name => name.startsWith('gbrain-custody-proof-'));
      seen += proofs().length;
      expect([at, proofs().map(name => statSync(join(temporary, name)).mode & 0o777), keyFiles(m).filter(path => !whole(path)), found(m)]).toEqual([at, proofs().map(() => 0o700), [], []]);
      // Killed between making the folder and noting which one it is: it is empty, and nothing shows whose it is.
      const [bare] = proofs().filter(name => readdirSync(join(temporary, name)).length === 0 && !readFileSync(join(m.gbrain, 'custody-unfinished', readdirSync(join(m.gbrain, 'custody-unfinished')).find(file => file.endsWith('.json'))!), 'utf8').includes('"made"'));
      await named(m, proofs().map(name => ({ kind: 'trial_restore', path: join(temporary, name), ...(name === bare ? { keep: 'replaced' } : {}) })));
      await m.run(['auto-backup', 'off']);
      if (bare) { unproven++; expect(proofs()).toEqual([bare]); await m.run(['remove', '--readable-files']); expect((await m.run(['status'])).json.leftovers).toEqual([]); rmdirSync(join(temporary, bare)); }
      expect([at, proofs(), keyFiles(m).length, unfinished(m)]).toEqual([at, [], 1, []]);
      if (!signal) { expect(at).toBeGreaterThan(8); break; }
      cleanMachines();
    }
    expect([seen > 3, unproven]).toEqual([true, 1]);
  }, 180_000);
});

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
      for (const command of [['auto-backup', 'off'], ['init', '--recovery-out', join(b.root, 'b.key')], ['init', '--start-over', '--recovery-out', join(b.root, 'c.key')], ['remove', '--readable-files'], ['doctor']]) {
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

  test('on a disk without creation times every command names what a kill left and how to delete it, deletes nothing, and makes no trial restore', async () => {
    const born = (which: (path: string) => boolean, repeats = false) => __setStatForTest(path => { const stat = afterRestart(path); if (which(path) || repeats) stat.birthtimeNs = repeats ? stat.ctimeNs : 0n; return stat; });
    // First the disk of the home, then only the disk that the readable files are on. A disk without creation times says 0, or the runtime repeats the last change.
    for (const home of [true, false]) for (const repeats of [false, true]) {
      const { m, key, folder, args, apply } = await ready(); born(path => home ? path === m.gbrain : path === folder, repeats);
      expect(kill(m, 'exported', await apply(), key).signal).toBe('SIGKILL');
      const files = [0, 1].map(at => join(folder, 'files', `file-${at}`)), before = tree(folder);
      for (const command of [['status'], ['doctor'], ['auto-backup', 'off']]) { const said = await m.text(command); expect([command, said.out.includes(`rm -- ${files.join(' ')}`), said.out.includes('is a copy')]).toEqual([command, true, false]); }
      expect([(await m.run([...args.slice(0, -1), join(m.root, 'second')], piped(key))).json.reason, tree(folder)]).toEqual(['readable_files_left', before]);
      const said = (await m.text(['remove', '--readable-files'])).out; expect([said.includes('did not delete it: '), tree(folder), (await m.run(['status'])).json.readable_pending]).toEqual([true, before, null]);
    }
    // The command that fails by itself knows what it wrote.
    const failing = await ready(); born(path => path === failing.m.gbrain || path === failing.folder);
    __setChangeStepForTest(name => { if (/^write .*file-1.* unnamed$/.test(name)) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    const failed = await failing.m.run(await failing.apply(), piped(failing.key)); __setChangeStepForTest(null);
    expect([failed.json.readable_export, existsSync(failing.folder), failing.m.state().readable_pending]).toEqual(['failed', false, null]);

    const m = machine(), { key } = await m.init(), out = join(m.root, 'out'), temporary = join(m.root, 'temporary'), storage = join(m.root, 'storage'); mkdirSync(temporary); born(path => path === m.gbrain);
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one')); writeFileSync(out, 'what was there'); await m.run(['backup', '--to-storage'], { target: folderStorage(storage) });
    expect(kill(m, `place ${out}`, ['get', 'one', '--recovery-key-stdin', '--out', out, '--replace'], key).signal).toBe('SIGKILL');
    const [left] = (await m.run(['status'])).json.leftovers; expect(left).toMatchObject({ kind: 'temporary_file', keep: 'unknown_home' });
    expect([(await m.text(['auto-backup', 'off'])).out.includes(`rm -- ${left.path}`), existsSync(left.path)]).toEqual([true, true]);
    await m.run(['remove', '--readable-files']); expect([existsSync(left.path), (await m.run(['status'])).json.leftovers]).toEqual([true, []]); rmSync(left.path);
    const before = tree(m.root), refused = await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), target: folderStorage(storage) });
    expect([refused.exit, refused.json.code, refused.json.reason, refused.json.changed, tree(m.root)]).toEqual([2, 'custody_destination_unsafe', 'no_creation_time', 'nothing', before]);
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
    const said = (await b.text(['remove', '--readable-files'])).out; expect([said.includes('did not delete it: '), said.includes(path)]).toEqual([true, true]);
    expect([existsSync(path), (await b.run(['status'])).json.leftovers]).toEqual([true, []]);
  });

  test('the copy never deletes a readable file, a temporary file or a trial restore of the first home', async () => {
    const a = machine(), { key } = await a.init(), out = join(a.root, 'out'), temporary = join(a.root, 'temporary'), storage = join(a.root, 'storage'); mkdirSync(temporary);
    await a.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one')); writeFileSync(out, 'what was there');
    await a.run(['backup', '--to-storage'], { target: folderStorage(storage) });
    const cases: Array<[string, string[], string, Record<string, string>]> = [['temporary_file', ['get', 'one', '--recovery-key-stdin', '--out', out, '--replace'], `place ${out}`, {}], ['trial_restore', ['recovery', 'confirm', '--recovery-key-stdin'], 'new_published', { CUSTODY_TEST_STORAGE: storage, TMPDIR: temporary }]];
    for (const [kind, command, step, more] of cases) {
      const b = machine();
      expect(kill(a, step, command, key, PLAIN, more).signal).toBe('SIGKILL'); cpSync(a.gbrain, b.gbrain, { recursive: true });
      const before = tree(a.root), left = (await b.run(['status'])).json.leftovers.filter((item: any) => item.kind === kind); expect(left).toMatchObject([{ kind, keep: 'other_home' }]);
      for (const each of [['auto-backup', 'off'], ['remove', '--readable-files']]) { await b.run(each); expect([kind, each, tree(a.root)]).toEqual([kind, each, before]); }
      expect((await b.run(['status'])).json.leftovers.filter((item: any) => item.kind === kind)).toEqual([]);
      await a.run(['auto-backup', 'off']);
    }
  }, 60_000);

  test('the copy names readable files of the first home, never deletes them, and refuses to forget them', async () => {
    const { m: a, key, folder, args, apply } = await ready(), b = machine();
    expect(kill(a, 'exported', await apply(), key).signal).toBe('SIGKILL');
    cpSync(a.home, b.home, { recursive: true }); const before = tree(folder), again = [...args.slice(0, -1), join(b.root, 'second')];
    const said = await b.text(['auto-backup', 'off']); expect([said.out.includes('is a copy'), said.out.includes(join(folder, 'files', 'file-0'))]).toEqual([true, true]);
    expect((await b.run(again, piped(key))).json.reason).toBe('readable_files_left');
    expect((await b.text(['remove', '--readable-files'])).out).toContain('did not delete it: ');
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

describe('a restore that was cut short', () => {
  test('status, doctor and the strict check call it unfinished from the first write on, until the same restore is done or the owner ends the notice', async () => {
    const a = machine(); const { key } = await a.init(); for (const id of ['one', 'two']) await a.run(['put', id, '--type', 'secret_file', '--stdin'], piped(`readable text of ${id}`));
    const kept = mkdtempSync(join(tmpdir(), 'custody-kept-')), file = join(kept, 'b.age'), other = join(kept, 'c.age'), source = (await a.run(['backup', '--out', file])).json.bundle_id; await a.run(['backup', '--out', other]);
    let exported = 0;
    for (const existing of [false, true]) for (const write of [false, true]) for (let at = 1; ; at++) {
      const m = machine(); if (existing) await m.init();
      const args = (from: string, folder: string) => ['restore', from, '--recovery-key-stdin', ...(write ? ['--write-files', join(m.root, folder)] : [])];
      const apply = async (from: string, folder: string) => [...args(from, folder), '--apply', '--expect', (await m.run(args(from, folder), piped(key))).json.hash];
      const { signal } = kill(m, String(at), await apply(file, 'opened'), key);
      const row = { kind: 'restore', path: m.gbrain, keep: 'unfinished', source };
      if (!signal) { expect([at > 8, await cutShort(m)]).toEqual([true, []]); break; }
      // The first two steps write and sync the record itself, before anything else of the restore is there.
      if (at <= 2) { expect([at, readdirSync(m.gbrain).filter(name => name.startsWith('custody.new-')), existsSync(join(m.root, 'opened'))]).toEqual([at, [], false]); cleanMachines(); continue; }
      const left = await m.run(['status']);
      if (write && left.json.readable_pending && left.json.leftovers.length === 0) {
        // The restore is over and only the last write is missing, so its complete files are still named and then deleted.
        exported++; expect([left.json.readable_pending, (await m.run(['status', '--require-protected'], { target: memoryStorage().target })).exit]).toEqual([join(m.root, 'opened'), 1]);
        await m.run(['auto-backup', 'off']); expect([existsSync(join(m.root, 'opened')), await cutShort(m)]).toEqual([false, []]); cleanMachines(); continue;
      }
      expect([existing, write, at, await cutShort(m), (await m.text(['doctor'])).out.includes(source)]).toEqual([existing, write, at, [row], true]);
      const strict = await m.run(['status', '--require-protected'], { target: memoryStorage().target }); expect([at, strict.exit, strict.json.code, strict.json.leftovers.some((item: any) => item.kind === 'restore')]).toEqual([at, 1, 'custody_not_protected', true]);
      await m.run(['auto-backup', 'off']);
      if (at % 3 === 0) { await m.run(['remove', '--readable-files']); expect(await cutShort(m)).toEqual([]); }
      else {
        // Another backup proves nothing about this one.
        expect([at, (await m.run(await apply(other, 'other'), piped(key))).exit, await cutShort(m)]).toEqual([at, 0, [row]]);
        expect([(await m.run(await apply(file, 'again'), piped(key))).exit, await cutShort(m)]).toEqual([0, []]);
      }
      cleanMachines();
    }
    expect([exported > 0, exported < 12]).toEqual([true, true]);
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
    mkdirSync(join(m.root, 'usb')); let unproven = 0;
    const hidden = (of: Machine): string[] => readdirSync(join(of.root, 'usb')).filter(name => name.startsWith('.')).map(name => join(of.root, 'usb', name));
    for (let at = 1; ; at++) {
      const out = join(m.root, 'usb', `${at}.age`), { signal, exit } = kill(m, String(at), ['backup', '--out', out], '', NAMED);
      if (existsSync(out)) expect(readFileSync(out).length).toBeGreaterThan(1000);
      if (!signal) { expect([exit, at > 5, existsSync(out)]).toEqual([0, true, true]); break; }
      await m.run(['auto-backup', 'off']);
      // Killed before it was noted which folder it is: it is empty, stays, and is named until the owner ends the notice.
      const [bare] = hidden(m); if (bare) { unproven++; expect(readdirSync(bare)).toEqual([]); await named(m, [{ kind: 'temporary_file', path: bare, keep: 'replaced' }]); await m.run(['remove', '--readable-files']); await named(m, []); rmdirSync(bare); }
      expect([at, hidden(m)]).toEqual([at, []]);
    }
    expect(unproven).toBe(1);
    const last = join(m.root, 'usb', 'last.age'); expect([(await m.run(['backup', '--out', last])).exit, (await m.run(['backup', '--out', last])).json.code]).toEqual([0, 'custody_destination_exists']);
  }, 60_000);
});

describe('cleaning up when the store itself is in trouble', () => {
  test('a record whose key does not fit its own id never makes the key in use look unneeded', async () => {
    const m = machine(), { key } = await m.init(), path = join(m.custody, 'state.json'); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    expect(kill(m, 'committed', ['machine-key', 'new', '--recovery-key-stdin'], key).signal).toBe('SIGKILL');
    const good = readFileSync(path, 'utf8'), { id, path: used } = m.state().machine_key, last = id.at(-1) === '0' ? '1' : '0'; writeFileSync(path, good.replace(`"${id}"`, `"${id.slice(0, -1)}${last}"`), { mode: 0o600 });
    for (const command of ['status', 'doctor']) { const said = await m.text([command]), all = said.out + said.err; expect([command, all.includes(used), all.includes('Nothing here needs that key')]).toEqual([command, true, false]); }
    for (const command of [['remove', '--readable-files'], ['auto-backup', 'off'], ['machine-key', 'new', '--recovery-key-stdin']]) { await m.run(command, piped(key)); expect([command, existsSync(used)]).toEqual([command, true]); }
    writeFileSync(path, good, { mode: 0o600 }); expect((await m.run(['get', 'one', '--out', join(m.root, 'got')], owner)).exit).toBe(0);
  });

  test('starting over from a record that cannot be trusted still names the readable files on its list', async () => {
    for (const how of ['mode', 'id']) {
      const { m, folder, key, apply } = await ready(), path = join(m.custody, 'state.json'); expect(kill(m, 'exported', await apply(), key).signal).toBe('SIGKILL');
      const { id } = m.state().machine_key; if (how === 'mode') chmodSync(path, 0o640); else writeFileSync(path, readFileSync(path, 'utf8').replace(`"${id}"`, `"${id.slice(0, -1)}${id.at(-1) === '0' ? '1' : '0'}"`), { mode: 0o600 });
      expect((await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
      const said = await m.text(['remove', '--readable-files']); expect([how, said.out.includes(join(folder, 'files', 'file-0')) || (await m.text(['status'])).out.includes(join(folder, 'files', 'file-0'))]).toEqual([how, true]);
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
      await m.run(['auto-backup', 'off']); await m.run(['remove', '--readable-files']); await named(m, left.map(path => ({ kind: command[0] === 'machine-key' ? 'machine_key' : 'recovery_key', path })));
      for (const path of left) rmSync(path); await m.run(['remove', '--readable-files']); expect([(await m.run(['status'])).json.leftovers, unfinished(m)]).toEqual([[], []]); cleanMachines();
    }
  });

  test('the hidden readable file of a killed swap goes with a damaged record, a missing machine key or an unfinished start-over', async () => {
    for (const how of ['damaged', 'no key', 'switch']) {
      const m = machine(), { key } = await m.init(), out = join(m.root, 'out'); writeFileSync(out, 'what was there');
      await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
      expect(kill(m, `place ${out}`, ['get', 'one', '--recovery-key-stdin', '--out', out, '--replace'], key).signal).toBe('SIGKILL');
      const records = join(m.gbrain, 'custody-unfinished'), aside = join(m.root, 'aside'); expect(found(m).length).toBe(1);
      if (how === 'damaged') writeFileSync(join(m.custody, 'state.json'), '{');
      if (how === 'no key') rmSync(m.keys, { recursive: true });
      if (how === 'switch') { renameSync(records, aside); expect(kill(m, 'switch_recorded', ['init', '--start-over', '--use-existing', '--recovery-key-stdin'], key).signal).toBe('SIGKILL'); rmSync(records, { recursive: true, force: true }); renameSync(aside, records); }
      const done = await m.run(['remove', '--readable-files']);
      expect([how, done.exit, found(m), unfinished(m)]).toEqual([how, how === 'damaged' ? 1 : 0, [], []]);
      if (how === 'damaged') expect([done.json.code, done.json.changed, done.json.message.includes('Deleted '), done.json.removed ?? done.json.detail.removed]).toEqual(['custody_state_unusable', 'partial', true, [expect.stringContaining('.gbrain-custody-')]]);
      cleanMachines();
    }
  });

  test('the trial restore is found again when the temporary folder is reached through a link', async () => {
    const m = machine(), { key } = await m.init(), storage = join(m.root, 'storage'), real = join(m.root, 'real'), link = join(m.root, 'link'); mkdirSync(real); symlinkSync(real, link);
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one')); await m.run(['backup', '--to-storage'], { target: folderStorage(storage) });
    expect(kill(m, 'new_published', ['recovery', 'confirm', '--recovery-key-stdin'], key, PLAIN, { CUSTODY_TEST_STORAGE: storage, TMPDIR: link }).signal).toBe('SIGKILL');
    const [left] = readdirSync(real); expect(left).toMatch(/^gbrain-custody-proof-/);
    await named(m, [{ kind: 'trial_restore', path: join(real, left!) }]);
    await m.run(['remove', '--readable-files']);
    expect([readdirSync(real), unfinished(m)]).toEqual([[], []]);
  });
});

describe('the folder of --write-files', () => {
  test('a second one is refused while files of the first are left that gbrain cannot delete', async () => {
    for (const how of ['changed', 'no key']) {
      const { m, key, folder, args, apply } = await ready(), again = [...args.slice(0, -1), join(m.root, 'second')], file = join(folder, 'files', 'file-0');
      expect(kill(m, 'name '.concat(join(folder, 'files', 'file-1')), await apply(), key).signal).toBe('SIGKILL');
      if (how === 'changed') writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
      else { rmSync(m.keys, { recursive: true }); expect((await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key))).exit).toBe(0); }
      const before = readFileSync(file);
      const preview = await m.run(again, piped(key));
      expect([preview.exit, preview.json.code, preview.json.reason, preview.out.includes(file)]).toEqual([2, 'custody_destination_exists', 'readable_files_left', true]);
      const { hash } = (await m.run(args.slice(0, -2), piped(key))).json;
      expect((await m.run([...again, '--apply', '--expect', hash], piped(key))).json.code).toBe('custody_destination_exists');
      expect([existsSync(join(m.root, 'second')), readFileSync(file).equals(before), (await m.run(['status'])).json.readable_pending]).toEqual([false, true, folder]);
      rmSync(file);
      expect((await m.run([...again, '--apply', '--expect', (await m.run(again, piped(key))).json.hash], piped(key))).exit).toBe(0);
      cleanMachines();
    }
  }, 60_000);

  test('it can never hold the machine key or the gbrain folder, also not at their usual places', async () => {
    const { key, args } = await ready(), m = machine();
    for (const folder of [join(m.home, '.config'), join(m.home, '.config', 'gbrain-machine-key'), join(m.home, '.gbrain')]) {
      const words = [...args.slice(0, -1), folder], before = tree(m.root);
      for (const all of [words, [...words, '--apply', '--expect', '0'.repeat(32)]]) expect([folder, (await m.run(all, piped(key))).exit, tree(m.root)]).toEqual([folder, 2, before]);
    }
    const inside = machine(), outer = join(inside.root, 'new'); inside.env.GBRAIN_HOME = outer;
    expect([(await inside.run([...args.slice(0, -1), outer], piped(key))).json.field, existsSync(outer)]).toEqual(['write-files', false]);
  });

  test('a file that replaces another is private under its temporary name, and gets a wider mode only in its place', async () => {
    const m = machine(), { key } = await m.init(), from = join(m.root, 'wide'), out = join(m.root, 'out');
    writeFileSync(from, 'readable text of one', { mode: 0o644 }); await m.run(['put', 'one', '--type', 'secret_file', '--from-file', from]);
    const words = ['get', 'one', '--recovery-key-stdin', '--out', out, '--replace', '--exact-mode'];
    writeFileSync(out, 'what was there');
    expect(kill(m, `place ${out}`, words, key).signal).toBe('SIGKILL');
    const temporary = readdirSync(m.root).filter(name => name.startsWith('.gbrain-custody-')).map(name => join(m.root, name));
    expect([temporary.map(path => [path, join(path, 'file')].map(at => statSync(at).mode & 0o777)), readFileSync(out, 'utf8')]).toEqual([[[0o700, 0o600]], 'what was there']);
    expect((await m.run(words, piped(key))).exit).toBe(0);
    expect([statSync(out).mode & 0o777, readFileSync(out, 'utf8')]).toEqual([0o644, 'readable text of one']);
  });
});

describe('many credentials', () => {
  test('more readable files than the process may open at once are refused before anything is written, with the number that is allowed', async () => {
    const a = machine(), { key } = await a.init();
    for (let at = 0; at < 60; at++) await a.run(['put', `file-${at}`, '--type', 'secret_file', '--stdin'], piped(`value ${at}`));
    const file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
    const m = machine(), folder = join(m.root, 'many'), args = ['restore', file, '--recovery-key-stdin', '--allow-unchecked-destination', '--json', '--write-files', folder];
    const limited = (words: string[]) => { const done = spawnSync('bash', ['-c', 'ulimit -n 80; exec "$@"', 'bash', process.execPath, CLI, 'custody', ...words], { env: environment(m), input: key }); return { exit: done.status, json: JSON.parse(String(done.stdout)) }; };
    const { hash } = (await m.run(args.filter(word => word !== '--json'), piped(key))).json, here = () => [existsSync(m.gbrain) ? tree(m.gbrain) : '', existsSync(m.keys), existsSync(folder)], before = here();
    let most = 0;
    for (const words of [args, [...args, '--apply', '--expect', hash]]) {
      const { exit, json } = limited(words);
      expect([exit, json.code, json.reason, json.changed, json.detail?.count ?? json.count]).toEqual([2, 'custody_input_invalid', 'too_many_files', 'nothing', 60]);
      most = json.detail?.most ?? json.most;
      expect(json.fix?.user_message ?? JSON.stringify(json)).toContain(`at most ${most}`);
    }
    expect([here(), most > 5 && most < 60]).toEqual([before, true]);
    const part = [...args, '--only', Array.from({ length: most }, (_, at) => `file-${at}`).join(',')];
    expect(limited([...part, '--apply', '--expect', limited(part).json.hash]).json).toMatchObject({ ok: true, readable_export: 'complete' });
    expect(readdirSync(join(folder, 'files')).map(name => [readFileSync(join(folder, 'files', name), 'utf8'), statSync(join(folder, 'files', name)).mode & 0o777])).toEqual(readdirSync(join(folder, 'files')).map(name => [`value ${name.slice(5)}`, 0o600]));
    expect(readdirSync(join(folder, 'files'))).toHaveLength(most);
  }, 60_000);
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

/** Another program can put a file at the same name, also one with the same bytes. Cleaning up deletes only what the command itself made. */
describe('cleaning up never deletes a file that another program put there', () => {
  const swapFor = (path: string, bytes: Uint8Array | string = readFileSync(path)): bigint => { writeFileSync(`${path}.new`, bytes, { mode: 0o600 }); renameSync(`${path}.new`, path); return statSync(path, { bigint: true }).ino; };
  const stored = async (): Promise<{ m: Machine; key: string; storage: string }> => {
    const m = machine(), { key } = await m.init(), storage = join(m.root, 'storage'); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    await m.run(['backup', '--to-storage'], { target: folderStorage(storage) }); return { m, key, storage };
  };
  const inoOf = (path: string): bigint => statSync(path, { bigint: true }).ino;

  test('a readable file with the same bytes that arrives before a failure or Ctrl-C stays and is named, and the others go', async () => {
    for (const how of ['EIO', 'SIGINT', 'SIGTERM']) for (const step of ['name <folder>/files/file-1', 'sync <folder>/files$', 'exported']) {
      const { m, folder, key, apply } = await ready(), [mine, other] = ['file-1', 'file-0'].map(name => join(folder, 'files', name));
      const done = run(m, how, step.replace('<folder>', folder), await apply(), key, { CUSTODY_TEST_REPLACE: other! });
      expect([how, step, done.status, readable(m), existsSync(mine!)]).toEqual([how, step, how === 'EIO' ? 1 : CODES[how as keyof typeof CODES], [other!], false]);
      const at = inoOf(other!), before = readFileSync(other!);
      for (const command of [['status'], ['auto-backup', 'off'], ['remove', '--readable-files']]) { const said = await m.text(command); expect([how, step, command, (said.out + said.err).includes(other!)]).toEqual([how, step, command, true]); }
      expect([inoOf(other!), readFileSync(other!).equals(before)]).toEqual([at, true]);
      if (how === 'EIO') expect(String(done.stderr) + String(done.stdout)).toContain('Not all of the ones that this command had written could be deleted');
      rmSync(other!); await m.run(['auto-backup', 'off']); expect(m.state().readable_pending).toBeNull();
      cleanMachines();
    }
  }, 120_000);

  test('a readable file that was changed before the restore failed stays, and the answer does not say that it was deleted', async () => {
    const { m, folder, key, apply } = await ready(), first = join(folder, 'files', 'file-0'), words = await apply();
    __setChangeStepForTest(step => { if (step === `name ${join(folder, 'files', 'file-1')}`) { writeFileSync(first, `${readFileSync(first, 'utf8')}\n`); throw Object.assign(new Error('stub'), { code: 'EIO' }); } });
    const done = await m.run(words, piped(key)); __setChangeStepForTest(null);
    expect([done.exit, done.json.readable_export, done.json.message.includes('were deleted'), readable(m), done.out.includes(first), m.state().readable_pending.files.length]).toEqual([1, 'failed', false, [first], true, 1]);
  });

  test('after a forced kill, files with the same bytes stay and are named, and the ones that the restore made go', async () => {
    const { m, folder, key, apply } = await ready(), [own, other] = ['file-0', 'file-1'].map(name => join(folder, 'files', name));
    expect(kill(m, 'exported', await apply(), key).signal).toBe('SIGKILL');
    const at = swapFor(other!); writeFileSync(join(folder, 'files', 'mine'), 'not from gbrain'); writeFileSync(join(folder, 'mine too'), 'not from gbrain');
    for (const command of [['auto-backup', 'off'], ['remove', '--readable-files']]) { const said = await m.text(command); expect([command, said.out.includes(other!), existsSync(own!), inoOf(other!)]).toEqual([command, true, false, at]); }
    expect([readdirSync(join(folder, 'files')).sort(), readFileSync(join(folder, 'mine too'), 'utf8')]).toEqual([['file-1', 'mine'], 'not from gbrain']);
  });

  test('files stay in a folder that was opened to others, and are named', async () => {
    const { m, folder, key, apply } = await ready();
    expect(kill(m, 'exported', await apply(), key).signal).toBe('SIGKILL'); chmodSync(folder, 0o755);
    for (const command of [['auto-backup', 'off'], ['remove', '--readable-files']]) { const said = await m.text(command); expect([command, said.out.includes(`rm -- ${join(folder, 'files', 'file-0')}`), readable(m).length]).toEqual([command, true, 2]); }
    chmodSync(folder, 0o700); await m.run(['auto-backup', 'off']); expect([existsSync(folder), m.state().readable_pending]).toEqual([false, null]);
  });

  test('a kill before any file has its name proves nothing about what is there later', async () => {
    const { m, folder, key, apply } = await ready(), first = join(folder, 'files', 'file-0');
    expect(kill(m, `write ${first} unnamed`, await apply(), key).signal).toBe('SIGKILL');
    expect(m.state().readable_pending.files.map((file: any) => file.made)).toEqual([null, null]);
    writeFileSync(first, values[0]!, { mode: 0o600 });
    for (const command of [['auto-backup', 'off'], ['remove', '--readable-files']]) { await m.run(command); expect(readFileSync(first).equals(values[0]!)).toBe(true); }
  });

  test('files of an earlier finished restore stay when a later one fails or is killed', async () => {
    const { m, folder, key, args, apply } = await ready(); expect((await m.run(await apply(), piped(key))).exit).toBe(0);
    const before = tree(folder), second = join(m.root, 'second'), again = [...args.slice(0, -1), second], { hash } = (await m.run(again, piped(key))).json;
    for (const [how, words] of [['EIO', again], ['kill', again]] as const) {
      if (how === 'kill') expect(kill(m, 'exported', [...words, '--apply', '--expect', hash], key).signal).toBe('SIGKILL'); else expect(run(m, how, 'exported', [...words, '--apply', '--expect', hash], key).status).toBe(1);
      await m.run(['remove', '--readable-files']);
      expect([how, tree(folder), existsSync(second)]).toEqual([how, before, false]);
    }
    expect([(await m.run(args, piped(key))).json.code, tree(folder)]).toEqual(['custody_destination_exists', before]);
  }, 60_000);

  test('a folder that another program makes just before the restore does is not used and not removed', async () => {
    const { m, folder, key, apply } = await ready(), words = await apply();
    __setChangeStepForTest(step => { if (step === `folder ${folder}`) mkdirSync(folder); });
    const done = await m.run(words, piped(key)); __setChangeStepForTest(null);
    expect([done.exit, done.json.code, readdirSync(folder), existsSync(m.custody)]).toEqual([2, 'custody_destination_exists', [], false]);
  });

  test('two get commands with one output path: the one that fails leaves the file of the other', async () => {
    const m = machine(), { key } = await m.init(), out = join(m.root, 'out'); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    __setChangeStepForTest(step => { if (step !== `name ${out}`) return; expect(spawnSync(process.execPath, [CLI, 'custody', 'get', 'one', '--recovery-key-stdin', '--out', out, '--allow-unchecked-destination'], { env: environment(m), input: key }).status).toBe(0); });
    const done = await get(m, 'one', key, out); __setChangeStepForTest(null);
    expect([done.json.code, readFileSync(out, 'utf8')]).toEqual(['custody_destination_exists', 'readable text of one']);
    const late = join(m.root, 'late'); let ino = 0n;
    __setChangeStepForTest(step => { if (step === `sync ${m.root}` && existsSync(late)) { ino = swapFor(late); throw Object.assign(new Error('stub'), { code: 'EIO' }); } });
    const failed = await get(m, 'one', key, late); __setChangeStepForTest(null);
    expect([failed.exit, failed.out.includes(late), inoOf(late)]).toEqual([1, true, ino]);
  });

  test('a new key file that another program replaces stays', async () => {
    for (const disk of [PLAIN, NAMED]) {
      const m = machine(), { key } = await m.init(), theirs = `${await newIdentity()}\n`; let path = '';
      if (disk === NAMED) __setUnnamedForTest(false);
      __setChangeStepForTest(step => { const found = /^check (.*\.key)$/.exec(step); if (found && !path) { path = found[1]!; swapFor(path, theirs); } });
      const done = await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key)); __setChangeStepForTest(null); __setUnnamedForTest(true);
      expect([done.exit, readFileSync(path, 'utf8')]).toEqual([1, theirs]);
      await m.run(['remove', '--readable-files']); expect(readFileSync(path, 'utf8')).toBe(theirs); cleanMachines();
    }
  });

  test('a replaced temporary file stays and is named, and the owner can end the notice', async () => {
    const m = machine(), { key } = await m.init(), out = join(m.root, 'out'); writeFileSync(out, 'what was there');
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    expect(kill(m, `place ${out}`, ['get', 'one', '--recovery-key-stdin', '--out', out, '--replace'], key).signal).toBe('SIGKILL');
    const folder = join(m.root, readdirSync(m.root).find(name => name.startsWith('.gbrain-custody-'))!), ino = swapFor(join(folder, 'file')), left = [{ kind: 'temporary_file', path: folder, keep: 'replaced' }];
    await named(m, left); await m.run(['auto-backup', 'off']); await named(m, left);
    expect((await m.text(['status'])).out).toContain(`rm -rf -- ${folder}`);
    await m.run(['remove', '--readable-files']);
    expect([inoOf(join(folder, 'file')), (await m.run(['status'])).json.leftovers, unfinished(m)]).toEqual([ino, [], []]);
  });

  test('nothing goes from the trial folder when one thing in it, however deep, is not what the trial put there', async () => {
    const { m, key, storage } = await stored(), changes: Record<string, (folder: string, files: string[]) => void> = {
      'the same name and bytes, deep inside': (_, files) => { swapFor(files.find(path => path.includes('/versions/'))!); },
      'the same record': (_, files) => { swapFor(files.find(path => path.endsWith('state.json'))!); },
      'the same key': (_, files) => { swapFor(files.find(path => path.endsWith('machine.key'))!); },
      'a file of its own that was changed': (_, files) => { const path = files.find(item => item.includes('/versions/'))!; writeFileSync(path, readFileSync(path)); },
      'one more file': (_, files) => { writeFileSync(join(files.find(path => path.includes('/versions/'))!, '..', 'mine'), 'not from gbrain'); },
      'a link': folder => { symlinkSync(m.home, join(folder, '.gbrain', 'link')); },
      'a folder that lets others in': folder => { chmodSync(folder, 0o755); },
    };
    for (const [what, change] of Object.entries(changes)) for (const how of ['kill', 'EIO']) {
      const temporary = mkdtempSync(join(m.root, 't-')), files = (folder: string): string[] => readdirSync(folder, { recursive: true, withFileTypes: true }).filter(item => item.isFile()).map(item => join(item.parentPath, item.name));
      const words = ['recovery', 'confirm', '--recovery-key-stdin'], trial = () => join(temporary, readdirSync(temporary)[0]!); let before = '';
      if (how === 'kill') { expect(kill(m, 'delete '.concat(temporary), words, key, PLAIN, { CUSTODY_TEST_STORAGE: storage, TMPDIR: temporary }).signal).toBe('SIGKILL'); change(trial(), files(trial())); before = tree(temporary); }
      else {
        const old = process.env.TMPDIR; process.env.TMPDIR = temporary;
        __setChangeStepForTest(step => { if (step.startsWith(`delete ${temporary}`)) { change(trial(), files(trial())); before = tree(temporary); } });
        try { await m.run(words, { ...piped(key), target: folderStorage(storage) }); } finally { __setChangeStepForTest(null); if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old; }
      }
      const left = [{ kind: 'trial_restore', path: trial(), keep: 'replaced' }];
      await named(m, left); await m.run(['auto-backup', 'off']); await named(m, left); await m.run(['remove', '--readable-files']);
      expect([what, how, tree(temporary), (await m.run(['status'])).json.leftovers]).toEqual([what, how, before, []]);
    }
  }, 120_000);

  test('a file that is swapped while the trial folder is being deleted stays, with everything after it', async () => {
    const { m, key, storage } = await stored(), temporary = mkdtempSync(join(m.root, 't-'));
    expect(kill(m, `delete ${temporary}`, ['recovery', 'confirm', '--recovery-key-stdin'], key, PLAIN, { CUSTODY_TEST_STORAGE: storage, TMPDIR: temporary }).signal).toBe('SIGKILL');
    let kept = '';
    __setChangeStepForTest(step => { const path = /^delete (.*\.age)$/.exec(step)?.[1]; if (path && !kept) { kept = path; swapFor(path); } });
    await m.run(['auto-backup', 'off']); __setChangeStepForTest(null);
    expect([kept !== '', existsSync(kept)]).toEqual([true, true]);
    await named(m, [{ kind: 'trial_restore', path: join(temporary, readdirSync(temporary)[0]!), keep: 'replaced' }]);
  });

  test('get --replace and restore --write-files are refused where the disk keeps no creation times, before anything is written', async () => {
    const { m, key, folder, args } = await ready(), out = join(m.root, 'out'); await m.run([...args.slice(0, -2), '--apply', '--expect', (await m.run(args.slice(0, -2), piped(key))).json.hash], piped(key)); writeFileSync(out, 'what was there');
    const before = tree(m.root);
    __setStatForTest(path => { const stat = statSync(path, { bigint: true }); stat.birthtimeNs = 0n; return stat; });
    for (const words of [args, ['get', 'file-0', '--recovery-key-stdin', '--out', out, '--replace']]) expect([(await m.run(words, piped(key))).json.reason, tree(m.root)]).toEqual(['no_creation_time', before]);
    expect([(await get(m, 'file-0', key, join(m.root, 'fine'))).exit, existsSync(folder)]).toEqual([0, false]);
  });

  test('a restore of an empty backup that fails says so', async () => {
    const a = machine(), { key } = await a.init(), file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
    for (const step of ['folder', 'check', 'new_ready']) {
      const m = machine(), args = ['restore', file, '--recovery-key-stdin', '--write-files', join(m.root, 'w')], { hash } = (await m.run(args, piped(key))).json;
      __setChangeStepForTest(name => { if (name.startsWith(step)) throw Object.assign(new Error('stub'), { code: 'EIO' }); });
      const done = await m.run([...args, '--apply', '--expect', hash], piped(key)); __setChangeStepForTest(null);
      expect([step, done.exit, done.json.ok, existsSync(m.custody), existsSync(join(m.root, 'w'))]).toEqual([step, 1, false, false, false]);
    }
  });
});
