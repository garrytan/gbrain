/** The encrypted copies follow the files that programs read, and no older version is lost for it. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runPhaseBookkeepingGc } from '../src/core/cycle/bookkeeping-gc.ts';
import { __setBundleLimitForTest } from '../src/core/custody/bundle.ts';
import { __trustFoldersAboveForTest } from '../src/core/custody/native.ts';
import { custodyUpkeep } from '../src/core/custody/upkeep.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { cleanMachines, findLeaks, hasSshKeygen, machine, memoryStorage, owner, piped, sshKey, tree, type Answer, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });
afterEach(() => { __trustFoldersAboveForTest(null); __setBundleLimitForTest(null); cleanMachines(); });

const at = (m: Machine, id: string): string => join(m.home, 'keys', id);
/** As a program does it: a new file takes the place of the old one. */
function renew(m: Machine, id: string, value: string | Uint8Array): void {
  const file = at(m, id);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.new`, value, { mode: 0o600 }); renameSync(`${file}.new`, file);
}
type Store = ReturnType<typeof memoryStorage>;
async function set(id: string, value: string | Uint8Array, more: string[] = [], on = {}): Promise<{ m: Machine; key: string; keyFile: string }> {
  const m = machine(); __trustFoldersAboveForTest(m.root);
  const { key, keyFile } = await m.init();
  await add(m, id, value, more, on);
  return { m, key, keyFile };
}
async function add(m: Machine, id: string, value: string | Uint8Array, more: string[] = [], on = {}): Promise<void> {
  renew(m, id, value);
  const done = await m.run(['put', id, ...(more.length ? more : ['--type', 'secret_file']), '--from-file', at(m, id), '--source', at(m, id)], on);
  if (done.exit !== 0) throw new Error(done.out);
}
/** With storage, a confirmed key and a trial restore, so that every upload protects what is in it. */
async function proven(id: string, value: string, more: string[] = []): Promise<{ m: Machine; key: string; store: Store; on: { target: Store['target'] } }> {
  const store = memoryStorage(), on = { target: store.target }, { m, key, keyFile } = await set(id, value, more, on);
  rmSync(keyFile);
  expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), ...on })).json).toMatchObject({ confirmed: true, restore_proven: true });
  return { m, key, store, on };
}
async function read(m: Machine, id: string, key: string, more: string[] = []): Promise<string> {
  const out = join(m.root, `r-${Math.random().toString(16).slice(2)}`), done = await m.run(['get', id, '--recovery-key-stdin', '--out', out, ...more], piped(key));
  return done.exit === 0 ? readFileSync(out, 'latin1') : done.json.code;
}
const every = async (m: Machine, id: string, key: string): Promise<string[]> => {
  const { versions } = (await m.run(['status', id])).json, found: string[] = [];
  for (const { version_id } of versions) found.push(await read(m, id, key, ['--version', version_id]));
  return found;
};
const strict = (m: Machine, on = {}): Promise<Answer> => m.run(['status', '--require-protected'], on);
const codes = (done: Answer): string[] => (done.json.notices ?? []).map((notice: { code: string }) => notice.code);
/** A second machine with everything that a backup holds. */
async function restored(file: string | Buffer, key: string): Promise<Machine> {
  const m = machine(), from = join(m.root, 'saved.age');
  writeFileSync(from, typeof file === 'string' ? readFileSync(file) : file);
  const all = ['restore', from, '--recovery-key-stdin'], plan = await m.run(all, piped(key)), done = await m.run([...all, '--apply', '--expect', plan.json.hash], piped(key));
  if (done.exit !== 0) throw new Error(done.out);
  return m;
}

describe('gbrain custody reload', () => {
  test('stores the new bytes of a file that changed, keeps the version before, and never touches the file', async () => {
    const { m, key } = await set('demo', 'the first value');
    expect((await m.run(['reload'])).json).toMatchObject({ ok: true, sealed: [], blocked: [], unusable: [] });
    renew(m, 'demo', 'the second value');
    const seen = (await m.run(['list'])).json.credentials[0], status = await m.run(['status']), doctor = await m.run(['doctor']);
    expect([seen.protected, codes(status), doctor.json.findings.some((item: { code: string }) => item.code === 'custody_native_changed')]).toEqual([false, expect.arrayContaining(['custody_native_changed']), true]);
    const before = tree(dirname(at(m, 'demo')));
    expect((await m.run(['reload'])).json).toMatchObject({ ok: true, sealed: ['demo'], blocked: [], unusable: [] });
    expect([tree(dirname(at(m, 'demo'))), await read(m, 'demo', key), await read(m, 'demo', key, ['--previous'])]).toEqual([before, 'the second value', 'the first value']);
    expect(codes(await m.run(['status']))).not.toContain('custody_native_changed');
    expect((await m.run(['reload'])).json.sealed).toEqual([]);
    expect(findLeaks(m.gbrain, [Buffer.from('the second value')])).toEqual([]);
    const names = m.state().never_readable.filter((row: { path: string | null }) => row.path?.endsWith('/keys/demo'));
    expect(names.length).toBe(2);
  });

  test('says nothing changed when only the time did, or when the file is gone', async () => {
    const { m, key } = await set('demo', 'the same value');
    renew(m, 'demo', 'the same value');
    expect([(await m.run(['reload'])).json.sealed, codes(await m.run(['status'])).includes('custody_native_changed')]).toEqual([[], false]);
    rmSync(at(m, 'demo'));
    expect([(await m.run(['reload'])).json.sealed, await read(m, 'demo', key)]).toEqual([[], 'the same value']);
  });

  test('with proven storage a file can change again and again, and each version is in a backup before it goes', async () => {
    const { m, key, store, on } = await proven('demo', 'value number 1');
    for (const number of [2, 3, 4, 5]) {
      renew(m, 'demo', `value number ${number}`);
      const stale = (await m.run(['list'], on)).json.credentials[0];
      expect([stale.backup, stale.protected, (await strict(m, on)).json.unprotected]).toEqual(['stale', false, [{ id: 'demo', reason: 'custody_native_changed' }]]);
      expect((await m.run(['reload'], on)).json).toMatchObject({ ok: true, sealed: ['demo'], blocked: [] });
      expect((await strict(m, on)).exit).toBe(0);
    }
    expect(await every(m, 'demo', key)).toEqual(['value number 5', 'value number 4']);
    const values = new Set<string>();
    for (const bundle of store.objects.values()) for (const value of await every(await restored(bundle, key), 'demo', key)) values.add(value);
    expect([...values].sort()).toEqual([1, 2, 3, 4, 5].map(number => `value number ${number}`));
  }, 120_000);

  test.each(['download', 'change', 'hide', 'upload'] as const)('never drops an older version when the storage fails (%s)', async fault => {
    const { m, key, store, on } = await proven('demo', 'value number 1');
    renew(m, 'demo', 'value number 2');
    expect((await m.run(['reload'], on)).exit).toBe(0);
    if (fault === 'upload') store.objects.clear();
    store.fault[fault] = true;
    renew(m, 'demo', 'value number 3');
    const done = await m.run(['reload'], on);
    expect(done.exit).not.toBe(0);
    expect(await every(m, 'demo', key)).toEqual(['value number 2', 'value number 1']);
    store.fault[fault] = false;
    expect((await m.run(['backup', '--to-storage'], on)).json).toMatchObject({ ok: true, sealed: ['demo'], blocked: [], all_protected: true });
    expect(await every(m, 'demo', key)).toEqual(['value number 3', 'value number 2']);
  }, 60_000);

  test('without storage the second change waits, every backup carries it, and the printed steps end with it stored', async () => {
    const { m, key } = await set('demo', 'value A');
    renew(m, 'demo', 'value B');
    expect((await m.run(['reload'])).exit).toBe(0);
    renew(m, 'demo', 'value C');
    const blocked = await m.run(['reload']);
    expect(blocked.json).toMatchObject({ ok: false, code: 'custody_unprotected_loss', reason: 'seal_blocked', changed: 'nothing', blocked: [{ id: 'demo', reason: 'older_version_unprotected' }] });
    expect([blocked.exit, (await m.run(['status'])).json.blocked, await every(m, 'demo', key)]).toEqual([3, ['demo'], ['value B', 'value A']]);
    const out = join(m.root, 'saved', 'one.age');
    const saved = await m.run(['backup', '--out', out]);
    expect(saved.json).toMatchObject({ ok: true, partial: false, omitted: [], blocked: ['demo'], entries: 3 });
    expect(codes(saved)).toContain('custody_seal_blocked');
    const second = await restored(out, key);
    expect(await every(second, 'demo', key)).toEqual(['value C', 'value B', 'value A']);
    const again = join(second.root, 'saved', 'two.age');
    expect((await second.run(['backup', '--out', again])).exit).toBe(0);
    expect(await every(await restored(again, key), 'demo', key)).toEqual(['value C', 'value B', 'value A']);
    const steps = /gbrain custody (remove demo --version cu_[0-9a-f]{16} --accept-loss)/.exec(blocked.json.fix)![1]!.split(' '), plan = await m.run(steps);
    expect((await m.run([...steps, '--apply', '--expect', plan.json.hash])).exit).toBe(0);
    expect((await m.run(['reload'])).json).toMatchObject({ ok: true, sealed: ['demo'] });
    expect(await every(m, 'demo', key)).toEqual(['value C', 'value B']);
  }, 60_000);

  test('a backup in storage that no trial restore has proved frees nothing, and the steps name the proof', async () => {
    const store = memoryStorage(), on = { target: store.target }, { m, key, keyFile } = await set('demo', 'value A', [], on);
    renew(m, 'demo', 'value B'); expect((await m.run(['reload'], on)).exit).toBe(0);
    renew(m, 'demo', 'value C');
    const blocked = await m.run(['reload'], on), calls = store.calls.filter(call => call.startsWith('upload')).length;
    expect([blocked.exit, blocked.json.fix.includes('recovery confirm'), await every(m, 'demo', key)]).toEqual([3, true, ['value B', 'value A']]);
    await m.run(['reload'], on);
    expect(store.calls.filter(call => call.startsWith('upload')).length).toBe(calls);
    rmSync(keyFile);
    expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), ...on })).json.restore_proven).toBe(true);
    expect((await m.run(['reload'], on)).json).toMatchObject({ ok: true, sealed: ['demo'] });
    expect(await every(m, 'demo', key)).toEqual(['value C', 'value B']);
  }, 60_000);

  test.skipIf(!hasSshKeygen)('a key that was cut short is never stored, and the good version stays in use', async () => {
    const m = machine(); __trustFoldersAboveForTest(m.root);
    const { key } = await m.init(), whole = sshKey(m.root, ['-t', 'ed25519']);
    await add(m, 'demo', whole, ['--type', 'ssh_private_key']);
    await add(m, 'other', 'a value of its own');
    renew(m, 'demo', whole.subarray(0, 200)); renew(m, 'other', 'its next value');
    const done = await m.run(['reload']);
    expect([done.exit, done.json]).toEqual([1, expect.objectContaining({ code: 'custody_descriptor_invalid', changed: 'partial', sealed: ['other'], unusable: [{ id: 'demo', reason: 'wrong_content', at: at(m, 'demo') }] })]);
    const saved = await m.run(['backup', '--out', join(m.root, 'saved', 'one.age')]);
    expect([saved.exit, saved.json]).toEqual([1, expect.objectContaining({ code: 'custody_backup_incomplete', omitted: [{ id: 'demo', version_id: null, reason: 'native_file_unusable' }] })]);
    expect(await every(m, 'demo', key)).toEqual([whole.toString('latin1')]);
    renew(m, 'demo', whole);
    expect((await m.run(['reload'])).exit).toBe(0);
  });

  test('a file that others can read, or that is never the same twice, is named and not stored', async () => {
    const { m, key } = await set('demo', 'the first value');
    renew(m, 'demo', 'the next value1'); chmodSync(at(m, 'demo'), 0o644);
    expect((await m.run(['reload'])).json).toMatchObject({ code: 'custody_descriptor_invalid', unusable: [{ id: 'demo', reason: 'unsafe_permissions' }] });
    chmodSync(at(m, 'demo'), 0o600);
    let count = 0;
    const writing = setInterval(() => writeFileSync(at(m, 'demo'), `the next value${++count % 10}`), 2);
    try { expect((await m.run(['reload'])).json).toMatchObject({ code: 'custody_descriptor_invalid', unusable: [{ id: 'demo', reason: 'still_changing' }] }); } finally { clearInterval(writing); }
    expect(await every(m, 'demo', key)).toEqual(['the first value']);
  });

  test('a file that changes while the backup is sent is sent again, or named as not in it', async () => {
    const { m, key, store, on } = await proven('demo', 'value A');
    let count = 0;
    const change = (again: boolean) => async (): Promise<void> => { renew(m, 'demo', `value ${++count}`); if (again) store.before = change(true); };
    store.before = change(false);
    const done = await m.run(['backup', '--to-storage'], on);
    expect([done.exit, done.json.all_protected, codes(done)]).toEqual([0, false, []]);
    expect(done.json.not_protected).toEqual([{ id: 'demo', reason: 'custody_native_changed' }]);
    const newest = store.objects.get(done.json.object)!, n = await restored(newest, key);
    expect(n.state().unverified.map((row: { size: number }) => row.size)).toHaveLength(2);

    store.before = change(true);
    const never = await m.run(['backup', '--to-storage'], on);
    expect([never.exit, never.json.code, never.json.all_protected]).toEqual([1, 'custody_backup_incomplete', false]);
    expect(never.json.omitted).toEqual([{ id: 'demo', version_id: null, reason: 'changed_during_backup' }]);
    store.before = undefined;
    // Three transfers for one request, also when the first of them only frees an older version.
    const sent = (): number => store.calls.filter(call => call.startsWith('upload')).length;
    renew(m, 'demo', 'first of two'); expect((await m.run(['reload'], on)).exit).toBe(0);
    renew(m, 'demo', 'second of two');
    const before = sent(); store.before = change(true);
    expect([(await m.run(['backup', '--to-storage'], on)).json.code, sent() - before]).toEqual(['custody_backup_incomplete', 3]);
    store.before = undefined;
    expect((await strict(m, on)).json.unprotected).toEqual([{ id: 'demo', reason: 'custody_native_changed' }]);
    expect((await m.run(['reload'], on)).exit).toBe(0);
    expect((await m.run(['backup', '--to-storage'], on)).json.all_protected).toBe(true);
  });

  test('one reload starts three transfers at most, also when an older version has to be backed up first', async () => {
    const { m, store, on } = await proven('demo', 'value A'), sent = (): number => store.calls.filter(call => call.startsWith('upload')).length;
    await m.run(['auto-backup', 'off']);
    for (const value of ['value B', 'value C']) { renew(m, 'demo', value); expect((await m.run(['reload'], on)).json.sealed).toEqual(['demo']); }
    await m.run(['auto-backup', 'on']); renew(m, 'demo', 'value D');
    const before = sent(); let others = 0;
    const another = async (): Promise<void> => { await m.run(['put', `other-${++others}`, '--type', 'secret_file', '--stdin'], { target: null, ...piped('x') }); store.before = another; };
    store.before = another;
    const done = await m.run(['reload'], on);
    expect([done.exit, done.json.sealed, codes(done), sent() - before]).toEqual([0, ['demo'], ['custody_backup_incomplete'], 3]);
  });

  test('a damaged encrypted copy is named, and neither replaced nor called stored', async () => {
    const { m } = await set('demo', 'value A'), sealed = join(m.creds, 'demo.yaml.age');
    await add(m, 'good', 'value A'); renew(m, 'demo', 'value B'); renew(m, 'good', 'value B');
    writeFileSync(sealed, 'damaged');
    const done = await m.run(['reload']), text = await m.text(['reload']);
    expect([done.exit, done.json.code, done.json.sealed, done.json.damaged]).toEqual([1, 'custody_entry_damaged', ['good'], ['demo']]);
    expect([text.exit, `${text.out}${text.err}`.includes('stored as it is'), readFileSync(sealed, 'utf8'), readFileSync(at(m, 'demo'), 'utf8')]).toEqual([1, false, 'damaged', 'value B']);
  });

  test('when the newest bytes would make a backup too large, they are left out and named', async () => {
    const { m } = await set('demo', 'value A');
    renew(m, 'demo', 'value B'); await m.run(['reload']);
    const plain = join(m.root, 'saved', 'one.age'); await m.run(['backup', '--out', plain]);
    renew(m, 'demo', 'C'.repeat(60_000));
    __setBundleLimitForTest(readFileSync(plain).length + 5_000);
    const done = await m.run(['backup', '--out', join(m.root, 'saved', 'two.age')]);
    expect([done.exit, done.json]).toEqual([1, expect.objectContaining({ code: 'custody_backup_incomplete', entries: 2, omitted: [{ id: 'demo', version_id: null, reason: 'newest_does_not_fit' }] })]);
  });

  test('without the machine key nothing counts as up to date', async () => {
    const { m, on } = await proven('demo', 'value A');
    expect((await strict(m, on)).exit).toBe(0);
    rmSync(m.keys, { recursive: true });
    expect((await strict(m, on)).json.unprotected).toEqual([{ id: 'demo', reason: 'custody_native_changed' }]);
  });

  test('a kill at every step leaves the old version or the new one, and the next command goes on', async () => {
    const child = join(import.meta.dir, 'helpers', 'custody-kill-child.ts');
    let step = 1;
    for (;; step++) {
      const { m, key } = await set('demo', 'the first value');
      renew(m, 'demo', 'the second value');
      const env = Object.fromEntries(Object.entries({ ...process.env, ...m.env }).filter((item): item is [string, string] => item[1] !== undefined));
      const done = spawnSync(process.execPath, [child, String(step), 'reload', '--json'], { env });
      const wasKilled = done.signal === 'SIGKILL';
      const next = await m.run(['reload']);
      expect([step, next.exit]).toEqual([step, 0]);
      expect([step, readFileSync(at(m, 'demo'), 'latin1'), await every(m, 'demo', key)]).toEqual([step, 'the second value', ['the second value', 'the first value']]);
      cleanMachines();
      if (!wasKilled) { expect(done.status).toBe(0); break; }
    }
    expect(step).toBeGreaterThan(5);
  }, 240_000);
});

describe('the maintenance pass', () => {
  const upkeep = (m: Machine, store: Store) => withEnv(m.env, () => custodyUpkeep(engine, async () => store.target));
  const uploads = (store: Store): number => store.calls.filter(call => call.startsWith('upload')).length;

  test('does nothing without a store, and stores a changed file as part of the phase', async () => {
    const empty = machine();
    expect(await withEnv(empty.env, () => custodyUpkeep(engine))).toEqual({});
    expect(existsSync(empty.gbrain)).toBe(false);
    const { m, key } = await set('demo', 'value A');
    renew(m, 'demo', 'value B');
    const facts = (): unknown => { const { ino, mode, mtimeNs, ctimeNs } = lstatSync(at(m, 'demo'), { bigint: true }); return [readFileSync(at(m, 'demo'), 'latin1'), ino, mode, mtimeNs, ctimeNs]; }, before = facts();
    const phase = await withEnv(m.env, () => runPhaseBookkeepingGc(engine, false));
    expect(phase.details).toMatchObject({ custody_sealed_count: 1 });
    expect([JSON.stringify(phase).includes('demo'), await every(m, 'demo', key)]).toEqual([false, ['value B', 'value A']]);
    expect(facts()).toEqual(before);
    renew(m, 'demo', 'value C');
    const trial = await withEnv(m.env, () => runPhaseBookkeepingGc(engine, true));
    expect([JSON.stringify(trial).includes('custody'), (await every(m, 'demo', key))[0]]).toEqual([false, 'value B']);
  });

  test('uploads what the storage lacks, once', async () => {
    const { m, store, on } = await proven('demo', 'value A'), before = uploads(store);
    expect([await upkeep(m, store), uploads(store)]).toEqual([{}, before]);
    for (const value of ['value B', 'value C', 'value D']) {
      renew(m, 'demo', value);
      expect(await upkeep(m, store)).toEqual({ custody_sealed_count: 1, custody_uploaded_count: 2 });
      expect((await strict(m, on)).exit).toBe(0);
    }
    expect([await upkeep(m, store), uploads(store)]).toEqual([{}, before + 3]);
  });

  test('uploads a token that renews itself at most once a day', async () => {
    const config = (token: string): string => `[synthetic]\ntype = drive\ntoken = ${token}\n`;
    const { m, store } = await proven('demo', config('one'), ['--type', 'rclone_config', '--remote', 'synthetic']), before = uploads(store);
    renew(m, 'demo', config('two'));
    expect([await upkeep(m, store), uploads(store)]).toEqual([{ custody_sealed_count: 1 }, before]);
    const record = join(m.custody, 'state.json'), state = m.state();
    for (const receipt of state.receipts) receipt.at = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    writeFileSync(record, JSON.stringify(state), { mode: 0o600 });
    expect([await upkeep(m, store), uploads(store)]).toEqual([{ custody_uploaded_count: 2 }, before + 1]);
  });

  test('renewals on the same day wait for the next one, and no version goes for it', async () => {
    const config = (token: string): string => `[synthetic]\ntype = drive\ntoken = ${token}\n`;
    const { m, key, store, on } = await proven('demo', config('one'), ['--type', 'rclone_config', '--remote', 'synthetic']), before = uploads(store);
    const answers = [];
    for (const token of ['two', 'three', 'four', 'five']) { renew(m, 'demo', config(token)); answers.push(await upkeep(m, store)); }
    expect([answers, uploads(store)]).toEqual([[{ custody_sealed_count: 1 }, { custody_sealed_count: 1 }, { custody_blocked_count: 1 }, { custody_blocked_count: 1 }], before]);
    expect(await every(m, 'demo', key)).toEqual([config('three'), config('two')]);
    // A day later one upload carries the newest token too and frees the way for it.
    const record = join(m.custody, 'state.json'), state = m.state();
    for (const receipt of state.receipts) receipt.at = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    writeFileSync(record, JSON.stringify(state), { mode: 0o600 });
    expect([await upkeep(m, store), uploads(store)]).toEqual([{ custody_sealed_count: 1, custody_uploaded_count: 3 }, before + 1]);
    expect(await every(m, 'demo', key)).toEqual([config('five'), config('three')]);
    // Another type never waits.
    await add(m, 'other', 'value A', [], on); renew(m, 'other', 'value B'); await upkeep(m, store);
    const soon = uploads(store); renew(m, 'other', 'value C');
    expect([await upkeep(m, store), uploads(store) - soon]).toEqual([{ custody_sealed_count: 1, custody_uploaded_count: expect.any(Number) }, 1]);
  });

  test('a file that is renewed during an automatic upload waits for the next pass, and the count says so', async () => {
    const { m, store, on } = await proven('demo', 'value A');
    store.fault.upload = true;
    for (const value of ['value B', 'value C']) { renew(m, 'demo', value); await upkeep(m, store); }
    store.fault.upload = false; renew(m, 'demo', 'value D');
    const before = uploads(store); store.before = async () => { renew(m, 'demo', 'value E'); };
    expect(await upkeep(m, store)).toMatchObject({ custody_uploaded_count: 3, custody_omitted_count: 1 });
    expect(uploads(store) - before).toBe(1);
    await upkeep(m, store);
    expect((await strict(m, on)).exit).toBe(0);
  });

  test('starts no upload once automatic backup is off, however late that was', async () => {
    const { m, store } = await proven('demo', 'value A'), before = uploads(store), off = async (): Promise<void> => { expect((await m.run(['auto-backup', 'off'])).exit).toBe(0); };
    renew(m, 'demo', 'value B');
    expect(await withEnv(m.env, () => custodyUpkeep(engine, async () => { await off(); return store.target; }))).toEqual({ custody_sealed_count: 1 });
    expect(uploads(store)).toBe(before);
    // The one that would free an older version, and the ones after a change.
    for (const [value, count] of [['value C', { custody_sealed_count: 1 }], ['value D', { custody_blocked_count: 1 }]] as const) {
      await m.run(['auto-backup', 'on']); renew(m, 'demo', value);
      expect(await withEnv(m.env, () => custodyUpkeep(engine, async () => { await off(); return store.target; }))).toEqual({ ...count });
    }
    expect(uploads(store)).toBe(before);
    // An upload that is under way ends. The second one, for what changed meanwhile, doesn't start.
    await m.run(['auto-backup', 'on']);
    store.before = async () => { await add(m, 'meanwhile', 'value'); await off(); };
    expect((await m.run(['put', 'more', '--type', 'secret_file', '--stdin'], { ...piped('value'), target: store.target })).exit).toBe(0);
    expect(uploads(store)).toBe(before + 1);
    // The owner's own request still works.
    expect((await m.run(['backup', '--to-storage'], { target: store.target })).exit).toBe(0);
    expect(uploads(store)).toBeGreaterThan(before + 1);
  });

  test('uploads nothing while automatic backup is off, and names a failure without stopping the phase', async () => {
    const { m, store } = await proven('demo', 'value A'), before = uploads(store);
    await m.run(['auto-backup', 'off']); renew(m, 'demo', 'value B');
    expect([await upkeep(m, store), uploads(store)]).toEqual([{ custody_sealed_count: 1 }, before]);
    await m.run(['auto-backup', 'on']); store.fault.upload = true;
    expect(await upkeep(m, store)).toEqual({ custody_error: 'custody_backup_unverified' });
    writeFileSync(join(m.custody, 'state.json'), 'damaged', { mode: 0o600 });
    const phase = await withEnv(m.env, () => runPhaseBookkeepingGc(engine, false));
    expect([phase.status, phase.details.custody_error]).toEqual(['warn', 'custody_state_unusable']);
    // The same without any record, while encrypted files are still there.
    rmSync(join(m.custody, 'state.json'));
    const without = await withEnv(m.env, () => runPhaseBookkeepingGc(engine, false));
    expect([without.status, without.details.custody_error]).toEqual(['warn', 'custody_state_unusable']);
  });
});
