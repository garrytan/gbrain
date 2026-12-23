/** Nothing that could be the last copy goes until another copy was read back in the same run, or the owner accepted the loss. */
import { afterEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChangeStepForTest, applyChange } from '../src/core/custody/change.ts';
import { describeStorage } from '../src/core/custody/bundle.ts';
import { discard, isCovered, ownerAcceptsLoss, type Cover } from '../src/core/custody/cover.ts';
import { renderValue } from '../src/core/custody/document.ts';
import { newIdentity, sealedDigest } from '../src/core/custody/envelope.ts';
import type { CustodyState } from '../src/core/custody/types.ts';
import type { CustodyDeps } from '../src/commands/custody.ts';
import { bundleOf, cleanMachines, machine, memoryStorage, owner, piped, tree, type Answer, type Machine } from './helpers/custody-home.ts';

const SRC = join(import.meta.dir, '..', 'src');
const folders: string[] = [];
afterEach(() => { __setChangeStepForTest(null); cleanMachines(); for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

const put = (m: Machine, id: string, value: string | Uint8Array, more: string[] = [], deps: CustodyDeps = {}): Promise<Answer> => m.run(['put', id, '--type', 'secret_file', '--stdin', ...more], { ...piped(value), ...deps });
const confirm = (m: Machine, key: string, deps: CustodyDeps): Promise<Answer> => m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), ...deps });
const strict = (m: Machine, deps: CustodyDeps): Promise<Answer> => m.run(['status', '--require-protected'], deps);
async function restore(m: Machine, args: string[], key: string, deps: CustodyDeps = {}): Promise<Answer> {
  const all = ['restore', ...args, '--recovery-key-stdin'];
  const plan = await m.run(all, { ...piped(key), ...deps });
  return plan.exit === 0 ? m.run([...all, '--apply', '--expect', plan.json.hash], { ...piped(key), ...deps }) : plan;
}
async function read(m: Machine, id: string, key: string, more: string[] = []): Promise<string> {
  const out = join(m.root, `r-${Math.random().toString(16).slice(2)}`);
  const done = await m.run(['get', id, '--recovery-key-stdin', '--out', out, ...more], piped(key));
  return done.exit === 0 ? readFileSync(out, 'latin1') : done.json.code;
}
/** A store whose one credential has two versions, both in a proven backup, with no key file left here. */
async function proven(): Promise<{ m: Machine; key: string; store: ReturnType<typeof memoryStorage>; on: CustodyDeps }> {
  const m = machine(); const { key, keyFile } = await m.init(); rmSync(keyFile);
  const store = memoryStorage(), on = { target: store.target };
  await put(m, 'demo', 'the first value', [], on);
  if ((await confirm(m, key, on)).json.restore_proven !== true) throw new Error('not proven');
  const second = await put(m, 'demo', 'the second value', ['--replace'], on);
  if (second.exit !== 0) throw new Error(second.out);
  expect((await strict(m, on)).exit).toBe(0);
  return { m, key, store, on };
}
const versionFiles = (m: Machine): string[] => readdirSync(join(m.custody, 'versions'));

describe('the gate in front of every deletion', () => {
  test('a change that would end a copy without a cover does nothing, and a made-up cover is no cover', () => {
    const home = mkdtempSync(join(tmpdir(), 'custody-gate-')); folders.push(home);
    const dirs = { home, custody: join(home, 'custody'), creds: join(home, 'creds') };
    mkdirSync(join(dirs.custody, 'versions'), { recursive: true }); mkdirSync(dirs.creds);
    const path = join(dirs.creds, 'a.yaml.age'), old = Buffer.from('sealed bytes');
    writeFileSync(path, old);
    const state = { version: 1, credentials: [], unverified: [], applying: null } as unknown as CustodyState, digest = sealedDigest(old);
    const forged = { digests: new Set([digest]), everything: true } as Cover;
    const before = tree(home);
    for (const bytes of [null, Buffer.from('other bytes')]) for (const cover of [null, forged]) {
      expect(() => applyChange(dirs, 'test', state, [{ target: path, bytes, old: digest }], cover)).toThrow('no other copy was read back');
    }
    expect(() => discard(path, forged)).toThrow('no other copy was read back');
    expect(() => discard(dirs.creds, null)).toThrow('no other copy was read back');
    expect([isCovered(forged, digest), tree(home)]).toEqual([false, before]);
    applyChange(dirs, 'test', state, [{ target: path, bytes: null, old: digest }], ownerAcceptsLoss());
    expect(existsSync(path)).toBe(false);
  });

  test('no other code deletes or renames a file: a new place has to be listed here with its reason', () => {
    const allowed: Record<string, number> = {
      'core/custody/change.ts': 7, // the moves of a change that passed the gate, and one file of the store after a look under a new random name, when nobody can write into it
      'core/custody/cover.ts': 3, // `discard`, behind the gate, after a look under a new name, when nobody can write into it
      'core/custody/edit-session.ts': 2, // the text of an edit and the empty home of its editor, new files in a new folder in memory
      'core/custody/libc.ts': 1, // moves that never replace, and the swap of two names
      'core/custody/made.ts': 2, // the one system call that deletes what the running command made and still holds open, and the move to a new random name before it
      'core/custody/memory-folder.ts': 9, // a folder that is only in memory, made and emptied by the process beside the editor: the text, its rescue copies, empty files and folders, sockets, and what macOS puts on every disk
      'core/custody/output.ts': 5, // records of finished commands, and a finished output that gets its name
      'core/custody/state.ts': 4, // folder moves of `--start-over`, and its record
    };
    const found: Record<string, number> = {};
    for (const file of [...readdirSync(join(SRC, 'core', 'custody')).map(name => `core/custody/${name}`), 'commands/custody.ts', 'cli/commands/custody.ts']) {
      // test-reads-source-ok[structural]: no run can show that no other place deletes; a new one has to be listed here with its reason.
      const count = readFileSync(join(SRC, file), 'utf8').split('\n').filter(line => !/^import |^\s*(?:\*|\/\/|\/\*\*)/.test(line)).join('\n').match(/\b(?:rmSync|unlinkSync|rmdirSync|renameSync|truncateSync|ftruncateSync|cpSync|copyFileSync|writeFileSync|rm|unlink|deleteIn)\(|'(?:unlinkat|renameat2?|renamex_np|renameatx_np)'/g)?.length ?? 0;
      if (count > 0) found[file] = count;
    }
    expect(found).toEqual(allowed);
  });

  test('no other code opens a file for writing or changes its mode, and none of these is a file that programs read', () => {
    const allowed: Record<string, number> = {
      'core/custody/access.ts': 1, // adds a line to gbrain's own audit log
      'core/custody/change.ts': 1, // a new file only, in the store
      'core/custody/edit-session.ts': 2, // the text of an edit and the empty home of its editor, in a new folder in memory
      'core/custody/keys.ts': 1, // a new key file only
      'core/custody/memory-folder.ts': 2, // a disk in memory that this process made
      'core/custody/owner-only.ts': 1, // a file or folder that this process just made
      'core/custody/state.ts': 1, // gbrain's own folder
      'core/custody/unnamed.ts': 4, // new files only
    };
    const found: Record<string, number> = {};
    for (const file of [...readdirSync(join(SRC, 'core', 'custody')).map(name => `core/custody/${name}`), 'commands/custody.ts', 'cli/commands/custody.ts']) {
      // test-reads-source-ok[structural]: no run can show that no other place writes; a new one has to be listed here with its reason.
      const count = readFileSync(join(SRC, file), 'utf8').split('\n').filter(line => !/^import |^\s*(?:\*|\/\/|\/\*\*)/.test(line)).join('\n').match(/O_(?:WRONLY|RDWR)\b|openSync\([^\n]*?'(?:[wa]x?\+?|r\+)'|\b(?:f?chmodSync|l?utimesSync|futimesSync|f?chownSync|lchownSync|writeFileSync|appendFileSync|createWriteStream|(?<!\.)open|writeFile|appendFile)\((?!\))/g)?.length ?? 0;
      if (count > 0) found[file] = count;
    }
    expect(found).toEqual(allowed);
  });

  test('no custody code ever deletes from storage', () => {
    // test-reads-source-ok[structural]: deleting from storage must stay absent, and no run can show that.
    for (const name of readdirSync(join(SRC, 'core', 'custody'))) expect([name, /storage\.delete/.test(readFileSync(join(SRC, 'core', 'custody', name), 'utf8'))]).toEqual([name, false]);
  });
});

describe('put --replace', () => {
  test('keeps every version when the backup that a receipt names is gone, changed or out of reach', async () => {
    for (const fault of ['gone', 'change', 'download', 'list'] as const) {
      const { m, key, store, on } = await proven();
      if (fault === 'gone') store.objects.clear(); else store.fault[fault] = true;
      store.fault.upload = true;
      const before = tree(m.gbrain);
      const done = await put(m, 'demo', 'the third value', ['--replace'], on);
      expect([fault, done.exit, done.json.code, done.json.reason, done.json.changed]).toEqual([fault, 3, 'custody_unprotected_loss', 'stored_backup_missing_or_changed', 'nothing']);
      expect(done.json.fix).not.toMatch(/--accept-loss/);
      expect(tree(m.gbrain)).toBe(before);
      expect([await read(m, 'demo', key), await read(m, 'demo', key, ['--previous'])]).toEqual(['the second value', 'the first value']);
      expect((await put(m, 'demo', 'the third value', ['--replace', '--accept-loss'], on)).exit).toBe(0);
      expect(await read(m, 'demo', key)).toBe('the third value');
    }
  });

  test('reads the backup back before it deletes the oldest version', async () => {
    const { m, store, on } = await proven();
    store.calls.length = 0;
    expect((await put(m, 'demo', 'the third value', ['--replace'], on)).exit).toBe(0);
    expect(store.calls[0]).toStartWith('download ');
    expect(versionFiles(m).length).toBe(1);
  });

  test('never deletes other bytes at the path of an older version, and remove neither', async () => {
    const { m, on } = await proven();
    const older = join(m.custody, 'versions', versionFiles(m)[0]!), current = join(m.creds, 'demo.yaml.age');
    for (const path of [older, current]) {
      const good = readFileSync(path);
      writeFileSync(path, 'something the owner put here');
      const { hash } = (await m.run(['remove', 'demo', '--accept-loss'], on)).json;
      const answers = [await m.run(['remove', 'demo', '--accept-loss', '--apply', '--expect', hash], on)];
      if (path === older) answers.push(await put(m, 'demo', 'the third value', ['--replace', '--accept-loss'], on));
      for (const done of answers) expect([done.json.code, done.json.reason, done.json.path]).toEqual(['custody_entry_damaged', 'file_in_the_way', path]);
      expect(readFileSync(path, 'utf8')).toBe('something the owner put here');
      writeFileSync(path, good);
    }
    const { hash } = (await m.run(['remove', 'demo'], on)).json;
    expect((await m.run(['remove', 'demo', '--apply', '--expect', hash], on)).json.removed.length).toBe(2);
  });

  test('keeps the remote of an rclone file, so every backup of it restores', async () => {
    const m = machine(); const { key } = await m.init();
    const conf = (name: string, token: string) => `[${name}]\ntype = drive\ntoken = ${token}\n`;
    const store = (text: string, more: string[]) => m.run(['put', 'cloud', '--type', 'rclone_config', '--stdin', ...more], piped(text));
    expect((await store(conf('one', 'first-token-value'), ['--remote', 'one'])).exit).toBe(0);
    const before = tree(m.gbrain);
    const other = await store(conf('two', 'other-token-value'), ['--remote', 'two', '--replace', '--accept-loss']);
    expect([other.json.code, other.json.field]).toEqual(['custody_input_invalid', 'remote']);
    expect((await store(conf('two', 'other-token-value'), ['--replace', '--accept-loss'])).json.code).toBe('custody_input_invalid');
    expect(tree(m.gbrain)).toBe(before);
    expect((await store(conf('one', 'second-token-value'), ['--remote', 'one', '--replace', '--accept-loss'])).exit).toBe(0);
    const file = join(m.root, 'o', 'b.age'); await m.run(['backup', '--out', file]);
    expect((await restore(machine(), [file], key)).json.restored).toEqual(['cloud']);
  });
});

describe('a kept backup', () => {
  test('goes only when a restore has stored every version in it, older ones too', async () => {
    const m = machine(); const { key } = await m.init();
    await put(m, 'demo', 'the first value'); await put(m, 'demo', 'the second value', ['--replace', '--accept-loss']);
    const file = join(m.root, 'o', 'b.age'); const { bundle_id: id } = (await m.run(['backup', '--out', file])).json;
    const kept = join(m.gbrain, 'custody-pending', `${id}.age`); mkdirSync(join(m.gbrain, 'custody-pending'), { mode: 0o700 }); cpSync(file, kept);
    const version = m.state().credentials[0].previous[0].version_id;
    const { hash } = (await m.run(['remove', 'demo', '--version', version, '--accept-loss'])).json;
    await m.run(['remove', 'demo', '--version', version, '--accept-loss', '--apply', '--expect', hash]);
    await m.run(['restore', kept, '--recovery-key-stdin'], piped(key));
    expect(existsSync(kept)).toBe(true);
    expect((await restore(m, [kept], key)).json).toMatchObject({ ok: true, unverified: ['demo'], encrypted_recovery: 'complete' });
    expect([await read(m, 'demo', key), await read(m, 'demo', key, ['--version', version]), existsSync(kept)]).toEqual(['the second value', 'the first value', false]);
  });

  test('is removed by the exact lines that the previews print', async () => {
    const m = machine(); await m.init(); await put(m, 'demo', 'a value');
    const file = join(m.root, 'o', 'b.age'); const { bundle_id: id } = (await m.run(['backup', '--out', file])).json;
    const kept = join(m.gbrain, 'custody-pending', `${id}.age`); mkdirSync(join(m.gbrain, 'custody-pending'), { mode: 0o700 }); cpSync(file, kept);
    const first = (await m.text(['remove', '--pending', id])).out;
    expect(first).toContain('preview again with --accept-loss'); expect(first).not.toContain('--apply');
    const line = (await m.text(['remove', '--pending', id, '--accept-loss'])).out.split('\n').find(item => item.includes('gbrain custody'))!.trim().split(' ').slice(2);
    expect([(await m.run(line)).json.removed, existsSync(kept)]).toEqual([[id], false]);
  });
});

describe('what counts as protected', () => {
  test('every command counts the storage that the settings name now, and no other', async () => {
    const { m, on } = await proven(), elsewhere = memoryStorage();
    elsewhere.target.destination = 's3:stub.example/another';
    const id = (await m.run(['list'], on)).json.credentials[0].id;
    const said = async (deps: CustodyDeps) => { const answers = [(await m.run(['list'], deps)).json.credentials[0].protected, (await m.run(['status', id], deps)).json.versions[0].protected, (await m.run(['status'], deps)).json.unprotected === 0, (await m.run(['remove', id], deps)).json.versions[0].protected]; expect(new Set(answers).size).toBe(1); return answers[0]; };
    for (const uploaded of [false, true]) {
      expect([await said(on), await said({ target: elsewhere.target }), await said({ target: null })]).toEqual([true, false, false]);
      if (!uploaded) await m.run(['backup', '--to-storage'], { target: elsewhere.target });
    }
  });

  test('a proof for one storage says nothing about another', async () => {
    const { m, key, store } = await proven();
    const second = memoryStorage(); second.target.destination = 's3:other.example/bucket'; const on = { target: second.target };
    store.objects.clear();
    const backup = await m.run(['backup', '--to-storage'], on);
    expect([backup.json.all_protected, backup.json.not_protected]).toEqual([false, [{ id: 'demo', reason: 'custody_restore_unproven' }]]);
    const check = await strict(m, on);
    expect([check.exit, check.json.unprotected]).toEqual([1, [{ id: 'demo', reason: 'custody_restore_unproven' }]]);
    const { hash } = (await m.run(['remove', 'demo'], on)).json;
    expect((await m.run(['remove', 'demo', '--apply', '--expect', hash], on)).json.code).toBe('custody_unprotected_loss');
    await confirm(m, key, on);
    expect((await strict(m, on)).exit).toBe(0);
  });

  test('a version that was accepted later and is in no backup keeps every summary from saying that all is protected', async () => {
    const { m, key, on } = await proven(), file = join(m.root, 'both.age'), older = (await m.run(['status', 'demo'], on)).json.versions[1].version_id;
    await m.run(['backup', '--out', file]); await m.run(['auto-backup', 'off']);
    const drop = ['remove', 'demo', '--version', older]; expect((await m.run([...drop, '--apply', '--expect', (await m.run(drop, on)).json.hash], on)).exit).toBe(0);
    await m.run(['backup', '--to-storage'], on); await confirm(m, key, on);
    expect((await restore(m, [file], key)).exit).toBe(0);
    const yes = ['accept', 'demo', '--version', older, '--owner-checked']; expect((await m.run([...yes, '--apply', '--expect', (await m.run(yes)).json.hash], owner)).exit).toBe(0);
    // Its first upload is still on the record, so take that away: this version was never uploaded.
    const state = m.state(); writeFileSync(join(m.custody, 'state.json'), JSON.stringify({ ...state, receipts: state.receipts.filter((item: any) => !(older in item.versions) || item.state !== 'uploaded') }));
    const backup = await m.run(['backup', '--out', join(m.root, 'again.age')], on);
    expect([backup.json.all_protected, backup.json.not_protected.map((item: any) => item.id), (await m.run(['status'], on)).json.unprotected, (await strict(m, on)).exit]).toEqual([false, ['demo'], 1, 1]);
  });

  test('an address of this machine is never away from it, however it is written', () => {
    const remote = (endpoint: string) => describeStorage({ backend: 's3', bucket: 'b', endpoint }).remote;
    for (const host of ['localhost', 'localhost.', '127.0.0.1', '127.9.9.9', '[::1]', '[::ffff:127.0.0.1]', '[::FFFF:7f00:1]', '[::127.0.0.1]', '0.0.0.0', '[::]', '[::ffff:0.0.0.0]', 'x.localhost']) expect([host, remote(`http://${host}:9000`), remote(`http://${host}`)]).toEqual([host, false, false]);
    for (const host of ['s3.example', '192.0.2.7', '[2001:db8::1]', '[::ffff:192.0.2.7]']) expect([host, remote(`https://${host}`)]).toEqual([host, true]);
  });

  test('a copy that must stay out of backups keeps its name and its file out, in whatever order they are accepted', async () => {
    const key = await newIdentity(), shared = '~/shared-token';
    for (const order of [['no', 'yes'], ['yes', 'no'], ['no yes'], ['yes no']]) {
      const m = machine(), file = join(m.root, 'made.age'); await m.init();
      writeFileSync(file, (await bundleOf(key, [{ id: 'no', value: 'kept at home', version: 'cu_0000000000000001', path: shared, backup: false }, { id: 'yes', value: 'kept at home', version: 'cu_0000000000000002', path: shared }])).bytes);
      expect((await restore(m, [file], key)).exit).toBe(0);
      for (const names of order) {
        const yes = ['accept', ...names.split(' '), '--owner-checked'], plan = await m.run(yes);
        if (names !== 'yes') expect(plan.json.credentials.map((item: any) => item.backup)).toEqual(names.split(' ').map(() => false));
        expect((await m.run([...yes, '--apply', '--expect', plan.json.hash], owner)).exit).toBe(0);
      }
      const done = await m.run(['backup', '--out', join(m.root, 'out', 'b.age')]);
      expect([order, done.json.entries, done.json.excluded.map((item: any) => item.id).sort()]).toEqual([order, 0, ['no', 'yes']]);
    }
  });

  test('confirming never falls back to an older backup when the newest one is gone', async () => {
    const m = machine(); const { key, keyFile } = await m.init(); rmSync(keyFile);
    const store = memoryStorage(), on = { target: store.target };
    await put(m, 'demo', 'the first value', [], on); await put(m, 'second', 'another value', [], on);
    store.objects.delete([...store.objects.keys()].at(-1)!);
    const done = await confirm(m, key, on);
    expect([done.exit, done.json.restore_proven ?? false]).toEqual([1, false]);
    expect((await strict(m, on)).exit).toBe(1);
    await m.run(['backup', '--to-storage'], on);
    expect((await confirm(m, key, on)).json.restore_proven).toBe(true);
  });

  test('a damaged version, current or older, is protected nowhere', async () => {
    const { m, on } = await proven();
    for (const path of [join(m.creds, 'demo.yaml.age'), join(m.custody, 'versions', versionFiles(m)[0]!)]) {
      const good = readFileSync(path);
      writeFileSync(path, 'x');
      const check = await strict(m, on);
      expect([check.exit, check.json.unprotected]).toEqual([1, [{ id: 'demo', reason: 'custody_entry_damaged' }]]);
      expect((await m.run(['status'], on)).json.unprotected).toBe(1);
      expect((await m.run(['status', 'demo'], on)).json.versions.filter((item: any) => item.protected).length).toBe(1);
      expect((await m.run(['doctor'], on)).json.findings.map((item: any) => item.code)).toContain('custody_entry_damaged');
      const backup = await m.run(['backup', '--to-storage'], on);
      expect([backup.exit, backup.json.all_protected]).toEqual([1, false]);
      writeFileSync(path, good);
      await m.run(['backup', '--to-storage'], on);
      expect((await strict(m, on)).exit).toBe(0);
    }
  });

  test('a restored copy that nobody accepted is never protected, also with backup: false', async () => {
    const { m, on } = await proven();
    const key = await newIdentity(); const file = join(m.root, 'made.age');
    writeFileSync(file, (await bundleOf(key, [{ id: 'other', value: 'a restored value', version: 'cu_0000000000000001', backup: false }])).bytes);
    expect((await restore(m, [file], key, on)).json.unverified).toEqual(['other']);
    const check = await strict(m, on);
    expect([check.exit, check.json.unprotected]).toEqual([1, [{ id: 'other', reason: 'custody_unverified' }]]);
  });

  test('a recovery key file counts when it was used to accept, and when it comes back during the check', async () => {
    const a = machine(); const { key } = await a.init(); await put(a, 'demo', 'a value');
    const file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
    const m = machine(); await restore(m, [file], key);
    const keyFile = join(m.root, 'saved.key'); writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
    const args = ['accept', 'demo', '--owner-checked', '--recovery-key-file', keyFile], { hash } = (await m.run(args)).json;
    expect((await m.run(args)).json.preview && m.state().recovery.known_key_files).toEqual([]);
    expect((await m.run([...args, '--apply', '--expect', hash], owner)).exit).toBe(0);
    expect((await m.run(['status'])).json).toMatchObject({ recovery_key_on_machine: true, known_key_files: [keyFile] });
    expect((await m.run(['backup', '--out', join(m.root, 'b2.age')])).json.code).toBe('custody_key_beside_backup');

    const store = memoryStorage(), on = { target: store.target }, away = join(m.root, 'away');
    renameSync(keyFile, away);
    await m.run(['backup', '--to-storage'], on); await confirm(m, key, on);
    expect((await strict(m, on)).exit).toBe(0);
    const { download } = store.target.storage;
    store.target.storage.download = async path => { renameSync(away, keyFile); return download(path); };
    const check = await strict(m, on);
    expect([check.exit, check.json.reason]).toEqual([1, 'changed_during_check']);
  });

  test('a different key at a path where the recovery key was is never named for deletion', async () => {
    const m = machine(); const { key, keyFile } = await m.init(); await put(m, 'demo', 'a value');
    for (const text of [`${await newIdentity()}\n`, 'a shopping list']) {
      writeFileSync(keyFile, text, { mode: 0o600 });
      const done = await confirm(m, key, {});
      expect(done.json).toMatchObject({ confirmed: false, unconfirmed_reason: 'other_file_at_key_path', known_key_files: [] });
      for (const answer of [done.out, (await m.run(['status'])).out, (await m.run(['doctor'])).out]) { expect(answer).toContain('custody_other_file_at_key_path'); expect(answer).not.toContain('custody_key_on_machine'); }
    }
    rmSync(keyFile);
    expect((await confirm(m, key, {})).json.confirmed).toBe(true);
  });
});

describe('a copied gbrain folder', () => {
  test('finishes its own unfinished change and never touches the original', async () => {
    const m = machine(); const { key } = await m.init(); await put(m, 'demo', 'the first value');
    __setChangeStepForTest(step => { if (step === 'committed') throw new Error('killed'); });
    await put(m, 'demo', 'the second value', ['--replace', '--accept-loss']);
    __setChangeStepForTest(null);
    expect(JSON.stringify(m.state().applying)).not.toContain(m.root);
    const copy = machine(); cpSync(m.gbrain, copy.gbrain, { recursive: true });
    const lacking = machine(); cpSync(m.gbrain, lacking.gbrain, { recursive: true });
    for (const name of readdirSync(lacking.creds).filter(item => item.startsWith('.staged-'))) rmSync(join(lacking.creds, name), { recursive: true });
    const before = tree(m.gbrain);
    for (const [at, wanted] of [[copy, ['the first value', 'the second value']], [lacking, ['the first value']]] as const) {
      const done = await at.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key));
      expect(done.exit).toBe(0);
      expect(tree(m.gbrain)).toBe(before);
      await restore(at, [done.json.previous_folder], key);
      const values = [];
      for (const { version_id: version } of at.state().unverified) values.push(await read(at, 'demo', key, ['--version', version]));
      expect(values.sort()).toEqual([...wanted]);
    }
    expect([await read(m, 'demo', key), await read(m, 'demo', key, ['--previous'])]).toEqual(['the second value', 'the first value']);
  });

  test('two contents under one version are both left out and named, wherever the two files are', async () => {
    const key = await newIdentity(), version = 'cu_0000000000000001';
    const one = await bundleOf(key, [{ id: 'demo', value: 'content one', version }]), two = await bundleOf(key, [{ id: 'demo', value: 'content two', version }]);
    const m = machine(), folder = join(m.root, 'copied');
    mkdirSync(join(folder, 'creds', '.staged-0000000000000001'), { recursive: true }); mkdirSync(join(folder, 'custody', 'versions'), { recursive: true });
    writeFileSync(join(folder, 'creds', 'demo.yaml.age'), one.sealed[0]!); writeFileSync(join(folder, 'creds', '.staged-0000000000000001', '0.age'), two.sealed[0]!);
    writeFileSync(join(folder, 'custody', 'versions', `${version}.age`), one.sealed[0]!);
    const plan = await m.run(['restore', folder, '--recovery-key-stdin'], piped(key));
    expect([plan.json.new, plan.json.unreadable.map((item: any) => item.reason)]).toEqual([[], ['two_contents', 'two_contents']]);
  });
});

describe('a path that a forged backup names', () => {
  test('is never waited on, followed or read when its size differs', async () => {
    const { spawnSync } = await import('node:child_process');
    const m = machine(); const key = await newIdentity(), file = join(m.root, 'made.age');
    const pipe = join(m.home, 'pipe'), link = join(m.home, 'link'), real = join(m.home, 'real');
    writeFileSync(real, 'linked value'); spawnSync('ln', ['-s', real, link]); spawnSync('mkfifo', [pipe]);
    const paths = { zero: '/dev/zero', pipe: '~/pipe', link: '~/link', same: '~/real' };
    writeFileSync(file, (await bundleOf(key, Object.entries(paths).map(([id, path], at) => ({ id, value: 'linked value', version: `cu_000000000000000${at}`, path })))).bytes);
    expect((await restore(m, [file], key)).exit).toBe(0);
    for (const id of Object.keys(paths)) {
      const { credentials } = (await m.run(['accept', id, '--owner-checked', '--recovery-key-stdin'], { ...owner, ...piped(key) })).json;
      expect([id, credentials[0].conflict]).toEqual([id, id === 'same' ? null : 'described_path_in_use']);
    }
  }, 20_000);
});

describe('short binary values', () => {
  test('that YAML would read as something else are stored and come back exactly', async () => {
    const m = machine(); const { key } = await m.init();
    for (const [at, text] of ['1234', 'null', 'true', 'NULL', '+123', '0x1F', '1e10', 'AAAA'].entries()) {
      const bytes = Buffer.from(text, 'base64');
      expect([text, (await put(m, `v${at}`, bytes)).exit]).toEqual([text, 0]);
      expect(await read(m, `v${at}`, key)).toBe(bytes.toString('latin1'));
    }
    expect([renderValue(Buffer.from('1234', 'base64')), renderValue(Buffer.from('/9j/', 'base64'))]).toEqual(['value_base64: "1234"\n', 'value_base64: /9j/\n']);
  });
});
