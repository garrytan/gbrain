/** What a forged, hostile or half-finished input may never do: decide for the owner, hide text, run a command, or leave something behind. */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';
import { newIdentity } from '../src/core/custody/envelope.ts';
import { writeTrace } from '../src/core/custody/log.ts';
import { shellPath } from '../src/core/custody/shown.ts';
import { bundleOf, cleanMachines, findLeaks, machine, memoryStorage, owner, piped, tree, type Answer, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(() => { __setChangeStepForTest(null); cleanMachines(); });
const put = (m: Machine, id: string, value: string, deps = {}): Promise<Answer> => m.run(['put', id, '--type', 'secret_file', '--stdin'], { ...piped(value), ...deps });
async function restore(m: Machine, args: string[], key: string, deps = {}): Promise<Answer> {
  const all = ['restore', ...args, '--recovery-key-stdin'];
  const plan = await m.run(all, { ...piped(key), ...deps });
  return plan.exit === 0 ? m.run([...all, '--apply', '--expect', plan.json.hash], { ...piped(key), ...deps }) : plan;
}
async function saved(m: Machine, items: Parameters<typeof bundleOf>[1], more: Record<string, unknown> = {}): Promise<{ key: string; file: string }> {
  const key = await newIdentity();
  const file = join(m.root, 'made.age'); writeFileSync(file, (await bundleOf(key, items, more)).bytes);
  return { key, file };
}
const machineKeys = (m: Machine): string[] => existsSync(m.keys) ? readdirSync(m.keys) : [];

describe('accepting is a person\'s decision', () => {
  test('an agent, a pipe, an option or the recovery key never counts, whatever proof it has', async () => {
    const m = machine();
    const { key, file } = await saved(m, [{ id: 'one', value: 'one', version: 'cu_0000000000000001' }]);
    const { bundle_sha256: _none, ...done } = (await restore(m, [file], key)).json;
    expect(done.notices.find((item: any) => item.code === 'custody_unverified').message).toContain('type yes there. The recovery key does not replace that yes.');
    const hash = new Bun.CryptoHasher('sha256').update(readFileSync(file)).digest('hex');
    const before = tree(m.gbrain);
    for (const proof of [['--owner-checked'], ['--bundle-sha256', hash]]) {
      const args = ['accept', 'one', ...proof];
      const plan = await m.run(args);
      const apply = [...args, '--apply', '--expect', plan.json.hash];
      for (const deps of [{}, { ask: async () => 'yes' }, piped('yes\n'), { person: true, ask: async () => 'no' }, { person: true, ask: async () => null }, { person: true, ask: async () => '' }]) {
        const refused = await m.run(apply, deps);
        expect([refused.exit, refused.json.code, refused.json.changed]).toEqual([2, 'custody_owner_needed', 'nothing']);
      }
      for (const given of [key, await newIdentity()]) expect((await m.run([...apply, '--recovery-key-stdin'], piped(given))).json.code).toBe('custody_owner_needed');
      expect(tree(m.gbrain)).toBe(before);
    }
    const args = ['accept', 'one', '--owner-checked'];
    const { hash: expected } = (await m.run(args)).json;
    expect((await m.run([...args, '--apply', '--expect', expected], owner)).json.accepted[0].proof).toBe('owner_checked');
  });

  test('a copy that says backup: false decides only for itself until it is accepted', async () => {
    const m = machine();
    const { key } = await m.init();
    const good = join(m.root, 'good.age'), bad = join(m.root, 'bad.age');
    writeFileSync(good, (await bundleOf(key, [{ id: 'mine', value: 'mine', version: 'cu_0000000000000001', path: '~/token' }])).bytes);
    writeFileSync(bad, (await bundleOf(key, [{ id: 'theirs', value: 'theirs', version: 'cu_0000000000000002', path: '~/token', backup: false }], { bundle_id: 'cb_00000000000000dd' })).bytes);
    const proof = ['--bundle-sha256', new Bun.CryptoHasher('sha256').update(readFileSync(good)).digest('hex')], mine = ['accept', 'mine', ...proof];
    await restore(m, [good, ...proof], key);
    expect((await m.run([...mine, '--apply', '--expect', (await m.run(mine)).json.hash], owner)).exit).toBe(0);
    expect((await restore(m, [bad], key)).json.unverified).toEqual(['theirs']);
    const first = await m.run(['backup', '--out', join(m.root, 'o', '1.age')]);
    expect([first.exit, first.json.entries, first.json.excluded.map((item: any) => item.id)]).toEqual([0, 1, ['theirs']]);
    const plan = await m.run(['accept', 'theirs', '--owner-checked']);
    expect(plan.json.credentials[0]).toMatchObject({ stops_backup: ['mine'], backup: false });
    expect((await m.text(['accept', 'theirs', '--owner-checked'])).out).toContain('also stops the backup of: mine');
    await m.run(['accept', 'theirs', '--owner-checked', '--apply', '--expect', plan.json.hash], owner);
    expect((await m.run(['backup', '--out', join(m.root, 'o', '2.age')])).json).toMatchObject({ entries: 0, excluded: [{ id: 'mine', reason: 'backup_false' }, { id: 'theirs', reason: 'backup_false' }] });
  });
});

describe('text that comes from outside', () => {
  test('hidden characters in a description or path are refused, and everything shown is escaped', async () => {
    for (const hidden of ['\\u001b[2K', '\\n', '\\r', '\\u202e', '\\u2066', '\\u0085', '\\u061c', '\\u2028']) {
      for (const text of [`description: "a${hidden}b"`, `source:\n  path: "~/a${hidden}b"`]) {
        const m = machine();
        const { key, file } = await saved(m, [{ id: 'one', value: 'one', version: 'cu_0000000000000001', text }]);
        expect([hidden, (await restore(m, [file], key)).json.code]).toEqual([hidden, 'custody_damaged']);
        expect(existsSync(m.custody)).toBe(false);
      }
    }
    const m = machine(); const { key } = await m.init();
    await put(m, 'one', 'one');
    const copy = join(m.root, 'copy'); cpSync(m.gbrain, copy, { recursive: true });
    writeFileSync(join(copy, 'creds', '\u001b[2K\u202e$(touch x).yaml.age'), 'junk');
    const shown = await machine().text(['restore', copy, '--recovery-key-stdin'], piped(key));
    expect(shown.out).toContain('\\u001b[2K\\u202e$(touch x).yaml.age');
    expect(shown.out + shown.err).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u202e]/);
  }, 30_000);

  test('a path in a printed command is one shell word that names exactly that path', () => {
    const home = '/home/alice-example';
    for (const path of ['/a b', '/a;touch x', '/$(touch x)', '/`touch x`', "/it's", '/a"b', '/a\\b', '/a&b|c>d', '/*', '-rf', '--out', '~/x; touch x', "~/it's $HOME", '~/plain', '~', '/päss', '/a!b', '/#x']) {
      const done = spawnSync('bash', ['-c', `printf %s ${shellPath(path)}`], { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH }, cwd: '/tmp' });
      expect([path, done.stderr, done.stdout]).toEqual([path, '', path.startsWith('~/') ? `${home}/${path.slice(2)}` : path.startsWith('-') ? `./${path}` : path]);
    }
  });

  test('the command that accept prints puts the file exactly there and runs nothing', async () => {
    const m = machine();
    const { key, file } = await saved(m, [{ id: 'one', value: 'one', version: 'cu_0000000000000001', path: "~/it's; touch hacked $(touch hacked)" }]);
    await restore(m, [file], key);
    const { hash } = (await m.run(['accept', 'one', '--owner-checked'])).json;
    const line = (await m.text(['accept', 'one', '--owner-checked', '--apply', '--expect', hash], owner)).out.split('\n').find(item => item.includes('custody get'))!;
    const words = spawnSync('bash', ['-c', `printf '%s\\n' ${line.slice(line.indexOf('get one'))}`], { encoding: 'utf8', cwd: m.root, env: { HOME: m.home, PATH: process.env.PATH } }).stdout.split('\n').filter(Boolean);
    expect(words).toEqual(['get', 'one', '--out', join(m.home, "it's; touch hacked $(touch hacked)")]);
    expect((await m.run([...words, '--recovery-key-stdin'], piped(key))).exit).toBe(0);
    expect(readFileSync(words[3]!, 'utf8')).toBe('one');
    expect(tree(m.root)).not.toMatch(/\/hacked$/m);
  });

  test('objects in storage with other names are ignored, and an older backup under a newer name is not taken as ours', async () => {
    const storage = memoryStorage(); const on = { target: storage.target };
    const m = machine(); const { key } = await m.init();
    await put(m, 'one', 'one', on); await put(m, 'two', 'two', on);
    const [older, newer] = [...storage.objects.keys()].sort();
    storage.objects.set(newer!, storage.objects.get(older!)!);
    for (const name of ['gbrain-custody/x', `${newer}.bak`, `gbrain-custody/\u001b[2K/${newer}`, 'gbrain-custody/$(touch x).age']) storage.objects.set(name, Buffer.from('x'));
    const list = await m.run(['backup', '--list'], on);
    expect([list.json.bundles.length, list.json.ignored_objects]).toEqual([2, 4]);
    expect((await m.text(['backup', '--list'], on)).out).not.toContain('touch');
    const fresh = machine(); mkdirSync(join(fresh.home, '.gbrain'), { recursive: true });
    const plan = await m.run(['restore', '--from-storage', newer!, '--recovery-key-stdin'], { ...on, ...piped(key) });
    expect(plan.json.notices.map((item: any) => item.code)).toContain('custody_object_mismatch');
    const seen = await fresh.run(['restore', '--from-storage', newer!, '--recovery-key-stdin'], { ...on, ...piped(key) });
    expect([seen.json.origin_proof, seen.json.notices.map((item: any) => item.code)]).toEqual([null, expect.arrayContaining(['custody_object_mismatch'])]);
    const { hash } = (await m.run(['remove', 'one', '--accept-loss'])).json; await m.run(['remove', 'one', '--accept-loss', '--apply', '--expect', hash], { target: null });
    expect((await m.run(['restore', '--from-storage', newer!, '--recovery-key-stdin'], { ...on, ...piped(key) })).json.origin_proof).toBeNull();
    expect((await m.run(['restore', '--from-storage', older!, '--recovery-key-stdin'], { ...on, ...piped(key) })).json).toMatchObject({ origin_proof: 'own_receipt', new: ['one'] });
  });

  test('a folder with 20,000 junk files and one of 1 GB is read safely, and the list says how many', async () => {
    const m = machine(); const { key } = await m.init(); await put(m, 'one', 'one');
    const copy = join(m.root, 'copy'); cpSync(m.gbrain, copy, { recursive: true });
    for (let i = 0; i < 20_000; i++) writeFileSync(join(copy, 'creds', `j${i}.yaml.age`), 'x');
    writeFileSync(join(copy, 'creds', 'big.yaml.age'), ''); truncateSync(join(copy, 'creds', 'big.yaml.age'), 1024 ** 3);
    const b = machine(); const done = await restore(b, [copy], key);
    expect([done.exit, done.json.restored, done.json.unreadable.length, done.json.unreadable_total, done.json.unreadable[0]]).toEqual([1, ['one'], 100, 20_001, { file: 'creds/big.yaml.age', reason: 'too_large' }]);
  }, 60_000);
});

describe('what a backup lacks', () => {
  test('it names what was left out by a fault and on purpose, and restoring it exits 1 only for the fault', async () => {
    const m = machine(); const { key } = await m.init();
    await put(m, 'good', 'good'); await put(m, 'broken', 'broken');
    writeFileSync(join(m.creds, 'broken.yaml.age'), 'junk');
    const file = join(m.root, 'o', 'b.age');
    const made = await m.run(['backup', '--out', file]);
    expect([made.exit, made.json.omitted]).toEqual([1, [{ id: 'broken', version_id: expect.any(String), reason: 'damaged' }]]);
    const b = machine(); const done = await restore(b, [file], key);
    expect([done.exit, done.json.code, done.json.reason, done.json.restored, done.json.omitted[0].id]).toEqual([1, 'custody_restore_partial', 'source_incomplete', ['good'], 'broken']);
    expect(done.json.message).toContain('broken (damaged)');

    const c = machine();
    const other = await saved(c, [{ id: 'one', value: 'one', version: 'cu_0000000000000001' }], { excluded: [{ id: 'local-only', version_id: null, reason: 'backup_false' }] });
    const fine = await restore(c, [other.file], other.key);
    expect([fine.exit, fine.json.excluded.map((item: any) => item.id)]).toEqual([0, ['local-only']]);
    for (const more of [{ partial: true }, { omitted: [{ id: 'x', version_id: null, reason: 'damaged' }] }, { excluded: [{ id: 'x', version_id: null, reason: '\u001b[2K' }] }, { excluded: null }]) {
      const d = machine(); const bad = await saved(d, [{ id: 'one', value: 'one', version: 'cu_0000000000000001' }], more);
      expect((await restore(d, [bad.file], bad.key)).json.code).toBe('custody_damaged');
    }
  });
});

test('only the owner can list the folder whose file names are the credentials\' names', async () => {
  const m = machine(); await m.init();
  mkdirSync(join(m.creds, 'logs'), { recursive: true }); chmodSync(m.creds, 0o755);
  await put(m, 'one', 'one');
  expect(lstatSync(m.creds).mode & 0o777).toBe(0o700);
});

test('the trace of an unexpected failure makes that folder for the owner only too', async () => {
  const m = machine(); await m.init();
  expect(existsSync(m.creds)).toBe(false);
  const trace = await withEnv(m.env, async () => writeTrace(new Error('unexpected')));
  expect([trace !== null, lstatSync(m.creds).mode & 0o777, lstatSync(join(m.creds, 'logs')).mode & 0o777]).toEqual([true, 0o700, 0o700]);
});

describe('a store that was moved aside', () => {
  const again = (m: Machine, key: string): Promise<Answer> => m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key));
  test('is named everywhere and fails both checks until all of it is stored here again', async () => {
    const m = machine(); const { key } = await m.init();
    await put(m, 'one', 'one'); await put(m, 'two', 'two');
    const { previous_folder: folder } = (await again(m, key)).json;
    const name = folder.split('/').at(-1);
    const seen = async (): Promise<unknown[]> => {
      const [status, check, doctor, backup] = [await m.run(['status']), await m.run(['status', '--require-protected']), await m.run(['doctor']), await m.run(['backup', '--out', join(m.root, 'o', `${randomBytes(4).toString('hex')}.age`)])];
      return [status.json.old_stores.map((item: any) => item.name), check.json.old_stores.map((item: any) => item.name), doctor.json.findings.some((item: any) => item.code === 'custody_old_store' && item.fix.includes(name)), backup.exit];
    };
    const named = [[name], [name], true, 1];
    expect(await seen()).toEqual(named);
    expect((await m.run(['status', '--require-protected'])).exit).toBe(1);
    expect((await m.run(['status'])).json.old_stores[0]).toMatchObject({ credentials: ['one', 'two'], folders: [folder] });
    await restore(m, [folder, '--only', 'one'], key);
    expect(await seen()).toEqual(named);
    await restore(m, [folder, '--only', 'two'], key);
    expect(await seen()).toEqual([[], [], false, 0]);
    expect((await m.run(['list'])).json.credentials.map((row: any) => row.state)).toEqual(['unverified', 'unverified']);
    const gone = await m.run(['remove', 'two', '--accept-loss']);
    expect((await m.run(['remove', 'two', '--accept-loss', '--apply', '--expect', gone.json.hash])).exit).toBe(0);
    expect(await seen()).toEqual([[], [], false, 0]);
    writeFileSync(join(folder, 'creds', 'three.yaml.age'), 'unknown');
    expect(await seen()).toEqual(named);
    writeFileSync(join(folder, 'state.json'), 'junk');
    expect((await m.run(['status'])).json.old_stores).toEqual([{ name, folders: [folder], credentials: null, not_here: null }]);
  });

  test('still counts when a file in it is newer than its record, although every recorded version is stored here again', async () => {
    const m = machine(); const { key } = await m.init();
    await put(m, 'one', 'older');
    const older = readFileSync(join(m.custody, 'state.json')), backup = join(m.root, 'o', 'older.age');
    await m.run(['backup', '--out', backup]);
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('newest, and nowhere else'));
    rmSync(join(m.custody, 'versions'), { recursive: true }); mkdirSync(join(m.custody, 'versions'), { mode: 0o700 });
    writeFileSync(join(m.custody, 'state.json'), older);
    const { previous_folder: folder } = (await again(m, key)).json;
    expect((await restore(m, [backup], key)).json.restored).toEqual(['one']);
    const [old] = (await m.run(['status'])).json.old_stores;
    expect([old.folders, old.not_here]).toEqual([[folder], []]);
    expect((await m.run(['status', '--require-protected'])).json.old_stores.length).toBe(1);
  });

  test('is deleted only by name, after a preview and with the loss accepted', async () => {
    const m = machine(); const { key } = await m.init(); await put(m, 'one', 'one');
    const { previous_folder: folder } = (await again(m, key)).json;
    const name = folder.split('/').at(-1);
    const before = tree(m.gbrain);
    for (const other of [folder, '../custody', '..', 'custody', '.', 'custody.old-nothing', `${name}/`]) expect([other, (await m.run(['remove', '--old-set', other, '--accept-loss'])).json.code]).toEqual([other, 'custody_not_found']);
    expect((await m.run(['remove', 'one', '--old-set', name])).json.code).toBe('custody_input_invalid');
    const plain = await m.run(['remove', '--old-set', name]);
    expect(plain.json).toMatchObject({ preview: true, credentials: ['one'], protected: false }); expect(plain.json.not_here.length).toBe(1);
    expect((await m.run(['remove', '--old-set', name, '--apply', '--expect', plain.json.hash])).json.code).toBe('custody_unprotected_loss');
    expect((await m.run(['remove', '--old-set', name, '--accept-loss', '--apply', '--expect', plain.json.hash])).json.code).toBe('custody_preview_changed');
    expect(tree(m.gbrain)).toBe(before);
    expect((await m.text(['remove', '--old-set', name])).out).toContain('preview again with --accept-loss');
    const line = (await m.text(['remove', '--old-set', name, '--accept-loss'])).out.split('\n').find(item => item.includes('gbrain custody'))!.trim().split(' ').slice(2);
    expect((await m.run(line)).json.removed).toEqual([name]);
    expect([existsSync(folder), existsSync(m.custody)]).toEqual([false, true]);
  });
});

describe('a restore that does not finish', () => {
  const values = ['a synthetic value one', 'a synthetic value two', 'a synthetic value three'];
  const items = values.map((value, index) => ({ id: `known-name-${index}`, value, version: `cu_000000000000000${index}` }));
  const names = (m: Machine): string[] => tree(m.root).split('\n').filter(row => row.includes('known-name-'));

  test('leaves no name, value or work folder when it fails before the store exists, and names the new key when that has its place by then', async () => {
    const steps: string[] = [];
    const count = machine(); const made = await saved(count, items);
    __setChangeStepForTest(name => { steps.push(name); });
    expect((await restore(count, [made.file, '--write-files', join(count.root, 'w')], made.key)).exit).toBe(0);
    const last = steps.indexOf('new_published');
    expect(last).toBeGreaterThan(2);
    for (let at = 0; at < last; at++) {
      __setChangeStepForTest(null);
      const m = machine(); const { key, file } = await saved(m, items);
      let seen = 0;
      __setChangeStepForTest(() => { if (seen++ === at) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
      const failed = await restore(m, [file, '--write-files', join(m.root, 'w')], key), keys = machineKeys(m); expect(failed.exit).toBe(1);
      // A new key is never deleted again, so from its name on it stays and is named with the line that deletes it.
      expect([steps[at], keys.length, keys.every(name => failed.out.includes(`rm -- ${join(m.keys, name)}`))]).toEqual([steps[at], at > steps.findIndex(name => name.startsWith('name ') && name.endsWith('.key')) ? 1 : 0, true]);
      for (const name of keys) rmSync(join(m.keys, name)); __setChangeStepForTest(null); await m.run(['remove', '--leftover-notices']);
      expect([steps[at], names(m), machineKeys(m), existsSync(join(m.root, 'w')), existsSync(m.custody), findLeaks(m.root, values.map(item => Buffer.from(item)))]).toEqual([steps[at], [], [], false, false, []]);
      expect(existsSync(m.gbrain) ? readdirSync(m.gbrain).filter(name => name !== 'custody.lock' && name !== 'creds' && !(name === 'custody-unfinished' && readdirSync(join(m.gbrain, name)).length === 0)) : []).toEqual([]);
    }
  }, 60_000);

  test('leaves no readable file when writing one of them fails, and says how to get each', async () => {
    for (const fail of [1, 2, 3]) {
      const m = machine(); const { key, file } = await saved(m, items);
      let seen = 0;
      __setChangeStepForTest(name => { if (/^write .*known-name.* unnamed$/.test(name) && ++seen === fail) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
      const done = await restore(m, [file, '--write-files', join(m.root, 'w')], key);
      __setChangeStepForTest(null);
      expect([done.exit, done.json.code, done.json.reason, done.json.outstanding, done.json.written]).toEqual([1, 'custody_restore_partial', 'readable_files', items.map(item => item.id), []]);
      expect([done.json.encrypted_recovery, done.json.readable_export, done.json.restored]).toEqual(['complete', 'failed', items.map(item => item.id)]);
      expect(done.json.message).toMatch(/Encrypted recovery: complete\.[^]*names of the encrypted files show the names of the credentials[^]*Readable files: failed\./);
      expect([existsSync(join(m.root, 'w')), findLeaks(m.root, values.map(item => Buffer.from(item)))]).toEqual([false, []]);
      expect(m.state().readable_pending).toBeNull();
      const out = join(m.root, 'got');
      expect((await m.run(['get', 'known-name-1', '--recovery-key-stdin', '--out', out], piped(key))).exit).toBe(0);
      expect(readFileSync(out, 'utf8')).toBe(values[1]!);
      const again = await restore(m, [file, '--write-files', join(m.root, 'w')], key);
      expect([again.exit, again.json.readable_export, readdirSync(join(m.root, 'w', 'files')).sort()]).toEqual([0, 'complete', items.map(item => item.id)]);
    }
  });

  test('a file that something else puts at one of the names stays as it is, with everything beside it', async () => {
    for (const at of [0, 2]) {
      const m = machine(); const { key, file } = await saved(m, items), folder = join(m.root, 'w'), other = join(folder, 'files', items[at]!.id);
      __setChangeStepForTest(name => { if (name === `name ${other}`) writeFileSync(other, 'not from gbrain'); });
      const done = await restore(m, [file, '--write-files', folder], key);
      __setChangeStepForTest(null);
      expect([done.exit, done.json.readable_export, readdirSync(join(folder, 'files')).sort(), readFileSync(other, 'utf8')]).toEqual([1, 'failed', items.slice(0, at + 1).map(item => item.id), 'not from gbrain']);
      await m.run(['auto-backup', 'off']); await m.run(['remove', '--leftover-notices']);
      expect(readFileSync(other, 'utf8')).toBe('not from gbrain'); rmSync(folder, { recursive: true });
      expect((await restore(m, [file, '--write-files', join(m.root, 'again')], key)).json.readable_export).toBe('complete');
    }
  });

  test('each readable file is compared right before it goes, so one that changes meanwhile stays with the rest', async () => {
    const m = machine(); const { key, file } = await saved(m, items), folder = join(m.root, 'w'), at = (n: number) => join(folder, 'files', items[n]!.id), first = readdirSync;
    let gone = 0; const order: string[] = [];
    __setChangeStepForTest(name => { if (name === 'exported') throw Object.assign(new Error('stub'), { code: 'EIO' }); const path = /^delete (.*known-name-\d)$/.exec(name)?.[1]; if (path && order.push(path) === 2) writeFileSync(path, 'edited meanwhile'); });
    const done = await restore(m, [file, '--write-files', folder], key); __setChangeStepForTest(null);
    for (const n of [0, 1, 2]) if (!existsSync(at(n))) gone++;
    expect([done.exit, gone, readFileSync(order[1]!, 'utf8'), first(join(folder, 'files')).length, m.state().readable_pending.files.length]).toEqual([1, 1, 'edited meanwhile', 2, 3]);
  });

  test('after a real kill at any step, the next command names what was left and the same restore can be done again', async () => {
    const child = join(import.meta.dir, 'helpers', 'custody-kill-child.ts');
    let killedWhileWriting = 0, waiting = 0; const settledAt: number[] = [];
    for (let step = 1; ; step++) {
      const m = machine(); const { key, file } = await saved(m, items);
      const folder = join(m.root, 'w');
      const args = ['restore', file, '--recovery-key-stdin', '--write-files', folder];
      const { hash } = (await m.run(args, piped(key))).json;
      const env = Object.fromEntries(Object.entries({ ...process.env, ...m.env }).filter((item): item is [string, string] => item[1] !== undefined));
      const done = spawnSync(process.execPath, [child, String(step), ...args, '--apply', '--expect', hash], { env, input: key });
      if (done.signal !== 'SIGKILL') { expect([JSON.parse(done.stdout.toString()).exit, settledAt]).toEqual([0, [step - 1]]); break; }
      const published = existsSync(m.custody);
      if (published && existsSync(join(folder, 'files'))) { killedWhileWriting++; writeFileSync(join(folder, 'files', 'mine'), 'not from gbrain'); }
      if (published && m.state().readable_pending) {
        waiting++;
        const status = (await m.run(['status'])).json, doctor = (await m.run(['doctor'])).json;
        expect([status.readable_pending, status.notices[0].code, doctor.findings.some((item: any) => item.path === folder)]).toEqual([folder, 'custody_restore_partial', true]);
        expect((await m.run(['status', '--require-protected'])).json.readable_pending).toBe(folder);
      }
      // Saved as done: then these are the owner's files, and nothing names them any more.
      const settled = published && m.state().readable_pending === null && existsSync(folder);
      if (settled) settledAt.push(step);
      const next = published ? await m.run(['auto-backup', 'off']) : await m.run(['init', '--recovery-out', join(m.root, 'n.key')]);
      expect([step, next.exit]).toEqual([step, 0]);
      // The store that was not put in place stays, and its key with it, when it holds copies that are not stored here.
      const waits = readdirSync(m.gbrain).some(name => name.startsWith('custody.new-') && readdirSync(join(m.gbrain, name), { recursive: true }).some(path => String(path).endsWith('.age')));
      const left = findLeaks(m.root, values.map(item => Buffer.from(item))); expect([step, left.every(path => path.startsWith(join(folder, 'files')) && (settled || next.out.includes(path))), machineKeys(m).filter(name => join(m.keys, name) !== m.state().machine_key.path).every(name => next.out.includes(`${waits ? '' : 'rm -- '}${join(m.keys, name)}`))]).toEqual([step, true, true]);
      if (published && killedWhileWriting) expect([step, existsSync(join(folder, 'files', 'mine'))]).toEqual([step, true]);
      else expect([step, names(m)]).toEqual([step, []]);
      expect([step, waits && published, readdirSync(m.gbrain).filter(name => name.startsWith('custody.new-')).length]).toEqual([step, false, waits ? 1 : 0]);
      expect(machineKeys(m)).toContain(`${m.state().machine_key.id}.key`);
      rmSync(folder, { recursive: true, force: true });
      if (published) {
        const again = await restore(m, [file, '--write-files', folder], key);
        expect([step, again.exit, again.json.readable_export, readdirSync(join(folder, 'files')).sort().map(name => readFileSync(join(folder, 'files', name), 'utf8'))]).toEqual([step, 0, 'complete', values]);
      }
      cleanMachines();
    }
    expect([killedWhileWriting > 2, waiting > 2]).toEqual([true, true]);
  }, 120_000);
});
