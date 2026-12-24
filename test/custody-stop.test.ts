/** A command that is stopped, or whose disk fails, while a readable file is half written leaves nothing readable, and the end of a restore says which files are there. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanMachines, memoryStorage, piped, tree } from './helpers/custody-home.ts';
import { afterRestart, CLI, CODES, environment, followLine, get, kill, readable, ready, run, unfinished, values } from './helpers/custody-stopped.ts';
import { __setStatForTest } from '../src/core/custody/state.ts';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';

beforeEach(() => __setStatForTest(afterRestart));
afterEach(() => __setStatForTest(null));
afterEach(cleanMachines);

describe('an ordinary stop while a readable file is half written', () => {
  test('a stop that comes when a finished restore has answered already does not turn it into a failure', async () => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const { m, key, folder, apply } = await ready();
      const done = run(m, 'none', 'no such step', await apply(), key, { CUSTODY_TEST_AFTER: signal });
      expect([signal, done.signal, done.status, readdirSync(join(folder, 'files')).length]).toEqual([signal, null, 0, 2]);
      expect(done.stdout.toString()).toContain('Restored 2 credentials');
    }
  }, 60_000);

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
      const over = run(m, how, 1, ['get', 'one', '--recovery-key-stdin', '--out', out], key);
      expect([over.status, readdirSync(folder), readFileSync(out, 'utf8'), readable(m)]).toEqual([2, ['file'], 'what was there', []]);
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
  const LINE = 'rm -- ';

  test('every command names the files and the exact line that deletes them, also one that only reads or fails, and none deletes them', async () => {
    const { m, key, folder } = await killed();
    const left = join(folder, 'files', 'file-0');
    expect(readable(m)).toEqual([left]);
    for (const args of [['list'], ['status'], ['doctor'], ['status', '--require-protected'], ['status', 'nothing'], ['get', 'nothing', '--recovery-key-stdin', '--out', join(m.root, 'x')], ['backup', '--list'], ['remove', 'nothing'], ['get', 'file-1', '--recovery-key-stdin', '--out', join(folder, 'mine')]]) {
      const { out } = await m.run(args, piped(key)), text = await m.text(args, piped(key));
      for (const said of [out, text.out + text.err]) expect([args.join(' '), said.includes(left), said.includes(LINE)]).toEqual([args.join(' '), true, true]);
    }
    expect(readable(m).sort()).toEqual([left, join(folder, 'mine')].sort());
    const before = tree(m.creds) + readdirSync(join(m.custody, 'versions')).join(), done = await m.run(['remove', '--leftover-notices']);
    expect([done.exit, done.json.reason, done.json.kept, readable(m).length]).toEqual([2, 'leftovers_stay', [left], 2]);
    rmSync(join(folder, 'mine')); await followLine(m, folder);
    expect([readable(m), tree(m.creds) + readdirSync(join(m.custody, 'versions')).join()]).toEqual([[], before]);
    expect((await m.run(['list'])).out).not.toContain('custody_restore_partial'); await m.run(['auto-backup', 'off']); expect(m.state().readable_pending).toBeNull();
  }, 60_000);

  test('a file that was edited since, or that somebody else put there, is named and never deleted', async () => {
    const { m, key, folder } = await killed();
    const left = join(folder, 'files', 'file-0'), other = join(folder, 'files', 'other');
    writeFileSync(left, 'my own edit'); writeFileSync(other, 'not from gbrain');
    for (const args of [['remove', '--leftover-notices'], ['auto-backup', 'off'], ['remove', '--leftover-notices']]) {
      const done = await m.run(args);
      expect([done.exit, done.out.includes(left), done.out.includes('does not delete them'), done.out.includes(other)]).toEqual([args[0] === 'remove' ? 2 : 0, true, true, false]);
    }
    expect([readFileSync(left, 'utf8'), readFileSync(other, 'utf8')]).toEqual(['my own edit', 'not from gbrain']);
    expect((await m.run(['status', '--require-protected'], { target: memoryStorage().target })).json.readable_pending).toBe(folder);
    expect((await get(m, 'file-0', key, join(m.root, 'fine'))).exit).toBe(0);
    rmSync(folder, { recursive: true }); await m.run(['auto-backup', 'off']);
    expect(m.state().readable_pending).toBeNull();
  }, 60_000);

  test('without a record nothing is deleted, and the answer says so', async () => {
    const { m, folder } = await killed();
    writeFileSync(join(m.custody, 'state.json'), JSON.stringify({ ...m.state(), readable_pending: null }));
    const before = tree(folder);
    expect((await m.run(['remove', '--leftover-notices'])).json).toEqual({ ok: true, ended: [], kept: [] });
    expect((await m.text(['remove', '--leftover-notices'])).out).toContain('Nothing was deleted');
    expect(tree(folder).split('\n').filter(row => row.includes('file-0'))).toEqual(before.split('\n').filter(row => row.includes('file-0')));
    for (const more of [['name'], ['--accept-loss'], ['--pending', 'cb_0000000000000001']]) expect((await m.run(['remove', ...more, '--leftover-notices'])).json.code).toBe('custody_input_invalid');
  }, 60_000);

  test('starting over names them, also when the old key is gone', async () => {
    for (const lost of [false, true]) {
      const { m, key, folder } = await killed();
      const left = join(folder, 'files', 'file-0');
      if (lost) rmSync(m.keys, { recursive: true });
      const done = await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key));
      expect([lost, done.exit, existsSync(left), done.out.includes(left)]).toEqual([lost, 0, true, true]);
      await followLine(m, folder);
    }
  }, 60_000);
});

describe('the very end of a restore with readable files', () => {
  test('a stop that comes after the restore was saved as done changes nothing, and the answer lists the files', async () => {
    for (const existing of [false, true]) for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) for (const again of ['', 'SIGKILL delete ']) {
      const { m, folder, key, apply } = await ready(); if (existing) await m.init();
      const done = run(m, signal, 'settled', await apply(), key, again ? { CUSTODY_TEST_THEN: again } : {}), said = `${done.stdout}${done.stderr}`;
      expect([signal, done.signal, done.status, readable(m).length, said.includes(join(folder, 'files', 'file-1')), said.includes(`rm -r -- ${folder}`)]).toEqual([signal, null, 0, 2, true, true]);
      expect((await m.run(['status'])).json.readable_pending).toBe(null);
    }
  }, 60_000);

  test('a save that fails there deletes the files, or keeps them on the record until each one is gone', async () => {
    for (const [then, step] of [['', ''], ['SIGINT', 'delete '], ['SIGKILL', 'delete '], ['SIGKILL', 'files/file-1'], ['SIGKILL', 'opened/files'], ['EIO', 'delete '], ['EIO', 'files/file-1']] as const) {
      const { m, folder, key, apply } = await ready();
      const done = run(m, 'EIO', 'settled', await apply(), key, then ? { CUSTODY_TEST_THEN: `${then} ${step}` } : {}), said = `${done.stdout}${done.stderr}`;
      const left = readable(m), gone = then === '' || then === 'SIGINT';
      expect([then, step, done.signal, done.status, left.length > 0]).toEqual([then, step, then === 'SIGKILL' ? 'SIGKILL' : null, then === 'SIGKILL' ? null : 1, !gone]);
      if (then !== 'SIGKILL') expect([said.includes('were deleted'), said.includes(`rm -r -- ${folder}`)]).toEqual([gone, !gone]);
      expect([existsSync(folder), (await m.run(['status'])).json.readable_pending]).toEqual([!gone, gone ? null : folder]);
      const seen = [await m.text(['status']), await m.text(['auto-backup', 'off'])].map(answer => answer.out + answer.err);
      for (const path of left) expect([then, step, seen.map(text => text.includes(path))]).toEqual([then, step, [true, true]]);
      if (!gone) { expect((await m.run(['status', '--require-protected'])).exit).toBe(1); await m.run(['remove', '--leftover-notices']); expect(readable(m)).toEqual(left); }
    }
  }, 120_000);

  test('the answer names what is left also when the record cannot be written again', async () => {
    const { m, folder, key, apply } = await ready(), args = await apply();
    __setChangeStepForTest(step => { if (step === 'settled') { chmodSync(m.custody, 0o500); throw Object.assign(new Error('stub'), { code: 'EIO' }); } if (step.startsWith('delete ')) throw new Error('stub'); });
    try { const done = await m.run(args, piped(key)); expect([done.json.code, done.json.readable_left, done.json.message.includes(folder), done.json.message.includes('were deleted')]).toEqual(['custody_restore_partial', folder, true, false]); }
    finally { __setChangeStepForTest(null); chmodSync(m.custody, 0o700); }
    expect(readable(m).length).toBe(2);
  });
});
