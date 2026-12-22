/**
 * Another program's file that takes a name in the last instant before gbrain deletes or replaces something there is never lost. It keeps
 * its name, or stands beside it and is named together with what it was called, also when gbrain is killed in the middle.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';
import { __setPlainRenamesForTest } from '../src/core/custody/libc.ts';
import { __setUnnamedForTest } from '../src/core/custody/unnamed.ts';
import { cleanMachines, folderStorage, machine, memoryStorage, owner, piped, type Answer, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(() => { __setChangeStepForTest(null); __setUnnamedForTest(true); __setPlainRenamesForTest(false); cleanMachines(); });
const KILL = join(import.meta.dir, 'helpers', 'custody-kill-child.ts');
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

async function ready(): Promise<{ m: Machine; key: string; folder: string; apply: string[] }> {
  const a = machine(), { key } = await a.init(), file = join(a.root, 'o', 'b.age');
  for (const name of ['one', 'two']) await a.run(['put', name, '--type', 'secret_file', '--stdin'], piped(`readable text of ${name}`));
  await a.run(['backup', '--out', file]);
  const m = machine(), folder = join(m.root, 'opened'), args = ['restore', file, '--recovery-key-stdin', '--write-files', folder];
  return { m, key, folder, apply: [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash] };
}
const failing = (then: (name: string) => void, step: string) => (name: string): void => { if (name === 'exported') throw Object.assign(new Error('stub'), { code: 'EIO' }); if (name === step) then(name); };
async function stored(): Promise<{ m: Machine; key: string; out: string; get: string[] }> {
  const m = machine(), { key } = await m.init(), out = join(m.root, 'out');
  await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
  return { m, key, out, get: ['get', 'one', '--recovery-key-stdin', '--out', out, '--replace'] };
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

describe('get --out --replace', () => {
  for (const [what, change] of Object.entries({ 'another file': (path: string) => { theirs(path); }, 'a write into the old file': (path: string) => { writeFileSync(path, THEIRS); } })) test(`${what} at the last instant stays at its path, and nothing is replaced`, async () => {
    const { m, key, out, get } = await stored(); writeFileSync(out, 'what was there');
    const done = await at(`place ${out}`, () => { change(out); }, () => m.run(get, piped(key)));
    expect([readFileSync(out, 'utf8'), done.exit, done.json.changed ?? null, readdirSync(m.root).filter(name => name.startsWith('.gbrain-custody-'))]).toEqual([THEIRS, 1, done.json.changed ?? null, []]);
    expect((await m.run(get, piped(key))).exit).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('readable text of one');
  });

  test('a file that arrives between the check of the path and the swap is not taken for the one that was checked', async () => {
    const { m, key, out, get } = await stored(); writeFileSync(out, 'what was there');
    const done = await at(`sync ${out} unnamed`, () => { theirs(out); }, () => m.run(get, piped(key)));
    expect([readFileSync(out, 'utf8'), done.exit, readdirSync(m.root).filter(name => name.startsWith('.gbrain-custody-'))]).toEqual([THEIRS, 1, []]);
  });

  test('a disk that can\'t swap two files is refused, and nothing changes', async () => {
    const { m, key, out, get } = await stored(); writeFileSync(out, 'what was there'); __setPlainRenamesForTest(true);
    const done = await m.run(get, piped(key));
    expect([done.json.code, done.json.changed, readFileSync(out, 'utf8'), readdirSync(m.root).filter(name => name.startsWith('.gbrain-custody-'))]).toEqual(['custody_destination_unsafe', 'nothing', 'what was there', []]);
  });

  test('a file that arrives where nothing was stays', async () => {
    const { m, key, out, get } = await stored();
    const done = await at(new RegExp(`^(?:name|place) ${out}$`), () => { theirs(out); }, () => m.run(get, piped(key)));
    expect([readFileSync(out, 'utf8'), done.exit === 0]).toEqual([THEIRS, false]);
  });

  test('a file that another program saves right after the swap stays in place, and the old one is kept and named', async () => {
    const { m, key, out, get } = await stored(); writeFileSync(out, 'what was there');
    const done = await at(`swapped ${out}`, () => { theirs(out); }, () => m.run(get, piped(key))), [old] = holding(m.root, 'what was there');
    expect([readFileSync(out, 'utf8'), done.exit, old !== undefined && done.out.includes(dirname(old))]).toEqual([THEIRS, 1, true]);
    await says(m, dirname(old!), out);
  });

  test('a kill at any step leaves the old file or the new one at the path, whole, and another program\'s file is still there and named', async () => {
    for (const step of ['place', 'swapped', 'back', 'moved']) for (const other of [false, true]) {
      if (step === 'back' && !other || step === 'moved' && other) continue;
      const { m, key, out, get } = await stored(); writeFileSync(out, 'what was there');
      expect([step, other, kill(m, step === 'moved' ? 'moved ' : `${step} ${out}`, get, key, other && step !== 'place' ? { CUSTODY_TEST_THEIRS: `place ${out}` } : {})]).toEqual([step, other, 'SIGKILL']);
      const now = readFileSync(out, 'utf8'); expect([step, other, ['what was there', 'readable text of one', THEIRS].includes(now)]).toEqual([step, other, true]);
      const folder = join(m.root, readdirSync(m.root).find(name => name.startsWith('.gbrain-custody-'))!);
      if (other && step !== 'place') expect([step, [...(now === THEIRS ? [out] : []), ...holding(folder)].length]).toEqual([step, 1]);
      await says(m, folder, `It was for ${out}`);
      cleanMachines();
    }
  }, 60_000);

  test('the old file goes, whatever its mode and also when it has a second name, and the new one gets its mode', async () => {
    const { m, key, out, get } = await stored(); writeFileSync(out, 'what was there'); chmodSync(out, 0o444); linkSync(out, join(m.root, 'second'));
    expect((await m.run([...get, '--exact-mode'], piped(key))).exit).toBe(0);
    expect([readFileSync(out, 'utf8'), readFileSync(join(m.root, 'second'), 'utf8'), readdirSync(m.root).filter(name => name.startsWith('.gbrain-custody-'))]).toEqual(['readable text of one', 'what was there', []]);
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

  test('on a disk that can do neither, a write that fails says that the file is not whole, and after a kill every command names it', async () => {
    const { m } = await stored(), out = join(m.root, 'usb', 'b.age'); __setUnnamedForTest(false, false);
    const done = await at(`sync ${out}`, () => { throw Object.assign(new Error('stub'), { code: 'EIO' }); }, () => m.run(['backup', '--out', out]));
    expect([done.exit, done.json.changed, done.out.includes(`rm -- ${out}`)]).toEqual([1, 'partial', true]);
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
