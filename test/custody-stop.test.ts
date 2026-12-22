/** A command that is stopped or killed, or whose disk fails, while a readable file is half written leaves nothing readable. What a kill can leave at any other moment is named by the next command. */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanMachines, findLeaks, folderStorage, machine, memoryStorage, owner, piped, tree, type Answer, type Machine } from './helpers/custody-home.ts';

afterEach(cleanMachines);
const CHILD = join(import.meta.dir, 'helpers', 'custody-stop-child.ts'), CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
const big = (label: string): Buffer => Buffer.from(`${label}\n`.repeat(Math.ceil(700_000 / (label.length + 1))));
const values = [big('a synthetic secret line, number one'), big('a synthetic secret line, number two')];
const environment = (m: Machine): Record<string, string> => Object.fromEntries(Object.entries({ ...process.env, ...m.env, NODE_ENV: undefined }).filter((item): item is [string, string] => item[1] !== undefined));
/** Files get no name until they are complete. `NAMED` is a disk that can't do that. */
const PLAIN: string[] = [], NAMED = ['named'];
const run = (m: Machine, how: string, which: number, args: string[], input: string, disk = PLAIN) => spawnSync(process.execPath, [CHILD, ...disk, how, String(which), ...args], { env: environment(m), input });

/** A second machine that is about to restore two large files from a backup. `folder` is where they go. */
async function ready(): Promise<{ m: Machine; key: string; folder: string; args: string[]; apply: () => Promise<string[]> }> {
  const a = machine(); const { key } = await a.init();
  for (const [at, value] of values.entries()) await a.run(['put', `file-${at}`, '--type', 'secret_file', '--stdin'], piped(value));
  const file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
  const m = machine(), folder = join(m.root, 'opened'), args = ['restore', file, '--recovery-key-stdin', '--write-files', folder];
  return { m, key, folder, args, apply: async () => [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash] };
}
const readable = (m: Machine): string[] => findLeaks(m.root, [Buffer.from('a synthetic secret line, number one'), Buffer.from('a synthetic secret line, number two')]);
const unfinished = (m: Machine): string[] => existsSync(join(m.gbrain, 'custody-unfinished')) ? readdirSync(join(m.gbrain, 'custody-unfinished')) : [];
const get = (m: Machine, id: string, key: string, out: string): Promise<Answer> => m.run(['get', id, '--recovery-key-stdin', '--out', out], piped(key));

describe('an ordinary stop while a readable file is half written', () => {
  for (const how of ['SIGINT', 'SIGTERM', 'SIGHUP', 'EIO', 'ENOSPC']) {
    test(`${how} during restore --write-files leaves the encrypted copies only`, async () => {
      for (const [which, disk] of [[1, PLAIN], [2, PLAIN], [1, NAMED], [2, NAMED]] as const) {
        const { m, key, folder, args, apply } = await ready();
        const done = run(m, how, which, await apply(), key, disk);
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
      for (const disk of [PLAIN, NAMED]) {
        const done = run(m, how, 1, ['get', 'one', '--recovery-key-stdin', '--out', out], key, disk);
        expect([done.signal, done.status, readdirSync(folder), readable(m)]).toEqual([null, CODES[how as 'SIGINT'] ?? 1, [], []]);
        writeFileSync(out, 'what was there');
        const over = run(m, how, 1, ['get', 'one', '--recovery-key-stdin', '--out', out, '--replace'], key, disk);
        expect([over.status, readdirSync(folder), readFileSync(out, 'utf8'), readable(m)]).toEqual([CODES[how as 'SIGINT'] ?? 1, ['file'], 'what was there', []]);
        rmSync(out);
      }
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

describe('a forced kill while a readable file is half written, on a disk without unnamed files', () => {
  const killed = async (which: number) => {
    const all = await ready();
    expect(run(all.m, 'SIGKILL', which, await all.apply(), all.key, NAMED).signal).toBe('SIGKILL');
    return all;
  };
  const LINE = 'gbrain custody remove --readable-files';

  test('every command names the files and the exact line that deletes them, also one that only reads or fails', async () => {
    const { m, key, folder } = await killed(2);
    const left = join(folder, 'files', 'file-0');
    // The half-written file itself has a name that only gbrain makes, so the first command deletes it.
    expect(readable(m).length).toBe(2);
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
    const { m, key, folder } = await killed(2);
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
    const { m, folder } = await killed(2);
    writeFileSync(join(m.custody, 'state.json'), JSON.stringify({ ...m.state(), readable_pending: null }));
    const before = tree(folder);
    expect((await m.run(['remove', '--readable-files'])).json).toEqual({ ok: true, removed: [], kept: [], folder: null });
    expect((await m.text(['remove', '--readable-files'])).out).toContain('nothing was deleted');
    expect(tree(folder).split('\n').filter(row => row.includes('file-0'))).toEqual(before.split('\n').filter(row => row.includes('file-0')));
    for (const more of [['name'], ['--accept-loss'], ['--pending', 'cb_0000000000000001']]) expect((await m.run(['remove', ...more, '--readable-files'])).json.code).toBe('custody_input_invalid');
  }, 60_000);

  test('starting over deletes them first, or names them when the old key is gone', async () => {
    for (const lost of [false, true]) {
      const { m, key, folder } = await killed(2);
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
  const KILL = join(import.meta.dir, 'helpers', 'custody-kill-child.ts');
  const kill = (m: Machine, at: string, args: string[], input: string, disk = PLAIN, more: Record<string, string> = {}): { signal: string | null; steps: string[]; exit: number } => {
    // With no umask, a file that is created open and restricted afterwards would show.
    const done = spawnSync('bash', ['-c', 'umask 000; exec "$@"', 'bash', process.execPath, KILL, ...disk, at, ...args], { env: { ...environment(m), ...more }, input });
    return done.signal ? { signal: done.signal, steps: [], exit: -1 } : { signal: null, ...JSON.parse(done.stdout.toString()) };
  };
  const twoSmall = async (): Promise<{ key: string; bytes: Buffer }> => {
    const a = machine(); const { key } = await a.init();
    for (const id of ['one', 'two']) await a.run(['put', id, '--type', 'secret_file', '--stdin'], piped(`readable text of ${id}`));
    const file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
    const bytes = readFileSync(file); cleanMachines();
    return { key, bytes };
  };
  /** Every file with readable text. Whatever the step, each is the owner's alone from the moment it has a name. */
  const found = (m: Machine): string[] => {
    const files = findLeaks(m.root, [Buffer.from('readable text of')]).sort();
    expect(files.map(path => (statSync(path).mode & 0o777).toString(8))).toEqual(files.map(() => '600'));
    return files;
  };

  /** `status`, `doctor` and `list` name each thing that is left, and change nothing at all. */
  const named = async (m: Machine, left: Array<{ kind: string; path: string }>): Promise<void> => {
    const before = tree(m.root), all = (await m.run(['status'])).json;
    expect(all.leftovers.toSorted((a: any, b: any) => a.path < b.path ? -1 : 1)).toEqual(left.toSorted((a, b) => a.path < b.path ? -1 : 1));
    for (const command of ['status', 'list', 'doctor']) { const said = await m.text([command]); for (const { path } of left) expect([command, (said.out + said.err).includes(path)]).toEqual([command, true]); }
    expect(tree(m.root)).toBe(before);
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

  test('restore --write-files on a disk without unnamed files leaves private files only, and the next command deals with each', async () => {
    const { key, bytes } = await twoSmall();
    let temporaries = 0;
    for (let at = 1; ; at++) {
      const m = machine(), file = join(m.root, 'b.age'), folder = join(m.root, 'opened'); writeFileSync(file, bytes);
      const args = ['restore', file, '--recovery-key-stdin', '--write-files', folder];
      const { signal } = kill(m, String(at), [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash], key, NAMED);
      if (existsSync(folder)) expect([folder, join(folder, 'files')].filter(existsSync).map(path => statSync(path).mode & 0o777)).toEqual(existsSync(join(folder, 'files')) ? [0o700, 0o700] : [0o700]);
      temporaries += found(m).filter(path => path.endsWith('.tmp')).length;
      if (!signal) { expect(found(m)).toHaveLength(2); break; }
      const unused = existsSync(m.custody) || !existsSync(m.keys) ? [] : readdirSync(m.keys).map(name => ({ kind: 'machine_key', path: join(m.keys, name) }));
      await named(m, [...found(m).filter(path => path.endsWith('.tmp')).map(path => ({ kind: 'temporary_file', path })), ...unused]);
      await m.run(['remove', '--readable-files']);
      expect([at, found(m), unfinished(m), unused.filter(item => existsSync(item.path))]).toEqual([at, [], [], []]);
      cleanMachines();
    }
    expect(temporaries).toBeGreaterThan(0);
  }, 180_000);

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

  for (const disk of [PLAIN, NAMED]) test(`init leaves whole key files only${disk.length ? ', on a disk without unnamed files,' : ''} and the next init removes the unused machine key`, async () => {
    for (let at = 1; ; at++) {
      const m = machine(), first = join(m.root, 'first.key'), second = join(m.root, 'second.key');
      const { signal } = kill(m, String(at), ['init', '--recovery-out', first], '', disk), left = keyFiles(m);
      expect([at, left.filter(path => !whole(path)), left.length <= 2]).toEqual([at, [], true]);
      if (!signal) { expect([at > 8, left.length]).toEqual([true, 2]); break; }
      const kept = existsSync(first) ? readFileSync(first, 'latin1') : null, ready = existsSync(join(m.custody, 'state.json')), unused = existsSync(m.keys) ? readdirSync(m.keys).map(name => join(m.keys, name)) : [];
      await named(m, ready ? [] : [...(kept === null ? [] : [{ kind: 'recovery_key', path: first }]), ...unused.map(path => ({ kind: 'machine_key', path }))]);
      if (!ready) expect((await m.run(['init', '--recovery-out', second])).exit).toBe(0);
      else await m.run(['auto-backup', 'off']);
      // Only the owner's own recovery file stays, and it is never touched.
      expect([at, existsSync(first) ? readFileSync(first, 'latin1') : null, readdirSync(m.keys)]).toEqual([at, kept, [`${m.state().machine_key.id}.key`]]);
      await named(m, ready || kept === null ? [] : [{ kind: 'recovery_key', path: first }]);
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
      await named(m, [...extra.map(name => ({ kind: 'machine_key', path: join(m.keys, name) })), ...(existsSync(next) && recovery.written_to !== next ? [{ kind: 'recovery_key', path: next }] : [])]);
      await m.run(['auto-backup', 'off']);
      const { machine_key: used } = m.state();
      expect([change, at, readdirSync(m.keys).sort()]).toEqual([change, at, [...new Set([before, used.id])].map(id => `${id}.key`).sort()]);
      const out = join(m.root, 'read'); await m.run(['get', 'one', '--out', out], owner);
      expect(readFileSync(out, 'utf8')).toBe('readable text of one');
      if (!signal) { expect(at).toBeGreaterThan(8); break; }
      cleanMachines();
    }
  }, 240_000);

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
    let seen = 0;
    for (let at = 1; ; at++) {
      const m = machine(), { key, keyFile } = await m.init(), temporary = join(m.root, 'temporary'), storage = join(m.root, 'storage'); rmSync(keyFile); mkdirSync(temporary);
      await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
      expect((await m.run(['backup', '--to-storage'], { target: folderStorage(storage) })).json).toMatchObject({ ok: true });
      const { signal } = kill(m, String(at), ['recovery', 'confirm', '--recovery-key-stdin'], key, PLAIN, { CUSTODY_TEST_STORAGE: storage, TMPDIR: temporary });
      const proofs = () => readdirSync(temporary).filter(name => name.startsWith('gbrain-custody-proof-'));
      seen += proofs().length;
      expect([at, proofs().map(name => statSync(join(temporary, name)).mode & 0o777), keyFiles(m).filter(path => !whole(path)), found(m)]).toEqual([at, proofs().map(() => 0o700), [], []]);
      await named(m, proofs().map(name => ({ kind: 'trial_restore', path: join(temporary, name) })));
      await m.run(['auto-backup', 'off']);
      expect([at, proofs(), keyFiles(m).length, unfinished(m)]).toEqual([at, [], 1, []]);
      if (!signal) { expect(at).toBeGreaterThan(8); break; }
      cleanMachines();
    }
    expect(seen).toBeGreaterThan(3);
  }, 180_000);
});

describe('many credentials', () => {
  test('more files than the process may open at once all arrive, whole and private', async () => {
    const m = machine(), folder = join(m.root, 'many');
    const script = `import { writeOutputs } from ${JSON.stringify(join(import.meta.dir, '..', 'src', 'core', 'custody', 'output.ts'))};
      const files = Array.from({ length: 300 }, (_, at) => ({ path: ${JSON.stringify(folder)} + '/file-' + at, bytes: Buffer.from('value ' + at) }));
      await writeOutputs({ home: ${JSON.stringify(m.gbrain)}, custody: ${JSON.stringify(m.custody)}, creds: ${JSON.stringify(m.creds)} }, files);`;
    await m.init();
    const file = join(m.root, 'many.ts'); writeFileSync(file, script);
    const done = spawnSync('bash', ['-c', 'ulimit -n 120; exec "$@"', 'bash', process.execPath, file], { env: environment(m) });
    expect([done.status, String(done.stderr)]).toEqual([0, '']);
    const names = readdirSync(folder);
    expect([names.length, names.every(name => readFileSync(join(folder, name), 'utf8') === `value ${name.slice(5)}` && (statSync(join(folder, name)).mode & 0o777) === 0o600)]).toEqual([300, true]);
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
