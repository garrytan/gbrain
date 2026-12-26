/** A write error at any step is never answered as a success, and a command that can't work is refused before it writes. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanMachines, folderStorage, machine, piped, tree, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';
import { afterRestart, CLI, environment, kill, ready } from './helpers/custody-stopped.ts';
import { __setStatForTest } from '../src/core/custody/state.ts';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';

beforeEach(() => __setStatForTest(afterRestart));
afterEach(() => __setStatForTest(null));
afterEach(cleanMachines);

describe('no answer says that something worked when it did not', () => {
  test('a write error at any step of any command exits 1 or leaves everything done, and whatever is left is named', async () => {
    const text = 'readable text of one', storage = (m: Machine) => ({ target: folderStorage(join(m.root, 'storage')) });
    const commands: Record<string, (m: Machine, key: string, file: string) => string[]> = {
      init: m => ['init', '--recovery-out', join(m.root, 'new.key')], 'start over': m => ['init', '--start-over', '--recovery-out', join(m.root, 'new.key')], put: () => ['put', 'two', '--type', 'secret_file', '--stdin'], replace: () => ['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'],
      get: m => ['get', 'one', '--recovery-key-stdin', '--out', join(m.root, 'out')], 'backup file': m => ['backup', '--out', join(m.root, 'o', 'c.age')], 'backup storage': () => ['backup', '--to-storage'],
      'machine key': () => ['machine-key', 'new', '--recovery-key-stdin'], rotate: m => ['recovery', 'rotate', '--recovery-key-stdin', '--recovery-out', join(m.root, 'new.key')], confirm: () => ['recovery', 'confirm', '--recovery-key-stdin'],
      restore: (m, _, file) => ['restore', file, '--recovery-key-stdin', '--write-files', join(m.root, 'opened')],
    };
    let failed = 0; const quiet: string[] = [];
    try {
      for (const [what, words] of Object.entries(commands)) for (let at = 1; ; at++) {
        const fresh = what === 'init' || what === 'restore', source = machine(), first = await source.init(), m = fresh ? machine() : source, file = join(source.root, 'o', 'b.age'), { key } = first;
        await source.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped(text)); await source.run(['backup', '--out', file]); if (what === 'confirm') await m.run(['backup', '--to-storage'], storage(m));
        const temporary = join(m.root, 'temporary'); mkdirSync(temporary);
        let args = words(m, key, file); if (what === 'restore') args = [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash];
        let seen = 0, step = ''; __setChangeStepForTest(name => { if (++seen === at) { step = name; throw Object.assign(new Error('stub'), { code: 'EIO' }); } });
        const done = await withEnv({ TMPDIR: temporary }, () => m.run(args, { ...piped(args.includes('--stdin') ? 'a new value' : key), ...storage(m) })); __setChangeStepForTest(null);
        if (!step) { expect([what, done.exit]).toEqual([what, 0]); cleanMachines(); break; }
        failed++;
        const { leftovers = [], readable_pending: pending = null } = (await m.run(['status'])).json, mine = readdirSync(m.root).filter(name => name.startsWith('.gbrain-custody-')).concat(readdirSync(temporary));
        for (const name of mine) expect([what, step, done.out.includes(name)]).toEqual([what, step, true]);
        for (const item of leftovers) expect([what, step, done.out.includes(item.path)]).toEqual([what, step, true]);
        if (done.exit === 0) { quiet.push(`${what}: ${step.split(' ')[0]}`); expect([what, step, leftovers, pending, mine, done.json.ok]).toEqual([what, step, [], null, [], true]); }
        else expect([what, step, done.json.ok]).toEqual([what, step, false]);
        cleanMachines();
      }
    } finally { __setChangeStepForTest(null); }
    expect(failed).toBeGreaterThan(100);
    expect([...new Set(quiet)]).toEqual([]);
  }, 600_000);
});

describe('the folder of --write-files', () => {
  test('a second one is refused while files of the first are left', async () => {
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

  test('a trial restore that would need more open files than it may have is refused before it makes anything, and works when it may', async () => {
    const m = machine(), { key } = await m.init(), storage = join(m.root, 's'), temporary = join(m.root, 't'); mkdirSync(temporary);
    for (let at = 0; at < 60; at++) await m.run(['put', `file-${at}`, '--type', 'secret_file', '--stdin'], piped(`value ${at}`));
    await m.run(['backup', '--to-storage'], { target: folderStorage(storage) });
    const child = join(import.meta.dir, 'helpers/custody-kill-child.ts');
    const limited = (most: number) => { const done = spawnSync('bash', ['-c', `ulimit -n ${most}; exec "$@"`, 'bash', process.execPath, child, 'never', 'recovery', 'confirm', '--recovery-key-stdin'], { env: { ...environment(m), CUSTODY_TEST_STORAGE: storage, TMPDIR: temporary }, input: key }); const { exit, said } = JSON.parse(String(done.stdout)); return { exit, out: String(said) }; };
    const before = tree(m.gbrain), few = limited(90);
    expect([few.exit, few.out.includes('files open at once'), few.out.includes('ulimit -n 4096'), readdirSync(temporary), tree(m.gbrain) === before]).toEqual([2, true, true, [], true]);
    const enough = limited(4096);
    expect([enough.exit, readdirSync(temporary)]).toEqual([0, []]);
    expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), target: folderStorage(storage) })).json.restore_proven).toBe(true);
  }, 60_000);
});
