/** Cleaning up deletes only what this command made itself. Whatever another program put there stays and is named. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, utimesSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanMachines, folderStorage, machine, memoryStorage, piped, tree, type Answer, type Machine } from './helpers/custody-home.ts';
import { afterRestart, CLI, CODES, confirmIn, environment, followLine, get, kill, named, NAMED, PLAIN, readable, ready, run, values } from './helpers/custody-stopped.ts';
import { newIdentity } from '../src/core/custody/envelope.ts';
import { __setStatForTest } from '../src/core/custody/state.ts';
import { __setChangeStepForTest, writeNewPrivateFile } from '../src/core/custody/change.ts';
import { holding, Made } from '../src/core/custody/made.ts';
import { __setUnnamedForTest } from '../src/core/custody/unnamed.ts';

beforeEach(() => __setStatForTest(afterRestart));
afterEach(() => __setStatForTest(null));
afterEach(cleanMachines);

/** Another program can put a file at the same name, also one with the same bytes. Cleaning up deletes only what the running command itself made. */
describe('cleaning up never deletes a file that another program put there', () => {
  const swapFor = (path: string, bytes: Uint8Array | string = readFileSync(path)): bigint => { writeFileSync(`${path}.new`, bytes, { mode: 0o600 }); renameSync(`${path}.new`, path); return statSync(path, { bigint: true }).ino; };
  const stored = async (): Promise<{ m: Machine; key: string; storage: string }> => {
    const m = machine(), { key } = await m.init(), storage = join(m.root, 'storage'); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    await m.run(['backup', '--to-storage'], { target: folderStorage(storage) }); return { m, key, storage };
  };
  const inoOf = (path: string): bigint => statSync(path, { bigint: true }).ino;

  test('a readable file with the same bytes that arrives before a failure or Ctrl-C stays and is named, with all the others', async () => {
    for (const how of ['EIO', 'SIGINT', 'SIGTERM']) for (const step of ['name <folder>/files/file-1', 'sync <folder>/files$', 'exported']) {
      const { m, folder, key, apply } = await ready(), [mine, other] = ['file-1', 'file-0'].map(name => join(folder, 'files', name));
      const done = run(m, how, step.replace('<folder>', folder), await apply(), key, { CUSTODY_TEST_REPLACE: other! }), here = [other!, ...(step.startsWith('name') && how === 'EIO' ? [] : [mine!])], said = String(done.stderr) + String(done.stdout);
      expect([how, step, done.status, readable(m).sort()]).toEqual([how, step, how === 'EIO' ? 1 : CODES[how as keyof typeof CODES], here]);
      expect([how, step, said.includes('were deleted'), said.includes('What this command had written could not all be deleted'), here.every(path => said.includes(path))]).toEqual([how, step, false, true, true]);
      const at = inoOf(other!), before = readFileSync(other!);
      for (const command of [['status'], ['auto-backup', 'off'], ['remove', '--leftover-notices']]) { const text = await m.text(command); expect([how, step, command, (text.out + text.err).includes(other!)]).toEqual([how, step, command, true]); }
      expect([inoOf(other!), readFileSync(other!).equals(before)]).toEqual([at, true]);
      // The line that deletes never holds the other program's file. It works as soon as that file was moved away, as the text says.
      const told = await m.text(['status']), line = (told.out + told.err).match(/To delete them: (.*?)\. The encrypted/)![1]!;
      expect([how, step, line.includes(other!), here.length > 1 === line.includes(mine!)]).toEqual([how, step, false, true]);
      renameSync(other!, join(m.root, 'moved-away'));
      await followLine(m, folder); await m.run(['auto-backup', 'off']); expect(m.state().readable_pending).toBeNull();
      cleanMachines();
    }
  }, 120_000);

  test('a file that takes the place of one that gbrain made is always noticed, also when it has the same bytes, times and, if the disk allows it, number', async () => {
    const m = machine(), bytes = Buffer.from('the same bytes'); let reused = 0;
    for (let turn = 0; turn < 60; turn++) {
      const loose = join(m.root, `loose-${turn}`); writeFileSync(loose, bytes); const first = inoOf(loose); rmSync(loose); writeFileSync(loose, bytes); if (inoOf(loose) === first) reused++; rmSync(loose);
      const made = new Made(join(m.root, `f-${turn}`)), path = join(made.path, 'file');
      await holding(made, async () => { writeNewPrivateFile(path, bytes); });
      expect([turn, made.at(path) !== null]).toEqual([turn, true]);
      const { atimeMs, mtimeMs } = statSync(path); rmSync(path); writeFileSync(path, bytes, { mode: 0o600 }); utimesSync(path, atimeMs / 1000, mtimeMs / 1000);
      expect([turn, made.at(path) !== null, made.drop(), readFileSync(path).equals(bytes)]).toEqual([turn, false, false, true]);
      made.close();
    }
    // Shows that this disk gives a number again at once when nobody holds the file. Without that this test would prove little.
    if (process.platform === 'linux' && statfsSync(m.root).type === 0xef53) expect(reused).toBeGreaterThan(30);
  });

  test('a file that something writes into right after gbrain wrote it stays, however soon that is and also with the same length', async () => {
    const m = machine(), bytes = Buffer.from('what gbrain wrote'), other = Buffer.from('what another did!'), stayed: boolean[] = [];
    for (let turn = 0; turn < 40; turn++) {
      const made = new Made(join(m.root, `f-${turn}`)), path = join(made.path, 'file');
      await holding(made, async () => { writeNewPrivateFile(path, bytes); });
      __setChangeStepForTest(step => { if (step === `delete ${path}`) writeFileSync(path, other); });
      const gone = made.drop(); __setChangeStepForTest(null); made.close();
      stayed.push(!gone && existsSync(path) && readFileSync(path).equals(other));
    }
    expect(stayed).toEqual(Array(40).fill(true));
  });

  test('a readable file that was changed before the restore failed stays, and the answer does not say that it was deleted', async () => {
    const { m, folder, key, apply } = await ready(), first = join(folder, 'files', 'file-0'), words = await apply();
    __setChangeStepForTest(step => { if (step === `name ${join(folder, 'files', 'file-1')}`) { writeFileSync(first, `${readFileSync(first, 'utf8')}\n`); throw Object.assign(new Error('stub'), { code: 'EIO' }); } });
    const done = await m.run(words, piped(key)); __setChangeStepForTest(null);
    expect([done.exit, done.json.readable_export, done.json.message.includes('were deleted'), readable(m), done.out.includes(first), m.state().readable_pending.files.length]).toEqual([1, 'failed', false, [first], true, 2]);
  });

  test('a restore that fails deletes nothing from its folder when it was opened to others, holds one more thing, or is another folder now', async () => {
    const changes: Record<string, (folder: string) => void> = {
      opened: folder => { chmodSync(folder, 0o755); }, 'opened inside': folder => { chmodSync(folder, 0o711); }, 'one more file': folder => { writeFileSync(join(folder, 'files', 'mine'), 'not from gbrain'); }, 'one more file beside': folder => { writeFileSync(join(folder, 'mine'), 'not from gbrain'); },
      'a link': folder => { symlinkSync('/', join(folder, 'files', 'link')); }, 'a pipe': folder => { spawnSync('mkfifo', [join(folder, 'files', 'pipe')]); }, 'a second name': folder => { linkSync(join(folder, 'files', 'file-0'), `${folder}-second`); }, 'another folder': folder => { renameSync(folder, `${folder}-away`); cpSync(`${folder}-away`, folder, { recursive: true }); },
      'a link to another folder': folder => { renameSync(folder, `${folder}-away`); mkdirSync(`${folder}-mine`); cpSync(`${folder}-away`, `${folder}-mine`, { recursive: true }); symlinkSync(`${folder}-mine`, folder); },
    };
    for (const [what, change] of Object.entries(changes)) {
      const { m, folder, key, apply } = await ready(), words = await apply(); let before = '';
      __setChangeStepForTest(step => { if (step !== 'exported') return; change(folder); before = tree(m.root).split('\n').filter(row => row.includes('opened')).join('\n'); throw Object.assign(new Error('stub'), { code: 'EIO' }); });
      const done = await m.run(words, piped(key)); __setChangeStepForTest(null);
      expect([what, done.exit, done.json.ok, done.json.message.includes('were deleted'), done.out.includes(join(folder, 'files', 'file-0')), tree(m.root).split('\n').filter(row => row.includes('opened')).join('\n')]).toEqual([what, 1, false, false, true, before]);
      cleanMachines();
    }
  }, 60_000);

  test('after a forced kill no command deletes anything, whatever is there by then', async () => {
    const { m, folder, key, apply } = await ready(), [own, other] = ['file-0', 'file-1'].map(name => join(folder, 'files', name));
    expect(kill(m, 'exported', await apply(), key).signal).toBe('SIGKILL');
    swapFor(other!); writeFileSync(join(folder, 'files', 'mine'), 'not from gbrain'); chmodSync(folder, 0o755); const before = tree(folder);
    for (const command of [['auto-backup', 'off'], ['remove', '--leftover-notices'], ['put', 'more', '--type', 'secret_file', '--stdin'], ['machine-key', 'new', '--recovery-key-stdin'], ['init', '--start-over', '--use-existing', '--recovery-key-stdin']]) {
      const said = await m.text(command, piped(key)), all = said.out + said.err; expect([command, all.includes(own!), all.includes(other!), tree(folder)]).toEqual([command, true, true, before]);
    }
  });

  test('after a kill while a temporary file was written, one that was edited or replaced there stays, and its line deletes it', async () => {
    for (const step of ['write', 'sync', 'place']) for (const edit of ['in place', 'replaced', 'same bytes']) {
      const { m, key } = await stored(), at = join(m.root, 'o'), out = join(at, 'out.age');
      expect(kill(m, step === 'place' ? `place ${out}` : `${step} ${join(at, '.gbrain-custody-')}`, ['backup', '--out', out], key).signal).toBe('SIGKILL');
      const folder = join(at, readdirSync(at).find(name => name.startsWith('.gbrain-custody-'))!), file = join(folder, 'file');
      if (edit === 'in place') writeFileSync(file, 'the owner wrote this'); else swapFor(file, edit === 'replaced' ? 'the owner wrote this' : undefined);
      const before = tree(folder);
      for (const command of [['status'], ['auto-backup', 'off'], ['remove', '--leftover-notices'], ['put', 'more', '--type', 'secret_file', '--stdin'], ['status']]) { await m.run(command, piped('more')); expect([step, edit, command, tree(folder)]).toEqual([step, edit, command, before]); }
      await followLine(m, folder); await m.run(['auto-backup', 'off']); await named(m, []); cleanMachines();
    }
  }, 60_000);

  test('a kill before any file has its name leaves an empty folder, which is named, and a file that comes there later stays', async () => {
    const { m, folder, key, apply } = await ready(), first = join(folder, 'files', 'file-0');
    expect(kill(m, `write ${first} unnamed`, await apply(), key).signal).toBe('SIGKILL');
    expect((await m.text(['status'])).out).toContain(`rmdir -- ${join(folder, 'files')} ${folder}`);
    writeFileSync(first, values[0]!, { mode: 0o600 });
    for (const command of [['auto-backup', 'off'], ['remove', '--leftover-notices']]) { await m.run(command); expect(readFileSync(first).equals(values[0]!)).toBe(true); }
  });

  test('files of an earlier finished restore stay when a later one fails or is killed', async () => {
    const { m, folder, key, args, apply } = await ready(); expect((await m.run(await apply(), piped(key))).exit).toBe(0);
    const before = tree(folder), second = join(m.root, 'second'), again = [...args.slice(0, -1), second], { hash } = (await m.run(again, piped(key))).json;
    for (const how of ['EIO', 'kill']) {
      if (how === 'kill') expect(kill(m, 'exported', [...again, '--apply', '--expect', hash], key).signal).toBe('SIGKILL'); else expect(run(m, how, 'exported', [...again, '--apply', '--expect', hash], key).status).toBe(1);
      await m.run(['remove', '--leftover-notices']);
      expect([how, tree(folder), existsSync(second)]).toEqual([how, before, how === 'kill']);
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
      await m.run(['remove', '--leftover-notices']); expect(readFileSync(path, 'utf8')).toBe(theirs); cleanMachines();
    }
  });

  test('backup --out puts the file in place and still fails when its own folder can\'t go, and names it', async () => {
    const m = machine(), to = join(m.root, 'o', 'b.age'); await m.init(); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    let folder = ''; __setChangeStepForTest(step => { const at = /^delete (.*\/\.gbrain-custody-[0-9a-f]{16})$/.exec(step)?.[1]; if (at && !folder) { folder = at; writeFileSync(join(folder, 'mine'), 'not from gbrain'); } });
    const done = await m.run(['backup', '--out', to]); __setChangeStepForTest(null);
    expect([done.exit, done.json.ok, done.json.changed, done.out.includes(`rm -r -- ${folder}`), readFileSync(join(folder, 'mine'), 'utf8'), existsSync(to)]).toEqual([1, false, 'partial', true, 'not from gbrain', true]);
    expect((await m.run(['status', '--require-protected'], { target: memoryStorage().target })).json.leftovers.map((item: any) => item.path)).toContain(folder);
    await followLine(m, folder); await m.run(['auto-backup', 'off']);
  });

  test('a temporary folder that nobody can open any more is still named, and the strict check fails', async () => {
    const m = machine(), { key } = await m.init(), at = join(m.root, 'o'), out = join(at, 'c.age'); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    expect(kill(m, `place ${out}`, ['backup', '--out', out], key).signal).toBe('SIGKILL');
    const folder = join(at, readdirSync(at).find(name => name.startsWith('.gbrain-custody-'))!), strict = async () => { const done = await m.run(['status', '--require-protected'], { target: memoryStorage().target }); return [done.exit, done.json.leftovers.map((item: any) => item.path)]; };
    chmodSync(folder, 0); await m.run(['auto-backup', 'off']);
    expect([await strict(), (await m.text(['status'])).out.includes(folder)]).toEqual([[1, [folder]], true]); chmodSync(folder, 0o700);
  });

  test('nothing goes from the trial folder when one thing in it, however deep, is not what the trial put there, and the trial proves nothing', async () => {
    const { m, key, storage } = await stored(), changes: Record<string, (folder: string, files: string[]) => void> = {
      'the same name and bytes, deep inside': (_, files) => { swapFor(files.find(path => path.includes('/versions/'))!); },
      'the same record': (_, files) => { swapFor(files.find(path => path.endsWith('state.json'))!); },
      'the same key': (_, files) => { swapFor(files.find(path => path.endsWith('machine.key'))!); },
      'a file of its own that was changed': (_, files) => { const path = files.find(item => item.includes('/versions/'))!, bytes = readFileSync(path); bytes[bytes.length - 1]! ^= 1; writeFileSync(path, bytes); },
      'one more file': (_, files) => { writeFileSync(join(files.find(path => path.includes('/versions/'))!, '..', 'mine'), 'not from gbrain'); },
      'a link': folder => { symlinkSync(m.home, join(folder, '.gbrain', 'link')); },
      'a folder that lets others in': folder => { chmodSync(folder, 0o755); },
    };
    for (const [what, change] of Object.entries(changes)) {
      const temporary = mkdtempSync(join(m.root, 't-')), trial = () => join(temporary, readdirSync(temporary)[0]!), files = (folder: string): string[] => readdirSync(folder, { recursive: true, withFileTypes: true }).filter(item => item.isFile()).map(item => join(item.parentPath, item.name)); let before = '';
      __setChangeStepForTest(step => { if (step.startsWith(`delete ${temporary}`) && !before) { change(trial(), files(trial())); before = tree(temporary); } });
      let done: Answer; try { done = await confirmIn(temporary, m, key, storage); } finally { __setChangeStepForTest(null); }
      expect([what, done.exit, done.json.restore_proven, done.out.includes(trial()), tree(temporary)]).toEqual([what, 1, false, true, before]);
      const left = [{ kind: 'trial_restore', path: trial() }];
      await named(m, left); await m.run(['auto-backup', 'off']); await m.run(['remove', '--leftover-notices']); expect([what, tree(temporary)]).toEqual([what, before]); await named(m, left);
      expect((await m.run(['status', '--require-protected'], { target: folderStorage(storage) })).exit).toBe(1);
      await followLine(m, trial()); await m.run(['auto-backup', 'off']);
    }
  }, 120_000);

  test('a stop right after a trial that had to leave its folder does not keep the answer from naming it', async () => {
    const { m, key, storage } = await stored();
    for (const how of ['SIGINT', 'SIGTERM', 'SIGHUP']) for (const step of ['delete ', 'state.json']) {
      const temporary = mkdtempSync(join(m.root, 't-'));
      const done = run(m, how, step === 'delete ' ? step + temporary : step, ['recovery', 'confirm', '--recovery-key-stdin'], key, { TMPDIR: temporary, CUSTODY_TEST_STORAGE: storage, CUSTODY_TEST_BESIDE: temporary }), folder = join(temporary, readdirSync(temporary)[0]!);
      expect([how, step, done.signal, done.status !== 0, `${done.stdout}${done.stderr}`.includes(`rm -r -- ${folder}`), readFileSync(join(folder, 'mine'), 'utf8')]).toEqual([how, step, null, true, true, 'not from gbrain']);
      await followLine(m, folder); await m.run(['auto-backup', 'off']);
    }
  }, 60_000);

  test('the same for a stop when the answer is given already, and after a trial that failed by itself', async () => {
    const { m, key, storage } = await stored();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) for (const fails of [false, true]) {
      const temporary = mkdtempSync(join(m.root, 't-'));
      const done = run(m, fails ? 'EIO' : 'none', fails ? 'new_ready' : 'no such step', ['recovery', 'confirm', '--recovery-key-stdin'], key, { TMPDIR: temporary, CUSTODY_TEST_STORAGE: storage, CUSTODY_TEST_BESIDE: temporary, CUSTODY_TEST_AFTER: signal }), folder = join(temporary, readdirSync(temporary)[0]!);
      expect([signal, fails, done.signal, done.status, `${done.stdout}${done.stderr}`.includes(`rm -r -- ${folder}`), readFileSync(join(folder, 'mine'), 'utf8')]).toEqual([signal, fails, null, 1, true, 'not from gbrain']);
      await followLine(m, folder); await m.run(['auto-backup', 'off']);
    }
  }, 60_000);

  test('a file that is swapped while the trial folder is being deleted stays, with everything after it', async () => {
    const { m, key, storage } = await stored(), temporary = mkdtempSync(join(m.root, 't-')); let kept = '', rest = '';
    __setChangeStepForTest(step => { const path = /^delete (.*\.age)$/.exec(step)?.[1]; if (path && !kept) { kept = path; swapFor(path); rest = tree(temporary); } });
    let done: Answer; try { done = await confirmIn(temporary, m, key, storage); } finally { __setChangeStepForTest(null); }
    expect([kept !== '', tree(temporary), done.exit, done.json.restore_proven]).toEqual([true, rest, 1, false]);
    await named(m, [{ kind: 'trial_restore', path: join(temporary, readdirSync(temporary)[0]!) }]);
  });

  test('a new store that can\'t be put in place in the trial folder never deletes a file that something else put beside it', async () => {
    const { m, key, storage } = await stored(), temporary = mkdtempSync(join(m.root, 't-')); let mine = '';
    __setChangeStepForTest(step => { if (step !== 'new_ready' || mine) return; const home = join(temporary, readdirSync(temporary)[0]!, '.gbrain'); mine = join(home, readdirSync(home).find(name => name.startsWith('custody.new-'))!, 'versions', 'mine'); writeFileSync(mine, 'not from gbrain'); throw Object.assign(new Error('stub'), { code: 'EIO' }); });
    try { expect((await confirmIn(temporary, m, key, storage)).exit).toBe(1); } finally { __setChangeStepForTest(null); }
    expect(readFileSync(mine, 'utf8')).toBe('not from gbrain');
  });

  test('on Linux the look at a disk puts no name into the folder, and elsewhere one that something else replaced stays and is named', async () => {
    const m = machine(), { key } = await m.init(); await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('readable text of one'));
    const into = join(m.root, 'into'); mkdirSync(into); const seen = new Set<string>(), watcher = watch(into, (_, name) => { if (name) seen.add(String(name)); });
    try { expect((await get(m, 'one', key, join(into, 'file'))).exit).toBe(0); await Bun.sleep(50); } finally { watcher.close(); }
    // The system reports a file without a name by its number, as in `#123`. Such a thing can't be opened by that.
    if (process.platform === 'linux') expect([...seen].filter(name => !/^#\d+$/.test(name))).toEqual(['file']);
    // A disk without such files, for a key: another program puts its own file at the name of the empty one.
    __setUnnamedForTest(false); let theirs = '';
    __setChangeStepForTest(step => { const at = /^empty (.*)$/.exec(step)?.[1]; if (at && !theirs) { theirs = at; rmSync(at); writeFileSync(at, 'not from gbrain'); } });
    const before = m.state(), done = await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key)); __setChangeStepForTest(null); __setUnnamedForTest(true);
    expect([done.exit, done.json.changed, done.out.includes(`rm -- ${theirs}`), readFileSync(theirs, 'utf8'), m.state()]).toEqual([1, 'nothing', true, 'not from gbrain', before]);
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
