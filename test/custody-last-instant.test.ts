/**
 * Another program's file that takes a name in the last instant before gbrain deletes or replaces something there is never lost. It keeps
 * its name, or stands beside it and is named together with what it was called, also when gbrain is killed in the middle.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { __setLeasesForTest } from '../src/core/custody/alone.ts';
import { __setNetworkDiskForTest, isNetwork, mountOf } from '../src/core/custody/owner-only.ts';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';
import { __setPlainRenamesForTest } from '../src/core/custody/libc.ts';
import { __setUnnamedForTest } from '../src/core/custody/unnamed.ts';
import { cleanMachines, folderStorage, machine, memoryStorage, owner, piped, tree, type Answer, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(() => { __setChangeStepForTest(null); __setLeasesForTest(true); __setNetworkDiskForTest(null); __setUnnamedForTest(true); __setPlainRenamesForTest(false); cleanMachines(); });
const KILL = join(import.meta.dir, 'helpers', 'custody-kill-child.ts');
const STOP = join(import.meta.dir, 'helpers', 'custody-stop-child.ts');
const THEIRS = 'another program wrote this';
const inoOf = (path: string): bigint => statSync(path, { bigint: true }).ino;
/** As most programs save a file: written beside it, then renamed over it. */
function theirs(path: string, text = THEIRS): bigint { const beside = `${path}.theirs`; writeFileSync(beside, text, { mode: 0o600 }); renameSync(beside, path); return inoOf(path); }
/** Runs `work`, and does `then` once, at the first step with this name. */
async function at<T>(step: string | RegExp, then: (name: string) => void, work: () => Promise<T>): Promise<T> {
  let done = false;
  __setChangeStepForTest(name => { if (!done && (typeof step === 'string' ? name === step : step.test(name))) { done = true; then(name); } });
  try { const answer = await work(); expect([String(step), done]).toEqual([String(step), true]); return answer; } finally { __setChangeStepForTest(null); }
}
/** Kills the real command at a step. */
const kill = (m: Machine, step: string, args: string[], input: string, more: Record<string, string> = {}, disk: string[] = []): string | null =>
  spawnSync(process.execPath, [KILL, ...disk, step, ...args], { env: Object.fromEntries(Object.entries({ ...process.env, ...m.env, NODE_ENV: undefined, ...more }).filter((item): item is [string, string] => item[1] !== undefined)), input }).signal;
const says = (m: Machine, ...parts: string[]): Promise<void> => sayIn(['status', 'list', 'doctor'], m, ...parts);
const sayIn = async (commands: string[], m: Machine, ...parts: string[]): Promise<void> => {
  for (const command of commands) { const said = await m.text([command]), all = said.out + said.err; for (const part of parts) expect([command, part, all.includes(part)]).toEqual([command, part, true]); }
};
const strict = async (m: Machine): Promise<number> => (await m.run(['status', '--require-protected'], { target: memoryStorage().target })).exit;
const files = (folder: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' }).map(name => join(folder, name)).filter(path => statSync(path).isFile());
const holding = (folder: string, text = THEIRS): string[] => files(folder).filter(path => readFileSync(path, 'utf8') === text);

async function ready(second = 'two'): Promise<{ m: Machine; key: string; folder: string; apply: string[] }> {
  const a = machine(), { key } = await a.init(), file = join(a.root, 'o', 'b.age');
  for (const name of ['one', second]) await a.run(['put', name, '--type', 'secret_file', '--stdin'], piped(`readable text of ${name}`));
  await a.run(['backup', '--out', file]);
  const m = machine(), folder = join(m.root, 'opened'), args = ['restore', file, '--recovery-key-stdin', '--write-files', folder];
  return { m, key, folder, apply: [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash] };
}
const failing = (then: (name: string) => void, step: string) => (name: string): void => { if (name === 'exported') throw Object.assign(new Error('stub'), { code: 'EIO' }); if (name === step) then(name); };
async function stored(): Promise<{ m: Machine; key: string; out: string; get: string[] }> {
  const m = machine(), { key } = await m.init(), out = join(m.root, 'out');
  await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
  return { m, key, out, get: ['get', 'one', '--recovery-key-stdin', '--out', out] };
}

describe('the readable files of a restore that fails', () => {
  test('a file that arrives after the last look before its delete stays under its name, and the answer names it', async () => {
    const { m, key, folder, apply } = await ready(), path = join(folder, 'files', 'one'); let ino = 0n;
    __setChangeStepForTest(failing(() => { ino = theirs(path); }, `remove ${path}`));
    const done = await m.run(apply, piped(key)); __setChangeStepForTest(null);
    expect([existsSync(path) && readFileSync(path, 'utf8'), ino > 0n, existsSync(path) && inoOf(path) === ino]).toEqual([THEIRS, true, true]);
    expect([done.exit, done.json.readable_export, done.json.message.includes('were deleted'), done.out.includes(path), holding(folder)]).toEqual([1, 'failed', false, true, [path]]);
  });

  test('when its name is taken again before it is back, both stay, and every command names it with what it was called', async () => {
    const { m, key, folder, apply } = await ready(), path = join(folder, 'files', 'one');
    __setChangeStepForTest(name => { failing(() => { theirs(path); }, `remove ${path}`)(name); if (name === `back ${path}`) writeFileSync(path, 'a third one'); });
    const done = await m.run(apply, piped(key)); __setChangeStepForTest(null);
    const [aside] = holding(folder);
    expect([readFileSync(path, 'utf8'), dirname(aside ?? ''), aside === path, basename(aside ?? '').endsWith('-one')]).toEqual(['a third one', join(folder, 'files'), false, true]);
    expect(done.out.includes(aside!)).toBe(true);
    await says(m, aside!, `which was called ${path}`);
  });

  test('on a disk whose renames always replace it gets its name back too, and never over another file', async () => {
    for (const taken of [false, true]) {
      const { m, key, folder, apply } = await ready(), path = join(folder, 'files', 'one'); __setPlainRenamesForTest(true);
      __setChangeStepForTest(name => { failing(() => { theirs(path); }, `remove ${path}`)(name); if (taken && name === `back ${path}`) writeFileSync(path, 'a third one'); });
      const done = await m.run(apply, piped(key)); __setChangeStepForTest(null);
      expect([taken, readFileSync(path, 'utf8'), holding(folder).length, files(folder).filter(at => readFileSync(at, 'utf8') === 'readable text of one'), done.exit]).toEqual([taken, taken ? 'a third one' : THEIRS, 1, [], 1]);
      cleanMachines();
    }
  });

  test('a kill between the move and the look, or while it goes back, leaves it unchanged, and every command says what it was called', async () => {
    for (const step of ['moved', 'back']) {
      const { m, key, folder, apply } = await ready(), path = join(folder, 'files', 'one');
      expect(kill(m, `${step} ${path}`, apply, key, { CUSTODY_TEST_THEIRS: `remove ${path}`, CUSTODY_TEST_FAIL: 'exported' })).toBe('SIGKILL');
      const [aside, ...more] = holding(folder);
      expect([step, more.length, aside !== undefined && aside !== path]).toEqual([step, 0, true]);
      await says(m, aside!, `which was called ${path}`);
      expect(await strict(m)).toBe(1);
      for (const command of [['auto-backup', 'off'], ['remove', '--leftover-notices'], ['put', 'more', '--type', 'secret_file', '--stdin']]) await m.run(command, piped('more'));
      expect(holding(folder)).toEqual([aside!]);
      const line = (await m.text(['status'])).out.match(/rm -- .*?(?=\. The encrypted copies stay)/)![0];
      expect(spawnSync('bash', ['-c', line]).status).toBe(0);
      expect(existsSync(folder)).toBe(false);
      cleanMachines();
    }
  }, 60_000);

  test('gbrain\'s own files still go, and none is left under another name', async () => {
    const { m, key, folder, apply } = await ready(), moved: string[] = [];
    __setChangeStepForTest(name => { if (name.startsWith('moved ')) moved.push(name); failing(() => {}, '')(name); });
    const done = await m.run(apply, piped(key)); __setChangeStepForTest(null);
    expect([done.json.readable_export, moved.length, existsSync(folder)]).toEqual(['failed', 2, false]);
  });
});

describe('the folder of a trial restore', () => {
  test('a file that arrives after the last look at any file in it stays, or stands beside its name', async () => {
    const { m, key } = await stored(), storage = join(m.root, 'storage'), target = folderStorage(storage), steps: string[] = [];
    expect((await m.run(['backup', '--to-storage'], { target })).exit).toBe(0);
    const confirm = (temporary: string): Promise<Answer> => { mkdirSync(temporary); return withEnv({ TMPDIR: temporary }, () => m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), target })); };
    __setChangeStepForTest(name => { if (name.startsWith('remove ')) steps.push(name.replace(/^.*proof-[0-9a-f]{16}/, '')); });
    expect((await confirm(join(m.root, 't'))).exit).toBe(0); __setChangeStepForTest(null);
    expect([steps.length > 5, readdirSync(join(m.root, 't'))]).toEqual([true, []]);
    for (const [index, step] of steps.entries()) {
      const temporary = join(m.root, `t-${index}`); let folder = false, path = '';
      const done = await at(new RegExp(`^remove .*proof-[0-9a-f]{16}${step.replaceAll('.', '\\.')}$`), name => { path = name.slice(7); folder = statSync(path).isDirectory(); if (!folder) theirs(path); }, () => confirm(temporary));
      if (folder) { expect([step, done.exit, readdirSync(temporary)]).toEqual([step, 0, []]); continue; }
      expect([step, done.exit, holding(temporary)]).toEqual([step, 1, [path]]);
      await says(m, join(temporary, readdirSync(temporary)[0]!));
    }
  }, 60_000);
});

describe('get --out', () => {
  test('never replaces a file, whatever it is, and says how to put the credential there', async () => {
    const { m, key, out, get } = await stored();
    for (const what of ['a file', 'a database']) {
      if (what === 'a file') writeFileSync(out, 'what was there'); else { rmSync(out); const db = new Database(out); db.run('CREATE TABLE t (x)'); db.close(); }
      const before = readFileSync(out), ino = inoOf(out), done = await m.run(get, piped(key)), now = tree(m.root).split('\n').filter(line => line.includes('gbrain-custody'));
      expect([what, done.exit, done.json.code, done.json.changed, readFileSync(out).equals(before), inoOf(out) === ino, now]).toEqual([what, 2, 'custody_destination_exists', 'nothing', true, true, []]);
      for (const part of ['never replaces', 'move it to another folder', 'begin with its name']) expect([what, part, done.out.includes(part)]).toEqual([what, part, true]);
    }
    expect((await m.run([...get, '--replace'], piped(key))).json.code).toBe('custody_input_invalid');
    renameSync(out, join(m.root, 'the old one')); expect([(await m.run(get, piped(key))).exit, readFileSync(out, 'utf8')]).toEqual([0, 'readable text of one']);
  });

  test('a file that arrives at the last instant stays, whichever step it is', async () => {
    for (const step of ['write', 'sync', 'name']) {
      const { m, key, out, get } = await stored();
      const done = await at(new RegExp(`^${step} ${out}(?: unnamed)?$`), () => { theirs(out); }, () => m.run(get, piped(key)));
      expect([step, readFileSync(out, 'utf8'), done.exit, done.json.code]).toEqual([step, THEIRS, 2, 'custody_destination_exists']); cleanMachines();
    }
  });
});

describe('backup --out', () => {
  const disks: Array<[string, () => void]> = [['a disk that can move to a free name', () => {}], ['a disk that can only link', () => __setUnnamedForTest(false)], ['a disk that can do neither', () => __setUnnamedForTest(false, false)]];
  for (const [what, set] of disks) test(`on ${what} a file that arrives at the last instant stays`, async () => {
    const { m } = await stored(), out = join(m.root, 'usb', 'b.age'); set();
    const done = await at(`replace ${out}`, () => { theirs(out); }, () => m.run(['backup', '--out', out]));
    expect([readFileSync(out, 'utf8'), done.json.code, readdirSync(join(m.root, 'usb'))]).toEqual([THEIRS, 'custody_destination_exists', ['b.age']]);
    rmSync(out); expect((await m.run(['backup', '--out', out])).exit).toBe(0);
    expect([readFileSync(out).length > 1000, readdirSync(join(m.root, 'usb'))]).toEqual([true, ['b.age']]);
    expect((await m.run(['status'])).json.leftovers).toEqual([]);
  });

  test('a backup that is replaced before the command has finished is no success, and the other file stays', async () => {
    const { m } = await stored(), file = join(m.root, 'o', 'b.age');
    const done = await at(/^delete .*\.gbrain-custody-[0-9a-f]+$/, () => { expect(existsSync(file)).toBe(true); theirs(file); }, () => m.run(['backup', '--out', file]));
    expect([done.exit, done.json.code, done.json.changed, done.out.includes(file), readFileSync(file, 'utf8'), (await m.run(['status', '--require-protected'])).exit]).toEqual([1, 'custody_storage_error', 'partial', true, THEIRS, 1]);
  });

  test('on a disk that can do neither, a write that fails says so without a line that deletes what is there, and after a kill every command names it', async () => {
    const { m } = await stored(), out = join(m.root, 'usb', 'b.age'); __setUnnamedForTest(false, false);
    const done = await at(`sync ${out}`, () => { throw Object.assign(new Error('stub'), { code: 'EIO' }); }, () => m.run(['backup', '--out', out]));
    expect([done.exit, done.json.changed, done.out.includes(out), done.out.includes('completely'), done.out.includes('rm --')]).toEqual([1, 'partial', true, true, false]);
    rmSync(out); let part: Buffer | null = null;
    const short = await at(`sync ${out}`, () => { part = readFileSync(out).subarray(0, 20); writeFileSync(`${out}.theirs`, part, { mode: 0o600 }); renameSync(`${out}.theirs`, out); }, () => m.run(['backup', '--out', out]));
    expect([short.exit, short.out.includes(out), short.out.includes('rm --'), readFileSync(out).equals(part!)]).toEqual([1, true, false, true]);
    rmSync(out); __setUnnamedForTest(true);
    expect(kill(m, `sync ${out}`, ['backup', '--out', out], '', {}, ['bare'])).toBe('SIGKILL');
    await says(m, out, 'whole before you rely on it');
  });
});

describe('the encrypted files of the store', () => {
  const sealed = (m: Machine, id: string): string => join(m.gbrain, 'creds', `${id}.yaml.age`);
  const cases: Array<[string, string[], string]> = [['replaces', ['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], 'one'], ['makes', ['put', 'two', '--type', 'secret_file', '--stdin'], 'two']];
  for (const [what, words, id] of cases) for (const step of ['place', 'put']) test(`a file that arrives right before a change ${what} one (${step}) stays, and the change is finished once it is moved away`, async () => {
    const { m, key } = await stored(), path = sealed(m, id);
    // Today's code has no step between its move and its write, so there the second one is the same moment as the first.
    const done = await at(new RegExp(`^(?:${step}) ${path}$`), () => { theirs(path); }, () => m.run(words, piped('the new value')));
    expect([existsSync(path) && readFileSync(path, 'utf8'), done.exit === 0, done.json.reason, done.out.includes(path)]).toEqual([THEIRS, false, 'file_in_the_way', true]);
    await sayIn(['status', 'doctor'], m, path);
    renameSync(path, join(m.root, 'moved-away')); await m.run(['auto-backup', 'off']);
    const got = join(m.root, 'got'); expect((await m.run(['get', id, '--recovery-key-stdin', '--out', got], piped(key))).exit).toBe(0);
    expect([readFileSync(got, 'utf8'), readdirSync(join(m.gbrain, 'creds')).filter(name => name.startsWith('.'))]).toEqual(['the new value', []]);
  });

  for (const [disk, links] of [['only link', true], ['do neither', false]] as const) test(`on a disk that can ${disk}, a change works, and a file that arrives at the last instant stays`, async () => {
    __setPlainRenamesForTest(true); __setUnnamedForTest(false, links);
    for (const [, words, id] of cases) {
      const { m, key } = await stored(), path = sealed(m, id);
      await at(`put ${path}`, () => { theirs(path); }, () => m.run(words, piped('the new value')));
      expect([id, readFileSync(path, 'utf8')]).toEqual([id, THEIRS]);
      renameSync(path, join(m.root, 'moved-away')); await m.run(['auto-backup', 'off']); __setUnnamedForTest(true); __setPlainRenamesForTest(false);
      const got = join(m.root, 'got'); await m.run(['get', id, '--recovery-key-stdin', '--out', got], piped(key)); expect(readFileSync(got, 'utf8')).toBe('the new value');
      __setPlainRenamesForTest(true); __setUnnamedForTest(false, links); cleanMachines();
    }
  });

  test('a file that arrives right before a change removes one stays', async () => {
    const { m } = await stored(), path = sealed(m, 'one'), args = ['remove', 'one', '--accept-loss'], { hash } = (await m.run(args)).json;
    const done = await at(`place ${path}`, () => { theirs(path); }, () => m.run([...args, '--apply', '--expect', hash]));
    expect([existsSync(path) && readFileSync(path, 'utf8'), done.exit === 0]).toEqual([THEIRS, false]);
  });

  test('a kill between the move and the look, or while it goes back, leaves it there; every command names it, and the next change gives it its name back', async () => {
    for (const step of ['moved', 'back']) {
      const { m, key } = await stored(), path = sealed(m, 'one');
      expect(kill(m, `${step} ${path}`, ['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], 'the new value', { CUSTODY_TEST_THEIRS: `place ${path}` })).toBe('SIGKILL');
      const [aside] = holding(m.gbrain); expect([step, aside !== undefined && aside !== path]).toEqual([step, true]);
      await sayIn(['status', 'doctor'], m, aside!, `It was called ${path}`);
      expect((await m.run(['auto-backup', 'off'])).json.reason).toBe('file_in_the_way');
      expect(holding(m.gbrain)).toEqual([path]);
      renameSync(path, join(m.root, 'moved-away')); await m.run(['auto-backup', 'off']);
      const got = join(m.root, 'got'); await m.run(['get', 'one', '--recovery-key-stdin', '--out', got], piped(key)); expect(readFileSync(got, 'utf8')).toBe('the new value');
      cleanMachines();
    }
  }, 60_000);

  test('when its name is taken again, both stay and both are named', async () => {
    const { m } = await stored(), path = sealed(m, 'one');
    __setChangeStepForTest(name => { if (name === `place ${path}`) theirs(path); if (name === `back ${path}`) writeFileSync(path, 'a third one'); });
    const done = await m.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('the new value')); __setChangeStepForTest(null);
    const [aside] = holding(m.gbrain); expect([readFileSync(path, 'utf8'), aside === undefined, done.out.includes(aside ?? '-'), done.out.includes(path)]).toEqual(['a third one', false, true, true]);
  });

  test('a file that takes the name of a leftover while a command sweeps it stays', async () => {
    const { m } = await stored();
    expect(kill(m, 'commit', ['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], 'the new value')).toBe('SIGKILL');
    await m.run(['auto-backup', 'off']);
    const left = files(m.gbrain).filter(path => /staged/.test(path));
    // A leftover whose version is stored here is swept. An empty one always is.
    for (const path of left) writeFileSync(path, '');
    expect(left.length).toBeGreaterThan(0);
    await at(/^sweep .*\.age$/, name => { theirs(name.slice(6)); }, () => m.run(['auto-backup', 'off']));
    expect(holding(m.gbrain)).toHaveLength(1);
    await says(m, dirname(holding(m.gbrain)[0]!));
  });

  test('a file that takes the name of a leftover stays, also when gbrain looks at it again, and whatever its name says', async () => {
    const { m } = await stored(), copy = join(m.root, 'at-commit'), names = [/\.staged-.*cu_[0-9a-f-]+\.age$/, /\/staged\/.*\.age$/];
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('a second value'));
    await at('commit', () => cpSync(m.gbrain, copy, { recursive: true }), () => m.run(['recovery', 'rotate', '--recovery-out', join(m.root, 'next.key')], owner));
    for (const name of names) {
      rmSync(m.gbrain, { recursive: true }); cpSync(copy, m.gbrain, { recursive: true });
      const left = files(m.gbrain).filter(path => name.test(path)); expect([String(name), left.length > 0]).toEqual([String(name), true]);
      const done = await at(new RegExp(`^sweep .*${basename(left[0]!).slice(-30)}$`), step => { theirs(step.slice(6)); }, () => m.run(['auto-backup', 'off']));
      expect([String(name), done.exit, holding(m.gbrain).length]).toEqual([String(name), 0, 1]);
      await m.run(['auto-backup', 'off']); expect([String(name), holding(m.gbrain).length]).toEqual([String(name), 1]);
      await says(m, dirname(holding(m.gbrain)[0]!));
    }
  });

  test('a file that only has the name of gbrain\'s own record of a store stays', async () => {
    const { m, key, apply } = await ready(), work = apply.filter(word => word !== '--write-files' && word !== join(m.root, 'opened')).slice(0, -3), plan = (await m.run(work, piped(key))).json.hash;
    expect(kill(m, 'new_versions', [...work, '--apply', '--expect', plan], key)).toBe('SIGKILL');
    theirs(files(m.gbrain).find(path => /custody\.new-.*state\.json$/.test(path))!);
    expect((await m.run([...work, '--apply', '--expect', (await m.run(work, piped(key))).json.hash], piped(key))).exit).toBe(0); await m.run(['auto-backup', 'off']);
    expect(holding(m.gbrain)).toHaveLength(1); await says(m, dirname(holding(m.gbrain)[0]!));
  });

  test('a file that arrives in a store that is being deleted stays', async () => {
    const { m, key } = await stored(); await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key));
    const name = readdirSync(m.gbrain).find(item => item.startsWith('custody.old-'))!, args = ['remove', '--old-set', name, '--accept-loss'], { hash } = (await m.run(args, owner)).json;
    for (const step of ['discard', 'moved']) {
      const done = await at(new RegExp(`^${step} .*${name}$`), () => { const now = readdirSync(m.gbrain).find(item => item.startsWith(name))!; writeFileSync(join(m.gbrain, now, 'late'), THEIRS); }, () => m.run([...args, '--apply', '--expect', hash], owner));
      expect([step, holding(m.gbrain), done.json.code]).toEqual([step, [join(m.gbrain, name, 'late')], 'custody_preview_changed']);
      rmSync(join(m.gbrain, name, 'late'));
    }
    expect((await m.run([...args, '--apply', '--expect', hash], owner)).exit).toBe(0);
    expect(readdirSync(m.gbrain).filter(item => item.startsWith('custody.old-'))).toEqual([]);
  });
});

describe('a finished restore with --write-files whose process is killed before it answers', () => {
  test('every command names its folder until it is gone, and the restore counts as finished', async () => {
    const { m, key, folder, apply } = await ready();
    expect(kill(m, 'settled', apply, key)).toBe('SIGKILL');
    await says(m, folder);
    expect([(await m.run(['status'])).json.leftovers.map((item: any) => [item.kind, item.path]), await strict(m), files(folder).length]).toEqual([[['readable_files', folder]], 1, 2]);
    const line = (await m.text(['status'])).out.match(/rm -r -- \S+/)![0]; expect(line).toBe(`rm -r -- ${folder}`);
    expect(spawnSync('bash', ['-c', line]).status).toBe(0);
    await m.run(['auto-backup', 'off']); expect((await m.run(['status'])).json.leftovers).toEqual([]);
  });

  test('one that did answer leaves no such note', async () => {
    const { m, key, folder, apply } = await ready(), done = await m.run(apply, piped(key));
    expect([done.exit, done.out.includes('custody_leftover'), files(folder).length, (await m.run(['status'])).json.leftovers, readdirSync(join(m.gbrain, 'custody-unfinished'))]).toEqual([0, false, 2, [], []]);
  });
});

describe('an answer that can\'t be written', () => {
  const answered = (m: Machine, args: string[], input: string, to: string): { status: number | null; stderr: string } => {
    const words = [process.execPath, STOP, 'SIGINT', 'no such step', ...args].map(word => `'${word}'`).join(' ');
    return spawnSync('bash', ['-c', `set -o pipefail; ${words} ${to}`], { env: Object.fromEntries(Object.entries({ ...process.env, ...m.env, NODE_ENV: undefined }).filter((item): item is [string, string] => item[1] !== undefined)), input, encoding: 'utf8' });
  };
  test('makes a finished restore end with an error that names the readable folder, and later commands name it too', async () => {
    for (const to of ['| true', ...(existsSync('/dev/full') ? ['>/dev/full'] : [])]) {
      const { m, key, folder, apply } = await ready(), { status, stderr } = answered(m, apply, key, to);
      expect([to, status, stderr.includes(folder), files(folder).length, await strict(m)]).toEqual([to, 1, true, 2, 1]);
      await says(m, folder); cleanMachines();
    }
  });
  test('one that nobody takes makes a finished restore end with an error too', async () => {
    const { m, key, folder, apply } = await ready(), words = [process.execPath, STOP, 'SIGINT', 'no such step', ...apply];
    // The pipe is full before the command writes, and nobody reads it.
    const full = `import fcntl,os,subprocess,sys\nr,w=os.pipe()\nos.set_blocking(w,False)\ntry:\n  while True: os.write(w,b'x'*512)\nexcept BlockingIOError: pass\nos.set_blocking(w,True)\ndone=subprocess.run(sys.argv[1:],stdin=sys.stdin,stdout=w,stderr=subprocess.PIPE,timeout=60)\nsys.stderr.buffer.write(done.stderr)\nsys.exit(done.returncode if done.returncode>=0 else 99)`;
    const done = spawnSync('python3', ['-I', '-c', full, ...words], { env: Object.fromEntries(Object.entries({ ...process.env, ...m.env, NODE_ENV: undefined }).filter((item): item is [string, string] => item[1] !== undefined)), input: key, encoding: 'utf8' });
    expect([done.status, done.stderr.includes(folder), files(folder).length, await strict(m)]).toEqual([1, true, 2, 1]); await says(m, folder);
  });
  test('an error that comes after a finished restore names the readable folder, and a kept backup that is open elsewhere is no error', async () => {
    for (const how of ['open', 'fails']) {
      const { m, key, folder, apply } = await ready(), id = (await m.run(apply.slice(0, -3), piped(key))).out.match(/cb_[0-9a-f]{16}/)![0], kept = join(m.gbrain, 'custody-pending', `${id}.age`); let write = (): void => {};
      mkdirSync(dirname(kept), { recursive: true, mode: 0o700 }); cpSync(apply[1]!, kept);
      const plan = (await m.run(apply.slice(0, -3), piped(key))).json.hash;
      __setChangeStepForTest(step => { if (step === `moved ${kept}`) { if (how === 'fails') throw Object.assign(new Error('stub'), { code: 'EIO' }); write = opens(join(dirname(kept), readdirSync(dirname(kept))[0]!)); } });
      const done = await m.text([...apply.slice(0, -1), plan], piped(key)); __setChangeStepForTest(null); write();
      expect([how, done.exit, done.err.includes(folder), files(folder).length]).toEqual([how, how === 'open' ? 0 : 1, how === 'fails', 2]);
      if (how === 'open') expect(written(dirname(kept))).toEqual([kept]); else await says(m, folder);
      cleanMachines();
    }
  });
  test.skipIf(!existsSync('/dev/full'))('makes every other command end with an error too', async () => {
    const { m, key, out, get } = await stored(), { status, stderr } = answered(m, get, key, '>/dev/full');
    expect([status, stderr.includes('ENOSPC'), readFileSync(out, 'utf8')]).toEqual([1, true, 'readable text of one']);
  });
});

/** Another program opens a file for writing now, and writes through that handle when the returned function runs. */
function opens(path: string): () => void {
  const sign = `${path.replace(/[^a-z0-9]/gi, '').slice(-20)}-${Math.random().toString(36).slice(2)}`, [open, go, wrote] = ['open', 'go', 'wrote'].map(name => join(tmpdir(), `gbrain-writer-${sign}-${name}`)) as [string, string, string];
  expect(spawnSync('bash', ['-c', '(exec 3<>"$1"; touch "$2"; for i in $(seq 2000); do [ -e "$3" ] && break; sleep 0.01; done; printf %s "$5" >&3; exec 3>&-; touch "$4") </dev/null >/dev/null 2>&1 & while [ ! -e "$2" ]; do sleep 0.005; done', 'writer', path, open, go, wrote, WRITTEN]).status).toBe(0);
  return () => { writeFileSync(go, ''); while (!existsSync(wrote)) Bun.sleepSync(5); for (const at of [open, go, wrote]) rmSync(at); };
}
const WRITTEN = 'WRITTEN LATE';
const written = (folder: string): string[] => files(folder).filter(path => readFileSync(path, 'latin1').startsWith(WRITTEN));
/** A program opens the file in this step, before gbrain moves it, and writes when the command has ended. */
async function late(step: string | RegExp, pathOf: (name: string) => string, work: () => Promise<Answer>): Promise<{ done: Answer; path: string }> {
  let write = (): void => {}, path = '';
  const done = await at(step, name => { path = pathOf(name); write = opens(path); }, work);
  write();
  return { done, path };
}

describe('a file that another program has open for writing', () => {
  test('stays when a restore that failed deletes its readable files, and is named', async () => {
    const { m, key, folder, apply } = await ready(), path = join(folder, 'files', 'one'); let write = (): void => {};
    __setChangeStepForTest(failing(() => { write = opens(path); }, `delete ${path}`));
    const done = await m.run(apply, piped(key)); __setChangeStepForTest(null); write();
    expect([written(folder), done.exit, done.json.readable_export, done.out.includes(path)]).toEqual([[path], 1, 'failed', true]);
    await says(m, path);
  });

  test('stays in the folder of a trial restore, whichever file it is', async () => {
    const { m, key } = await stored(), target = folderStorage(join(m.root, 'storage')); await m.run(['backup', '--to-storage'], { target });
    for (const name of ['machine.key', 'state.json', 'custody.lock', '.age']) {
      const temporary = join(m.root, `t${name}`); mkdirSync(temporary);
      const { done, path } = await late(new RegExp(`^delete .*proof-.*${name.replace('.', '\\.')}$`), step => step.slice(7), () => withEnv({ TMPDIR: temporary }, () => m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), target })));
      expect([name, written(temporary), done.exit, done.json.restore_proven]).toEqual([name, [path], 1, false]);
      await says(m, join(temporary, readdirSync(temporary)[0]!));
    }
  }, 60_000);

  test('stays when it is written to after a change of the store moved it aside, and the command says that it isn\'t finished', async () => {
    const { m, key } = await stored(), path = join(m.gbrain, 'creds', 'one.yaml.age'), got = join(m.root, 'got');
    const { done, path: aside } = await (async () => { let to = ''; const write = opens(path); const answer = await at(`put ${path}`, () => { write(); to = written(m.gbrain)[0]!; }, () => m.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('the new value'))); return { done: answer, path: to }; })();
    expect([done.exit === 0, done.json.reason, done.json.changed, done.out.includes(aside), written(m.gbrain)]).toEqual([false, 'file_in_the_way', 'partial', true, [aside]]);
    await sayIn(['status', 'doctor'], m, aside); renameSync(aside, join(m.root, 'moved-away')); expect((await m.run(['auto-backup', 'off'])).exit).toBe(0);
    await m.run(['get', 'one', '--recovery-key-stdin', '--out', got], piped(key)); expect(readFileSync(got, 'utf8')).toBe('the new value');
  });

  test('stays when a change of the store replaces it, removes it or fails, and the change is finished later', async () => {
    const put = ['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'];
    for (const how of ['replace', 'remove', 'fail']) {
      const { m, key } = await stored(), path = join(m.gbrain, 'creds', 'one.yaml.age'), remove = ['remove', 'one', '--accept-loss'];
      const words = how === 'remove' ? [...remove, '--apply', '--expect', (await m.run(remove)).json.hash] : put, stage = /\.staged-[0-9a-f]+\/.*\.age$/;
      let write = (): void => {}, staged = '';
      __setChangeStepForTest(name => {
        if (how !== 'fail') { if (name === `place ${path}`) write = opens(path); return; }
        if (name.startsWith('sync ') && stage.test(name)) staged = name.slice(5);
        if (name === 'sync staged') { write = opens(staged); throw Object.assign(new Error('stub'), { code: 'EIO' }); }
      });
      const done = await m.run(words, piped('the new value')); __setChangeStepForTest(null); write();
      expect([how, written(m.gbrain).length, done.exit === 0]).toEqual([how, 1, false]);
      if (how !== 'fail') expect([how, done.json.reason, done.out.includes(written(m.gbrain)[0]!)]).toEqual([how, 'file_in_the_way', true]);
      await sayIn(['status', 'doctor'], m, how === 'fail' ? dirname(written(m.gbrain)[0]!) : written(m.gbrain)[0]!);
      renameSync(written(m.gbrain)[0]!, join(m.root, 'moved-away')); expect((await m.run(['auto-backup', 'off'])).exit).toBe(0);
      if (how !== 'remove') { const got = join(m.root, 'got'); await m.run(['get', 'one', '--recovery-key-stdin', '--out', got], piped(key)); expect(readFileSync(got, 'utf8')).toBe(how === 'replace' ? 'the new value' : 'readable text of one'); }
      cleanMachines();
    }
  }, 60_000);

  test('stays when a command sweeps a leftover, when a new store can\'t be put in place, and when an old store is deleted', async () => {
    const { m, key } = await stored(), put = ['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'];
    expect(kill(m, 'commit', put, 'the new value')).toBe('SIGKILL'); const left = files(m.gbrain).filter(path => /staged/.test(path)); for (const path of left) writeFileSync(path, '');
    await late(/^sweep .*\.age$/, name => name.slice(6), () => m.run(['auto-backup', 'off']));
    expect(written(m.gbrain)).toHaveLength(1); await says(m, dirname(written(m.gbrain)[0]!)); rmSync(written(m.gbrain)[0]!);

    await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key));
    const name = readdirSync(m.gbrain).find(item => item.startsWith('custody.old-'))!, args = ['remove', '--old-set', name, '--accept-loss'], { hash } = (await m.run(args, owner)).json;
    const { done } = await late(new RegExp(`^discard .*${name}$`), () => files(join(m.gbrain, name)).find(path => path.endsWith('state.json'))!, () => m.run([...args, '--apply', '--expect', hash], owner));
    expect([written(m.gbrain).length, done.exit === 0, done.out.includes(dirname(written(m.gbrain)[0]!))]).toEqual([1, false, true]); await sayIn(['doctor'], m, basename(dirname(written(m.gbrain)[0]!)));

    const b = await ready(), work = b.apply.filter(word => word !== '--write-files' && word !== b.folder).slice(0, -3), plan = (await b.m.run(work, piped(b.key))).json.hash; let write = (): void => {};
    __setChangeStepForTest(step => { if (step === 'new_ready') { write = opens(files(b.m.gbrain).find(path => /custody\.new-.*versions/.test(path))!); throw Object.assign(new Error('stub'), { code: 'EIO' }); } });
    const failed = await b.m.run([...work, '--apply', '--expect', plan], piped(b.key)); __setChangeStepForTest(null); write();
    expect([written(b.m.gbrain).length, failed.exit]).toEqual([1, 1]); await says(b.m, dirname(dirname(written(b.m.gbrain)[0]!)));
  }, 60_000);

  test('stays when it is the empty file that tries a disk', async () => {
    const m = machine(); __setUnnamedForTest(false);
    const { done, path } = await late(/^empty /, name => name.slice(6), () => m.run(['init', '--recovery-out', join(m.root, 'recovery.key')]));
    expect([written(m.root), done.exit === 0, done.json.changed, done.out.includes(path)]).toEqual([[path], false, 'nothing', true]);
  });

  test('stays when the system stops answering at the last moment', async () => {
    const { m, key, folder, apply } = await ready(), path = join(folder, 'files', 'one');
    __setChangeStepForTest(failing(() => { if (process.platform === 'linux') __setLeasesForTest(false); else __setNetworkDiskForTest(() => true); }, `delete ${path}`));
    const done = await m.run(apply, piped(key)); __setChangeStepForTest(null);
    expect([readFileSync(path, 'utf8'), done.exit, done.json.readable_export, done.out.includes(path)]).toEqual(['readable text of one', 1, 'failed', true]);
  });
});

describe('what only looks like gbrain\'s own work', () => {
  test('a leftover that stayed because another program had it open still stays when that program has written and closed it', async () => {
    const { m } = await stored(); await m.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('a second value'));
    await rotated(m); const left = files(m.gbrain).filter(path => /staged/.test(path)); expect(left.length).toBeGreaterThan(1);
    for (const path of left) {
      const start = join(m.root, 'start'); cpSync(m.gbrain, start, { recursive: true }); const write = opens(path);
      const first = await m.run(['auto-backup', 'off']); write();
      for (let i = 0; i < 2; i++) await m.run(['auto-backup', 'off']);
      expect([basename(path), first.exit, written(m.gbrain).length]).toEqual([basename(path), 0, 1]); await says(m, dirname(written(m.gbrain)[0]!));
      rmSync(m.gbrain, { recursive: true }); renameSync(start, m.gbrain);
    }
  }, 60_000);
  const rotated = async (m: Machine): Promise<void> => {
    const copy = join(m.root, 'at-commit');
    await at('commit', () => cpSync(m.gbrain, copy, { recursive: true }), () => m.run(['recovery', 'rotate', '--recovery-out', join(m.root, 'next.key')], owner));
    rmSync(m.gbrain, { recursive: true }); renameSync(copy, m.gbrain);
  };
  test('a file with the shape of a store\'s record stays, in a folder of a change and in one of a new store', async () => {
    const { m } = await stored(); await rotated(m);
    const text = JSON.stringify({ ...m.state(), note: 'another program wrote this' }), staged = join(m.gbrain, 'creds', readdirSync(join(m.gbrain, 'creds')).find(name => name.startsWith('.staged-'))!, 'notes.json');
    writeFileSync(staged, text); await m.run(['auto-backup', 'off']);
    expect(holding(m.gbrain, text)).toEqual([staged]); await says(m, dirname(staged));
    const { m: b, key, apply } = await ready(), work = apply.filter(word => word !== '--write-files' && word !== join(b.root, 'opened')).slice(0, -3), plan = (await b.run(work, piped(key))).json.hash;
    expect(kill(b, 'new_versions', [...work, '--apply', '--expect', plan], key)).toBe('SIGKILL');
    const own = files(b.gbrain).find(path => /custody\.new-.*state\.json$/.test(path))!, other = join(dirname(own), 'notes.json'), theirsToo = JSON.stringify({ ...JSON.parse(readFileSync(own, 'utf8')), note: 1 });
    writeFileSync(other, theirsToo); await b.run(['auto-backup', 'off']); await b.run([...work, '--apply', '--expect', (await b.run(work, piped(key))).json.hash], piped(key));
    expect(holding(b.gbrain, theirsToo)).toEqual([other]); await says(b, dirname(other));
  });

  test('a finished file of a change that failed stays when another program shortened it', async () => {
    const { m } = await stored(); let staged = '';
    const done = await at('sync staged', () => { staged = files(m.gbrain).find(path => /\.staged-/.test(path))!; writeFileSync(staged, readFileSync(staged).subarray(0, 40)); throw Object.assign(new Error('stub'), { code: 'EIO' }); }, () => m.run(['put', 'two', '--type', 'secret_file', '--stdin'], piped('two')));
    expect([done.exit, existsSync(staged) && statSync(staged).size, done.out.includes(dirname(staged))]).toEqual([1, 40, true]);
    await says(m, dirname(staged));
  });

  test('a file that was cut short stays when the change fails while it writes another one', async () => {
    const { m } = await stored(); let first = '';
    const done = await at(/^sync .*staged.*\/1[^/]*\.age$/, () => { first = files(m.gbrain).find(path => /staged.*\/0[^/]*\.age$/.test(path))!; writeFileSync(first, readFileSync(first).subarray(0, 20)); throw Object.assign(new Error('stub'), { code: 'EIO' }); }, () => m.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('another value')));
    const staged = files(m.gbrain).filter(path => /staged/.test(path));
    expect([done.exit, staged, statSync(first).size, done.out.includes(dirname(first))]).toEqual([1, [first], 20, true]); await says(m, dirname(first));
  });

  test('an old file that changes while the one before it goes stops the change, and is named', async () => {
    const { m } = await stored(); await m.run(['put', 'two', '--type', 'secret_file', '--stdin'], piped('two')); let changed = '';
    const done = await at(/^drop /, name => { const [first, second] = files(m.gbrain).filter(path => /\.gbrain-checking-.*\.yaml\.age$/.test(path)); changed = name.slice(5) === first ? second! : first!; writeFileSync(changed, THEIRS); }, () => m.run(['recovery', 'rotate', '--recovery-out', join(m.root, 'next.key')], owner));
    expect([done.exit === 0, done.json.reason, done.json.changed, done.out.includes(changed), holding(m.gbrain), m.state().applying === null]).toEqual([false, 'file_in_the_way', 'partial', true, [changed], false]);
    await sayIn(['status', 'doctor'], m, changed);
    renameSync(changed, join(m.root, 'moved-away')); expect([(await m.run(['auto-backup', 'off'])).exit, m.state().applying, files(m.gbrain).filter(path => /staged|checking/.test(path))]).toEqual([0, null, []]);
  });

  test('an empty leftover that another program has open is named, and the strict check fails', async () => {
    const { m } = await stored(), folder = join(m.custody, 'staged', '0'.repeat(16)); mkdirSync(folder, { recursive: true, mode: 0o700 }); writeFileSync(join(folder, `0-cu_${'0'.repeat(16)}.age`), '', { mode: 0o600 });
    const write = opens(join(folder, readdirSync(folder)[0]!)), done = await m.run(['auto-backup', 'off']);
    expect([done.exit, done.out.includes(folder), await strict(m), (await m.run(['status'])).json.leftovers.map((item: any) => item.path)]).toEqual([0, true, 1, [folder]]);
    write(); expect(written(m.gbrain)).toHaveLength(1); await says(m, folder);
  });
});

describe('what a change has just put in place', () => {
  const put = (id: string): string[] => ['put', id, '--type', 'secret_file', '--stdin'], over = ['--replace', '--accept-loss'], value = async (m: Machine, id: string, key: string): Promise<string> => { const to = join(m.root, `got-${Math.random()}`); await m.run(['get', id, '--recovery-key-stdin', '--out', to], piped(key)); return readFileSync(to, 'utf8'); };
  /** Two credentials, one of them with an older version, and a new recovery key when the command makes one. */
  const cases = {
    'machine-key new': { args: () => ['machine-key', 'new', '--recovery-key-stdin'], io: (key: string) => piped(key) },
    'recovery rotate': { args: (m: Machine) => ['recovery', 'rotate', '--recovery-out', join(m.root, 'next.key')], io: () => owner },
    'put --replace': { args: () => [...put('one'), ...over], io: () => piped('a third value') },
    'put': { args: () => put('three'), io: () => piped('three') },
  };
  for (const [name, { args, io }] of Object.entries(cases)) for (const step of name === 'put' ? ['sync placed', 'clear'] : ['sync placed', /^drop /, 'clear']) test(`${name}: another program's change of it (${step}) never costs a copy, and the change is finished later`, async () => {
    for (const how of ['written over', 'replaced', 'moved away']) {
      const { m, key } = await stored(); await m.run([...put('one'), ...over], piped('a second value')); await m.run(put('two'), piped('two'));
      let target = '';
      const reached = await at(step, () => {
        target = m.state().applying.files.map((file: any) => join(file.target.startsWith('creds/') ? m.creds : m.custody, file.target.slice(file.target.indexOf('/') + 1))).filter((path: string) => existsSync(path)).at(-1);
        if (how === 'written over') writeFileSync(target, THEIRS); else if (how === 'replaced') theirs(target); else renameSync(target, join(m.root, 'elsewhere'));
      }, () => m.run(args(m), io(key)));
      expect([how, reached.exit, reached.json.code, reached.json.reason, reached.json.changed, reached.out.includes(target)]).toEqual([how, 1, 'custody_entry_damaged', 'file_in_the_way', 'partial', true]);
      if (how !== 'moved away') { expect(readFileSync(target, 'utf8')).toBe(THEIRS); renameSync(target, join(m.root, 'elsewhere')); }
      expect([how, (await m.run(['auto-backup', 'off'])).exit, m.state().applying, (await m.run(['status'])).json.leftovers, files(m.gbrain).filter(path => /staged|checking/.test(path))]).toEqual([how, 0, null, [], []]);
      const next = existsSync(join(m.root, 'next.key')) ? readFileSync(join(m.root, 'next.key'), 'utf8') : key;
      expect([how, await value(m, 'one', next), await value(m, 'two', next), name === 'put' ? await value(m, 'three', next) : 'three']).toEqual([how, name === 'put --replace' ? 'a third value' : 'a second value', 'two', 'three']); cleanMachines();
    }
  }, 60_000);

  test('a new store of which another program changed a file is not called complete, and the next preview gives the steps', async () => {
    for (const how of ['written over', 'moved away']) {
      const { m, key, apply } = await ready(), work = apply.filter(word => word !== '--write-files' && word !== join(m.root, 'opened')).slice(0, -3), plan = async (): Promise<string[]> => [...work, '--apply', '--expect', (await m.run(work, piped(key))).json.hash]; let target = '';
      const done = await at('new_published', () => { target = files(join(m.custody, 'versions'))[0]!; if (how === 'written over') writeFileSync(target, THEIRS); else renameSync(target, join(m.root, 'elsewhere')); }, async () => m.run(await plan(), piped(key)));
      expect([how, done.exit, done.json.code, done.json.changed, done.out.includes(target)]).toEqual([how, 1, 'custody_storage_error', 'partial', true]);
      const preview = await m.run(work, piped(key));
      expect([how, preview.json.conflicts.map((item: any) => item.reason), preview.out.includes('init --start-over --use-existing'), (await m.run(['status'])).json.invalid]).toEqual([how, ['damaged_here'], true, 1]); cleanMachines();
    }
  });

  test('a new key whose file was replaced by a link is refused', async () => {
    const m = machine(), done = await at(/^check .*recovery\.key$/, name => { const path = name.slice(6); renameSync(path, join(m.root, 'moved.key')); symlinkSync(join(m.root, 'moved.key'), path); }, () => m.run(['init', '--recovery-out', join(m.root, 'recovery.key')]));
    expect([done.exit, done.json.code]).toEqual([1, 'custody_storage_error']);
  });

  test('a file of the old store that is gone when starting over is named', async () => {
    const { m, key } = await stored(), file = join(m.creds, 'one.yaml.age');
    const done = await at('switch_recorded', () => renameSync(file, join(m.root, 'elsewhere')), () => m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key)));
    expect([done.exit, done.json.changed, done.out.includes(file), (await m.run(['status'])).json.credentials, existsSync(join(m.root, 'elsewhere'))]).toEqual([1, 'partial', true, 0, true]);
  });

  test('it is named too when a later command finishes the switch', async () => {
    const { m, key } = await stored(), file = join(m.creds, 'one.yaml.age');
    expect((await at('switch_recorded', () => { throw Object.assign(new Error('stub'), { code: 'EIO' }); }, () => m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key)))).exit).toBe(1);
    renameSync(file, join(m.root, 'elsewhere')); const done = await m.run(['auto-backup', 'off']);
    expect([done.exit, done.json.changed, done.out.includes(file), done.out.includes('custody.old-'), (await m.run(['auto-backup', 'off'])).exit]).toEqual([1, 'partial', true, true, 0]);
  });

  test('a copy that takes the place of a removed file is not called removed', async () => {
    const { m, key } = await stored(), file = join(m.creds, 'one.yaml.age'), bytes = readFileSync(file), args = ['remove', 'one', '--accept-loss'], { hash } = (await m.run(args, owner)).json;
    const done = await at(`moved ${file}`, () => writeFileSync(file, bytes, { mode: 0o600 }), () => m.run([...args, '--apply', '--expect', hash], owner));
    expect([done.exit, done.out.includes(file), readFileSync(file).equals(bytes)]).toEqual([1, true, true]);
    expect([(await m.run(['auto-backup', 'off'])).exit, existsSync(file), m.state().applying]).toEqual([0, false, null]);
    await m.run(put('two'), piped('two')); await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key));
    const name = readdirSync(m.gbrain).find(item => item.startsWith('custody.old-'))!, old = join(m.gbrain, name), remove = ['remove', '--old-set', name, '--accept-loss'], preview = (await m.run(remove, owner)).json.hash;
    const again = await at(`moved ${old}`, () => { mkdirSync(old); writeFileSync(join(old, 'state.json'), THEIRS); }, () => m.run([...remove, '--apply', '--expect', preview], owner));
    expect([again.exit === 0, again.out.includes(old), readFileSync(join(old, 'state.json'), 'utf8')]).toEqual([false, true, THEIRS]);
  });
});

describe('the line that deletes a file', () => {
  test('is never given for an output that another program replaced', async () => {
    const { m, out, key, get } = await stored(), failed = await at(`sync ${dirname(out)}`, () => { theirs(out); throw Object.assign(new Error('stub'), { code: 'EIO' }); }, () => m.run(get, piped(key)));
    expect([failed.exit, failed.out.includes(out), failed.out.includes(`rm -- ${out}`), failed.out.includes('is complete'), readFileSync(out, 'utf8')]).toEqual([1, true, false, false, THEIRS]);
    const pack = join(m.root, 'o', 'b.age'); __setUnnamedForTest(false, false);
    const backup = await at(`sync ${pack}`, () => { theirs(pack); throw Object.assign(new Error('stub'), { code: 'EIO' }); }, () => m.run(['backup', '--out', pack]));
    expect([backup.exit, backup.out.includes(pack), backup.out.includes(`rm -- ${pack}`), readFileSync(pack, 'utf8')]).toEqual([1, true, false, THEIRS]);
  });

  test('leaves out a readable file that another program replaced, in the answer and in every later command', async () => {
    const { m, key, folder, apply } = await ready(), file = join(folder, 'files', 'one'), other = join(folder, 'files', 'two');
    const done = await at('exported', () => { theirs(file); }, () => m.run(apply, piped(key)));
    for (const text of [done.out, ...(await Promise.all([m.text(['status']), m.text(['list'])])).map(said => said.out + said.err)]) expect([text.includes(file), text.includes(other), / rm -- [^&]*files\/one/.test(text)]).toEqual([true, true, false]);
    const b = await ready(), whole = join(b.folder, 'files'), again = await at('exported', () => { renameSync(whole, join(b.m.root, 'away')); mkdirSync(whole); writeFileSync(join(whole, 'one'), THEIRS); }, () => b.m.run(b.apply, piped(b.key)));
    for (const text of [again.out, ...(await Promise.all([b.m.text(['status']), b.m.text(['list'])])).map(said => said.out + said.err)]) expect([text.includes(whole), / rm -- [^&]*files\/one/.test(text)]).toEqual([true, false]);
  });
});

describe('a kept backup', () => {
  const kept = async (): Promise<{ m: Machine; path: string; args: string[]; apply: string[] }> => {
    const { m } = await stored(), other = machine(); await other.init(); await other.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('somebody else')); const from = join(other.root, 'o', 'b.age');
    const id = (await other.run(['backup', '--out', from])).json.bundle_id, path = join(m.gbrain, 'custody-pending', `${id}.age`), args = ['remove', '--pending', id, '--accept-loss'];
    mkdirSync(dirname(path), { mode: 0o700 }); renameSync(from, path);
    return { m, path, args, apply: [...args, '--apply', '--expect', (await m.run(args)).json.hash] };
  };
  test('still counts, and can still be deleted, when deleting it was cut off after the move', async () => {
    for (const how of ['fails', 'killed']) {
      const { m, path, args, apply } = await kept(), id = args[2]!;
      if (how === 'killed') expect(kill(m, `moved ${path}`, apply, '')).toBe('SIGKILL');
      else expect((await at(`moved ${path}`, () => { throw Object.assign(new Error('stub'), { code: 'EIO' }); }, () => m.run(apply))).exit).toBe(1);
      const [name] = readdirSync(dirname(path)); expect([how, name!.startsWith('.gbrain-checking-'), await strict(m), (await m.run(['status'])).json.pending_bundles, (await m.run(['backup', '--out', join(m.root, 'o', 'c.age')])).json.pending_bundles]).toEqual([how, true, 1, [id], [id]]);
      await sayIn(['doctor'], m, join(dirname(path), name!));
      expect((await m.run([...args, '--apply', '--expect', (await m.run(args)).json.hash])).exit).toBe(0); expect([how, readdirSync(dirname(path))]).toEqual([how, []]);
      cleanMachines();
    }
  });
  test('is not deleted while a part of the store is on a network disk', async () => {
    const { m, path, apply } = await kept(), folder = join(m.gbrain, 'custody-unfinished'); expect(existsSync(folder)).toBe(true);
    __setNetworkDiskForTest(where => where === folder || where.startsWith(`${folder}/`)); const done = await m.run(apply);
    expect([done.exit, done.json.reason, done.json.changed, existsSync(path)]).toEqual([2, 'network_disk', 'nothing', true]);
  });
});

describe('a database whose newest rows are in a file beside it', () => {
  test('no file is written beside it, because SQLite would mix the two', async () => {
    const { m, key, out, get } = await stored();
    for (const [mode, end] of [['WAL', '-wal'], ['PERSIST', '-journal']] as const) {
      const db = new Database(out); db.run(`PRAGMA journal_mode = ${mode}`); db.run('CREATE TABLE IF NOT EXISTS t (x)'); db.run('BEGIN IMMEDIATE'); db.run("INSERT INTO t VALUES ('a row')"); if (mode === 'WAL') db.run('COMMIT');
      const beside = existsSync(`${out}${end}`) && statSync(`${out}${end}`).size > 0 ? readFileSync(`${out}${end}`) : Buffer.from('rows'); db.close();
      // As after a kill: the program never merged its rows, and the database itself was moved away without them.
      rmSync(out); writeFileSync(`${out}${end}`, beside);
      const { exit, json, out: said } = await m.run(get, piped(key));
      expect([mode, exit, json.code, json.reason, json.changed, said.includes(`${out}${end}`), existsSync(out)]).toEqual([mode, 2, 'custody_destination_unsafe', 'database_in_use', 'nothing', true, false]);
      for (const path of [`${out}-wal`, `${out}-shm`, `${out}-journal`]) rmSync(path, { force: true });
    }
    writeFileSync(`${out}-journal`, ''); expect((await m.run(get, piped(key))).exit).toBe(0);
  });

  /** A database file with one value in both tables. */
  const made = (path: string, value: string): Buffer => {
    const db = new Database(path); db.run('PRAGMA journal_mode = WAL'); db.run('CREATE TABLE t (x)'); db.run('INSERT INTO t VALUES (?)', [value]); db.run('CREATE TABLE s (x)'); db.run('INSERT INTO s VALUES (?)', [value]); db.close();
    return readFileSync(path);
  };
  /** The newest rows of another database that looks the same, as a program leaves them that was killed. */
  const rows = (path: string): Buffer => {
    made(path, 'other'); const db = new Database(path); db.run("INSERT INTO t VALUES ('late')"); const beside = readFileSync(`${path}-wal`); db.close();
    return beside;
  };

  test('rows that arrive while the file gets its name are no success, and both files stay', async () => {
    const { m, key, out, get } = await stored();
    for (const step of [`name ${out}`, `sync ${dirname(out)}`]) for (const end of ['-wal', '-journal']) {
      const { exit, json, out: said } = await at(step, () => writeFileSync(`${out}${end}`, 'rows'), () => m.run(get, piped(key)));
      expect([step, exit, json.code, json.changed, said.includes(`${out}${end}`), readFileSync(out, 'utf8'), readFileSync(`${out}${end}`, 'utf8')]).toEqual([step, 1, 'custody_storage_error', 'partial', true, 'readable text of one', 'rows']);
      rmSync(out); rmSync(`${out}${end}`);
    }
  });

  test('rows that arrive and are merged into the file by a reader before gbrain has finished are no success either', async () => {
    const { m, key, out, get } = await stored(), late = rows(join(m.root, 'theirs.db'));
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped(made(join(m.root, 'mine.db'), 'mine')));
    __setChangeStepForTest(step => {
      if (step === `name ${out}`) writeFileSync(`${out}-wal`, late);
      if (step === `sync ${dirname(out)}`) { const db = new Database(out); expect(db.query('SELECT x FROM t').values().flat()).toEqual(['other', 'late']); db.close(); expect(existsSync(`${out}-wal`)).toBe(false); }
    });
    const { exit, json, out: said } = await m.run(get, piped(key)); __setChangeStepForTest(null);
    expect([exit, json.code, json.changed, said.includes(out), existsSync(out)]).toEqual([1, 'custody_storage_error', 'partial', true, true]);
  });

  test('a restore whose files have such names themselves works', async () => {
    const { m, key, apply, folder } = await ready('one-wal'); expect([(await m.run(apply, piped(key))).exit, files(folder).map(path => basename(path)).sort()]).toEqual([0, ['one', 'one-wal']]);
  });

  test('a restore in whose folder a file arrives or changes is no success, and the answer names that file', async () => {
    const cases = [['two', 'files/one-journal', 'arrives'], ['one-wal', 'files/one-journal', 'arrives'], ['one-wal', 'files/one-wal', 'is replaced'], ['two', 'files/notes', 'arrives'], ['two', 'notes', 'arrives'], ['two', 'files/two', 'is written to']] as const;
    for (const step of [/^sync .*files$/, 'exported']) for (const [second, what, change] of cases) {
      const { m, key, apply, folder } = await ready(second), file = join(folder, what);
      const done = await at(step, () => { if (change === 'is replaced') theirs(file); else writeFileSync(file, THEIRS); }, () => m.run(apply, piped(key)));
      expect([what, change, done.exit, done.json.readable_export, done.json.written, done.json.readable_others, readFileSync(file, 'utf8')]).toEqual([what, change, 1, 'failed', [], [file], THEIRS]);
      expect(done.json.message).toContain(`${file}. It can belong to another program`); await says(m, folder); cleanMachines();
    }
  }, 60_000);

  test('a restore of which a file was moved away is no success, and the answer says so', async () => {
    const { m, key, apply, folder } = await ready(), file = join(folder, 'files', 'one'), away = join(m.root, 'away');
    const done = await at('exported', () => renameSync(file, away), () => m.run(apply, piped(key)));
    expect([done.exit, done.json.readable_export, done.json.written, done.json.readable_gone, readFileSync(away, 'utf8')]).toEqual([1, 'failed', [], [file], 'readable text of one']);
    expect(done.json.message).toContain(`moved or deleted ${file}`);
  });

  test('a restore whose files changed their names is no success either', async () => {
    for (const [from, to] of [['one', 'three'], ['one', 'two']] as const) {
      const { m, key, apply, folder } = await ready(), at1 = join(folder, 'files', from), at2 = join(folder, 'files', to);
      const done = await at('exported', () => { renameSync(at1, `${at1}.new`); if (existsSync(at2)) renameSync(at2, at1); renameSync(`${at1}.new`, at2); }, () => m.run(apply, piped(key)));
      expect([to, done.exit, done.json.readable_export, done.json.written, existsSync(folder)]).toEqual([to, 1, 'failed', [], false]);
    }
  });

  test('a restore of a backup with no credentials notices a file in its folder too', async () => {
    const a = machine(), { key } = await a.init(), pack = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', pack]);
    const m = machine(), folder = join(m.root, 'opened'), args = ['restore', pack, '--recovery-key-stdin', '--write-files', folder], apply = [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash], file = join(folder, 'files', 'notes');
    const done = await at('exported', () => writeFileSync(file, THEIRS), () => m.run(apply, piped(key)));
    expect([done.exit, done.json.readable_export, done.json.readable_others, readFileSync(file, 'utf8')]).toEqual([1, 'failed', [file], THEIRS]);
  });
});

describe('a disk that can\'t say who has a file open', () => {
  test.each(process.platform === 'linux' ? ['network_disk', 'no_leases'] : ['network_disk'])('%s: what would have to delete there is refused before it writes, and reading works', async reason => {
    const off = (): void => { if (reason === 'network_disk') { __setNetworkDiskForTest(() => true); __setUnnamedForTest(false); } else __setLeasesForTest(false); };
    const { m, key, out, get } = await stored(), { m: other, key: second, folder, apply } = await ready(), empty = machine(), target = memoryStorage().target;
    const all = (): string[] => [m, other, empty].map(one => tree(one.root).split('\n').filter(row => !/custody-unfinished/.test(row)).join('\n')), before = all(); off();
    const cases: Array<[Machine, string[]]> = [[empty, ['init', '--recovery-out', join(empty.root, 'r.key')]], [m, ['put', 'two', '--type', 'secret_file', '--stdin']], [m, ['auto-backup', 'off']], [m, ['backup', '--to-storage']], [m, ['machine-key', 'new', '--recovery-key-stdin']],
      [m, ['recovery', 'confirm', '--recovery-key-stdin']], [m, ['init', '--start-over', '--use-existing', '--recovery-key-stdin']], [m, get], [other, apply]];
    for (const [who, words] of cases) { const { exit, json } = await who.run(words, { ...piped(who === other ? second : key), target }); expect([words, exit, json.code, json.reason, json.changed]).toEqual([words, 2, 'custody_destination_unsafe', reason, 'nothing']); }
    expect([all(), existsSync(folder)]).toEqual([before, false]);
    for (const words of [['list'], ['status']]) expect([words, (await m.run(words)).exit]).toEqual([words, 0]);
    if (reason === 'no_leases') return;
    __setUnnamedForTest(true); __setNetworkDiskForTest(path => path.startsWith(m.gbrain)); expect([(await m.run(get, piped(key))).exit, readFileSync(out, 'utf8')]).toEqual([0, 'readable text of one']);
  }, 60_000);

  test.skipIf(process.platform !== 'linux')('a store of which only one folder is on a disk without leases is not changed either', async () => {
    const { m } = await stored();
    for (const folder of ['creds', 'custody', 'custody-unfinished']) {
      const at = join(m.gbrain, folder), before = tree(m.root); expect([folder, existsSync(at)]).toEqual([folder, true]);
      // The disk is asked about each folder right before the lease.
      __setNetworkDiskForTest(path => { __setLeasesForTest(!(path === at || path.startsWith(`${at}/`))); return false; });
      const done = await m.run(['put', 'two', '--type', 'secret_file', '--stdin'], piped('two'));
      expect([folder, done.exit, done.json.reason, done.json.changed, done.out.includes(at), tree(m.root)]).toEqual([folder, 2, 'no_leases', 'nothing', true, before]);
    }
  });

  test('a store that is already on a network disk can be read there and moved, with its old versions, leftover and machine key', async () => {
    const { m, key } = await stored(), put = ['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'];
    await m.run(put, piped('a second value')); expect(kill(m, 'commit', put, 'never stored')).toBe('SIGKILL');
    const all = (): string => tree(m.home).split('\n').filter(row => !/audit/.test(row)).join('\n'), before = all(), values = async (run: Machine['run'], to: string): Promise<string[]> => {
      const got: string[] = [];
      for (const more of [[], ['--previous']]) { const out = join(m.root, `${to}${more.length}`); expect((await run(['get', 'one', ...more, '--recovery-key-stdin', '--out', out], piped(key))).exit).toBe(0); got.push(readFileSync(out, 'utf8')); }
      return got;
    };
    __setNetworkDiskForTest(folder => folder.startsWith(m.home));
    expect([(await m.run(['list'])).json.credentials.length, (await m.run(['status'])).json.leftovers.length, await values(m.run, 'there')]).toEqual([1, 1, ['a second value', 'readable text of one']]);
    const refused = await m.text(['put', 'two', '--type', 'secret_file', '--stdin'], piped('two'));
    for (const part of [m.gbrain, 'Nothing was written', 'Stop the programs that use gbrain', 'GBRAIN_HOME']) expect(refused.out + refused.err).toContain(part);
    expect(all()).toBe(before);

    const mine = join(m.root, 'mine'); mkdirSync(mine); expect(spawnSync('cp', ['-R', '-p', m.gbrain, mine]).status).toBe(0); rmSync(m.gbrain, { recursive: true });
    m.env.GBRAIN_HOME = mine;
    expect([await values(m.run, 'moved'), (await m.run(['status'])).json.leftovers.map((item: any) => [item.kind, item.path.startsWith(mine)])]).toEqual([['a second value', 'readable text of one'], [['encrypted_files', true]]]);
    expect((await m.run(['put', 'two', '--type', 'secret_file', '--stdin'], piped('two'))).exit).toBe(0);
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin', '--machine-key', join(m.root, 'own', 'machine.key')], piped(key))).exit).toBe(0);
    rmSync(m.home, { recursive: true }); expect(await values(m.run, 'later')).toEqual(['a second value', 'readable text of one']);
  });

  test('a store of which only one folder is on a network disk is not changed either', async () => {
    const { m } = await stored(); await m.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('newer'));
    mkdirSync(join(m.gbrain, 'custody-pending'), { mode: 0o700 });
    for (const folder of ['creds', 'custody', join('custody', 'versions'), 'custody-unfinished', 'custody-pending']) {
      const at = join(m.gbrain, folder), before = tree(m.root); expect([folder, existsSync(at)]).toEqual([folder, true]);
      __setNetworkDiskForTest(path => path === at || path.startsWith(`${at}/`));
      const done = await m.run(['put', 'two', '--type', 'secret_file', '--stdin'], piped('two'));
      expect([folder, done.exit, done.json.reason, done.json.changed, done.out.includes(at), tree(m.root)]).toEqual([folder, 2, 'network_disk', 'nothing', true, before]);
      expect([folder, (await m.run(['status'])).exit, (await m.run(['list'])).json.credentials.length]).toEqual([folder, 0, 1]);
    }
  });

  test('an encrypted backup still goes to a network disk, and leaves nothing else there', async () => {
    const { m } = await stored(), nas = join(m.root, 'nas'); __setNetworkDiskForTest(folder => folder.startsWith(nas));
    expect([(await m.run(['backup', '--out', join(nas, 'b.age')])).exit, readdirSync(nas), (await m.run(['status'])).json.leftovers]).toEqual([0, ['b.age'], []]);
  });

  test('a network disk is known by its mount', () => {
    const table = ['/dev/sda / ext4 rw 0 0', 'C:\\134 /mnt/c 9p rw 0 0', 'server:/x /nfs nfs4 rw 0 0', '//server/x /smb cifs rw 0 0', 'me@host:/x /ssh fuse.sshfs rw 0 0', '10.0.0.1:6789:/ /ceph ceph rw 0 0', 'overlay /in overlay rw 0 0', 'cloud /drive fuse.cloud rw 0 0', '/dev/sdb1 /ntfs fuseblk rw 0 0'].join('\n');
    expect(['/a', '/mnt/c/a', '/nfs/a', '/smb/a', '/ssh/a', '/ceph/a', '/in/a', '/drive/a', '/ntfs/a'].map(path => isNetwork(mountOf(path, table)!))).toEqual([false, false, true, true, true, true, false, true, false]);
  });
});
