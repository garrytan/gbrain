/** Ways in which a command that looks successful could lose a key, upload what must stay here, or call a backup complete that is not. */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CustodyDeps } from '../src/commands/custody.ts';
import { describeStorage, listStorage, whereIs } from '../src/core/custody/bundle.ts';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';
import { readInputFile } from '../src/core/custody/entries.ts';
import { configuredDestination, configuredTarget } from '../src/core/custody/places.ts';
import { acquireNativeLockSync } from '../src/core/persistence/native-lock.ts';
import type { StorageBackend } from '../src/core/storage.ts';
import { S3Storage } from '../src/core/storage/s3.ts';
import { SupabaseStorage } from '../src/core/storage/supabase.ts';
import { bundleOf, cleanMachines, hasSshKeygen, machine, memoryStorage, owner, piped, sshKey, tree, type Answer, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

const folders: string[] = [];
afterEach(() => { __setChangeStepForTest(null); cleanMachines(); for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

const put = (m: Machine, id: string, value: string, more: string[] = []): Promise<Answer> => m.run(['put', id, '--type', 'secret_file', '--stdin', ...more], piped(value));
const backup = (m: Machine, name = 'b.age', deps?: CustodyDeps): Promise<Answer> => m.run(['backup', '--out', join(m.root, 'o', name)], deps);
const strict = (m: Machine, deps?: CustodyDeps): Promise<Answer> => m.run(['status', '--require-protected'], deps);
async function restore(m: Machine, args: string[], key: string): Promise<Answer> {
  const all = ['restore', ...args, '--recovery-key-stdin'], plan = await m.run(all, piped(key));
  return plan.exit === 0 ? m.run([...all, '--apply', '--expect', plan.json.hash], piped(key)) : plan;
}
async function accept(m: Machine, args: string[], deps: CustodyDeps = owner): Promise<Answer> {
  const plan = await m.run(['accept', ...args], deps);
  return plan.exit === 0 ? m.run(['accept', ...args, '--apply', '--expect', plan.json.hash], deps) : plan;
}

describe('get --replace', () => {
  test('never replaces a file that holds a key, wherever it is and whichever copy was given', async () => {
    const m = machine(), other = machine(); const { key, keyFile } = await m.init(), { keyFile: foreign } = await other.init();
    await put(m, 'one', 'a synthetic value');
    const moved = join(m.root, 'usb', 'recovery.key'), copy = join(m.root, 'copy.key'), noted = join(m.root, 'noted.txt'), machineKey = join(m.keys, readdirSync(m.keys)[0]!);
    mkdirSync(join(m.root, 'usb')); renameSync(keyFile, moved); copyFileSync(moved, copy);
    writeFileSync(noted, `my gbrain key, keep this\r\n  ${key.toLowerCase()}  \r\n`, { mode: 0o644 });
    for (const [given, out] of [[copy, moved], [moved, moved], [copy, noted], [copy, machineKey], [copy, foreign]] as const) {
      const before = readFileSync(out);
      const done = await m.run(['get', 'one', '--replace', '--out', out, '--recovery-key-file', given]);
      expect([out, done.exit, done.json.code, done.json.rule, readFileSync(out).equals(before)]).toEqual([out, 2, 'custody_destination_unsafe', 'key_file', true]);
    }
    const typed = await m.run(['get', 'one', '--replace', '--out', moved, '--recovery-key-stdin'], piped(key));
    expect([typed.json.code, readFileSync(moved, 'latin1').trim()]).toEqual(['custody_destination_unsafe', key]);
    const plain = join(m.root, 'plain'); writeFileSync(plain, 'an older value', { mode: 0o600 });
    expect((await m.run(['get', 'one', '--replace', '--out', plain, '--recovery-key-file', copy])).exit).toBe(0);
    expect(readFileSync(plain, 'latin1')).toBe('a synthetic value');
  });

  test('finds a key of any program anywhere in a file, and refuses one that is too large to search', async () => {
    const m = machine(); const { key } = await m.init(); await put(m, 'one', 'one');
    const note = join(m.root, 'note'), block = 1024 * 1024, foreign = `AGE-SECRET-KEY-1${'Q'.repeat(58)}`;
    for (const [name, bytes] of [
      ['behind a word', Buffer.from(`recovery: ${key}`)], ['far down', Buffer.from(`${'text\n'.repeat(40_000)}${key}\n`)], ['another program', Buffer.from(`x="${foreign.toLowerCase()}"`)],
      ['between two reads', Buffer.concat([Buffer.alloc(block - 9, 'x'), Buffer.from(key)])], ['two bytes per character', Buffer.from(`\ufeffkey ${key}`, 'utf16le')],
    ] as const) {
      writeFileSync(note, bytes, { mode: 0o600 });
      const done = await m.run(['get', 'one', '--replace', '--out', note, '--recovery-key-stdin'], piped(key));
      expect([name, done.json.code, done.json.rule, readFileSync(note).equals(bytes)]).toEqual([name, 'custody_destination_unsafe', 'key_file', true]);
    }
    writeFileSync(note, 'x'); truncateSync(note, 64 * block + 1);
    expect((await m.run(['get', 'one', '--replace', '--out', note, '--recovery-key-stdin'], piped(key))).json.rule).toBe('key_file');
    truncateSync(note, 64 * block);
    expect((await m.run(['get', 'one', '--replace', '--out', note, '--recovery-key-stdin'], piped(key))).exit).toBe(0);
  });

  test.skipIf(process.getuid?.() === 0)('refuses a file that it cannot read, because that may be a key', async () => {
    const m = machine(); const { key } = await m.init(); await put(m, 'one', 'one');
    const closed = join(m.root, 'closed'); writeFileSync(closed, 'unknown', { mode: 0o200 });
    expect((await m.run(['get', 'one', '--replace', '--out', closed, '--recovery-key-stdin'], piped(key))).json).toMatchObject({ code: 'custody_destination_unsafe', rule: 'key_file' });
    chmodSync(closed, 0o600); expect(readFileSync(closed, 'latin1')).toBe('unknown');
  });
});

test('a store that was moved aside is deleted only when nothing in it changed since the preview', async () => {
  const m = machine(); const { key } = await m.init(); await put(m, 'one', 'one');
  const { previous_folder: folder } = (await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key))).json;
  const args = ['remove', '--old-set', folder.split('/').at(-1), '--accept-loss'], late = join(folder, 'creds', 'two.yaml.age'), note = join(folder, 'versions', 'note');
  for (const change of [() => writeFileSync(late, 'the only copy'), () => writeFileSync(late, 'the only COPY'), () => writeFileSync(note, ''), () => mkdirSync(join(folder, 'more'))]) {
    const { hash } = (await m.run(args)).json;
    change();
    const done = await m.run([...args, '--apply', '--expect', hash]);
    expect([done.json.code, readFileSync(late, 'latin1').length]).toEqual(['custody_preview_changed', 13]);
  }
  expect((await m.run([...args, '--apply', '--expect', (await m.run(args)).json.hash])).exit).toBe(0);
  expect(existsSync(folder)).toBe(false);
});

test('backup --out refuses every folder of the store before it writes anything', async () => {
  const m = machine(); await m.init(); await put(m, 'one', 'one');
  const before = tree(m.root);
  for (const folder of [join(m.custody, 'staged'), m.custody, join(m.custody, 'versions'), m.creds, m.gbrain, join(m.gbrain, 'new', 'deeper')]) {
    const done = await m.run(['backup', '--out', join(folder, 'b.age')]);
    expect([folder, done.exit, done.json.code, done.json.rule]).toEqual([folder, 2, 'custody_destination_unsafe', 'gbrain_folder']);
  }
  expect(tree(m.root)).toBe(before);
  // Only gbrain's own names are cleaned up there.
  const mine = join(m.custody, 'staged', 'mine'); mkdirSync(join(m.custody, 'staged'), { recursive: true }); writeFileSync(mine, 'mine');
  await put(m, 'two', 'two');
  expect(readFileSync(mine, 'latin1')).toBe('mine');
});

test('an encrypted file that no record names makes the backup partial and fails the strict check until it is moved', async () => {
  const m = machine(); const { key, keyFile } = await m.init(); rmSync(keyFile);
  const store = memoryStorage(), on = { target: store.target };
  await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], { ...piped('one'), ...on });
  expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), ...on })).json.restore_proven).toBe(true);
  expect([(await backup(m, '0.age', on)).exit, (await strict(m, on)).exit]).toEqual([0, 0]);
  const known = join(m.creds, 'one.yaml.age');
  for (const [path, id, sealed] of [[join(m.creds, 'two.yaml.age'), 'two', 'two'], [join(m.custody, 'versions', 'cu_00000000000000aa.age'), 'cu_00000000000000aa', 'cu_00000000000000aa'], [join(m.creds, 'My Key.yaml.age'), 'My Key', 'unnamed-file']] as const) {
    writeFileSync(path, 'sealed by someone', { mode: 0o600 });
    const done = await backup(m, `${sealed}.age`, on), check = await strict(m, on);
    expect([done.exit, done.json.code, done.json.partial, done.json.omitted, done.json.not_protected]).toEqual([1, 'custody_backup_incomplete', true, [{ id: sealed, version_id: null, reason: 'unknown_copy' }], [{ id, reason: 'custody_unknown_copy' }]]);
    expect([check.exit, check.json.unprotected]).toEqual([1, [{ id, reason: 'custody_unknown_copy' }]]);
    expect((await m.run(['doctor'], on)).json.findings).toContainEqual(expect.objectContaining({ code: 'custody_unknown_copy', id, path }));
    expect((await m.run(['status'], on)).json.unprotected).toBe(1);
    const next = machine(), restored = await restore(next, [join(m.root, 'o', `${sealed}.age`)], key);
    expect([restored.exit, restored.json.code, restored.json.reason]).toEqual([1, 'custody_restore_partial', 'source_incomplete']);
    expect(readFileSync(path, 'latin1')).toBe('sealed by someone'); rmSync(path);
    expect([(await backup(m, `${sealed}-2.age`, on)).exit, (await strict(m, on)).exit]).toEqual([0, 0]);
  }
  copyFileSync(known, join(m.custody, 'versions', 'cu_00000000000000bb.age'));
  expect((await backup(m, 'same.age', on)).exit).toBe(0);
});

describe('storage on this machine never counts as off the machine', () => {
  test('whatever else the settings hold, and under another name', async () => {
    const remote = (more: object): boolean => describeStorage({ backend: 's3', bucket: 'b', ...more }).remote;
    expect([remote({ endpoint: 'http://127.0.0.1:9000', projectUrl: 'https://left.example' }), remote({ endpoint: 'https://s3.example', projectUrl: 'http://localhost' })]).toEqual([false, true]);
    expect(describeStorage({ backend: 'supabase', bucket: 'b', projectUrl: 'http://localhost:54321', endpoint: 'https://s3.example' }).remote).toBe(false);
    const looked: string[] = [], answers = (...found: string[]) => async (name: string) => { looked.push(name); return found.map(address => ({ address })); };
    const at = { backend: 's3', bucket: 'b', endpoint: 'https://minio.example:9000' };
    for (const [found, here] of [[['203.0.113.7'], false], [['127.0.0.1'], true], [['203.0.113.7', '::1'], true], [['::ffff:127.0.0.1'], true], [['::1%lo'], true]] as const) expect([found, await whereIs(at, answers(...found))]).toEqual([found, here ? 'here' : 'away']);
    expect(new Set(looked)).toEqual(new Set(['minio.example']));
    const none = { HTTPS_PROXY: undefined, https_proxy: undefined, HTTP_PROXY: undefined, http_proxy: undefined, ALL_PROXY: undefined, all_proxy: undefined };
    const lost = (more: object): Promise<string> => withEnv({ ...none, ...more }, () => whereIs(at, async () => { throw new Error('no such name'); }));
    expect([await lost({}), await lost({ HTTPS_PROXY: '' }), await lost({ https_proxy: 'http://proxy.example:3128' })]).toEqual(['unknown', 'unknown', 'proxy']);
  });

  const settings = async <T>(m: Machine, storage: object, more: Record<string, string | undefined>, ask: () => Promise<T>): Promise<T> => {
    mkdirSync(m.gbrain, { recursive: true });
    writeFileSync(join(m.gbrain, 'config.json'), JSON.stringify({ engine: 'pglite', storage: { backend: 's3', bucket: 'bucket', region: 'us-east-1', accessKeyId: 'synthetic', secretAccessKey: 'synthetic', ...storage } }));
    const none = Object.fromEntries(['AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3', 'AWS_PROFILE', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'].map(name => [name, undefined]));
    return withEnv({ ...m.env, ...none, ...more }, ask);
  };

  test('also when only the environment or an AWS profile names the address', async () => {
    const m = machine(), aws = join(m.root, 'aws-config');
    writeFileSync(aws, '[default]\nregion = us-east-1\n[profile here]\nendpoint_url = http://127.0.0.1:9000\n[profile split]\nservices = mine\n[services mine]\ns3 =\n  endpoint_url = http://localhost:9001\n');
    for (const [more, destination] of [
      [{ AWS_ENDPOINT_URL_S3: 'http://127.0.0.1:9000' }, 's3:127.0.0.1:9000/bucket'], [{ AWS_ENDPOINT_URL: 'http://localhost:9000' }, 's3:bucket.localhost:9000/bucket'],
      [{ AWS_CONFIG_FILE: aws, AWS_PROFILE: 'here' }, 's3:127.0.0.1:9000/bucket'], [{ AWS_CONFIG_FILE: aws, AWS_PROFILE: 'split' }, 's3:bucket.localhost:9001/bucket'],
    ] as const) {
      expect([more, await settings(m, {}, more, configuredTarget)]).toMatchObject([more, { remote: false, destination }]);
      expect(await settings(m, {}, more, configuredDestination)).toEqual({ destination: null, note: null });
      expect(await settings(m, { endpoint: 'https://192.0.2.10' }, more, configuredTarget)).toMatchObject({ remote: true, destination: 's3:192.0.2.10/bucket' });
      expect(await settings(m, { endpoint: 'https://192.0.2.10' }, more, configuredDestination)).toEqual({ destination: 's3:192.0.2.10/bucket', note: null });
    }
    // The name that gets the request has the bucket in front, so that one is looked up.
    expect(await settings(m, {}, { AWS_ENDPOINT_URL: 'http://store.invalid:9000' }, configuredTarget)).toMatchObject({ remote: false, destination: 's3:bucket.store.invalid:9000/bucket' });
    expect(await settings(m, {}, {}, configuredDestination)).toMatchObject({ destination: 's3:bucket.s3.us-east-1.amazonaws.com/bucket' });
  });

  test('a name that cannot be looked up does not count either, unless a proxy looks it up, and the answer says so', async () => {
    const m = machine(), at = { endpoint: 'https://storage.invalid' };
    const lost = await settings(m, at, {}, configuredTarget), proxied = await settings(m, at, { HTTPS_PROXY: 'http://192.0.2.1:3128' }, configuredTarget);
    expect([lost!.remote, lost!.note!.includes('does not count'), proxied!.remote, proxied!.note!.includes('a proxy is set')]).toEqual([false, true, true, true]);
    await m.init(); await put(m, 'one', 'one');
    const looks = async (command: string[], more: Record<string, string> = {}): Promise<Answer[]> => settings(m, at, more, async () => { const asked = { target: undefined }; return [await m.run(command, asked), await m.text(command, asked)]; });
    for (const command of [['list'], ['status'], ['status', 'one'], ['doctor']]) for (const [index, answer] of (await looks(command)).entries()) expect([command, index, (index ? answer.out : JSON.stringify(answer.json)).includes('could not look up just now')]).toEqual([command, index, true]);
    expect((await looks(['status', '--require-protected']))[0]!.exit).toBe(1);
    for (const { remote, note } of [lost!, proxied!]) {
      const { target } = memoryStorage({ remote }), done = await m.run(['backup'], { target: { ...target, note } });
      expect([done.exit, done.json.state, done.json.note]).toEqual([0, remote ? 'uploaded' : 'exported', note]);
      expect((await m.text(['backup'], { target: { ...target, note } })).out).toContain(note!);
    }
  });

  test('a backup stops counting when its storage moves onto this machine, although its name and content stay', async () => {
    const m = machine(); const { key, keyFile } = await m.init(); rmSync(keyFile);
    const { target } = memoryStorage(), away = { target }, here = { target: { ...target, remote: false } };
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], { ...piped('one'), ...away });
    await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), ...away });
    expect([(await strict(m, away)).exit, (await m.run(['status'], away)).json.unprotected, (await m.run(['remove', 'one'], away)).exit]).toEqual([0, 0, 0]);
    expect([(await strict(m, here)).exit, (await m.run(['status'], here)).json.unprotected, (await m.run(['list'], here)).json.credentials[0].protected]).toEqual([1, 1, false]);
    const { hash } = (await m.run(['remove', 'one'], away)).json;
    expect((await m.run(['remove', 'one', '--apply', '--expect', hash], here)).exit).not.toBe(0);
    expect(existsSync(join(m.creds, 'one.yaml.age'))).toBe(true);
  });
});

describe('encrypted files that a stopped command had not put in place', () => {
  /** A copy of the gbrain folder, made file by file while a command ran: its record is older than its other files. */
  const copyAt = (m: Machine, copy: Machine, wanted: string): void => __setChangeStepForTest(step => { if (step === wanted) { __setChangeStepForTest(null); cpSync(m.gbrain, copy.gbrain, { recursive: true }); } });
  const sealedIn = (folder: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.age')).map(name => join(folder, name));

  test('stay in a copied store, count as not backed up, and come back with a restore', async () => {
    const m = machine(), copy = machine(); const { key, keyFile } = await m.init(); rmSync(keyFile); await put(m, 'one', 'one');
    const store = memoryStorage(), on = { target: store.target };
    copyAt(m, copy, 'commit'); await put(m, 'two', 'the only copy'); rmSync(m.gbrain, { recursive: true });
    const [folder] = readdirSync(copy.creds).filter(name => name.startsWith('.staged-')).map(name => join(copy.creds, name)), before = sealedIn(folder!).map(path => readFileSync(path));
    expect(before.length).toBe(1);
    for (const args of [['auto-backup', 'off'], ['backup'], ['put', 'three', '--type', 'secret_file', '--stdin'], ['remove', '--leftover-notices']]) await copy.run(args, { ...piped('three'), ...on });
    await copy.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), ...on });
    expect(sealedIn(folder!).map(path => readFileSync(path))).toEqual(before);
    const done = await copy.run(['backup'], on);
    expect([done.exit, done.json.code, done.json.omitted]).toEqual([1, 'custody_backup_incomplete', [{ id: 'unnamed-file', version_id: null, reason: 'unknown_copy' }]]);
    expect([(await strict(copy, on)).exit, (await copy.run(['status'], on)).json.leftovers]).toEqual([1, [{ kind: 'encrypted_files', path: folder, keep: null }]]);
    expect((await copy.text(['status'], on)).out).toContain(`rm -r -- ${folder}`);
    const saved = join(copy.root, 'saved'); cpSync(copy.gbrain, saved, { recursive: true });
    await restore(copy, [saved], key);
    expect([existsSync(folder!), (await copy.run(['status'], on)).json.leftovers]).toEqual([false, []]);
    const [found] = copy.state().unverified.filter((record: any) => record.id === 'two'), out = join(copy.root, 'two');
    await copy.run(['get', 'two', '--version', found.version_id, '--recovery-key-stdin', '--out', out], piped(key));
    expect(readFileSync(out, 'latin1')).toBe('the only copy');
  });

  test('stay when they are sealed to a new recovery key that the store in the copy does not have yet', async () => {
    const m = machine(), copy = machine(); await m.init(); await put(m, 'one', 'the only copy');
    const next = join(m.root, 'next.key'), machineKey = m.state().machine_key.path;
    copyAt(m, copy, 'commit'); expect((await m.run(['recovery', 'rotate', '--recovery-out', next], owner)).exit).toBe(0);
    const key = readFileSync(next, 'utf8').trim(), start = ['init', '--start-over', '--use-existing', '--recovery-key-stdin', '--machine-key', join(copy.root, 'new.key')];
    rmSync(m.gbrain, { recursive: true }); rmSync(machineKey);
    await copy.run(['auto-backup', 'off']);
    const { previous_folder: folder } = (await copy.run(start, piped(key))).json;
    await restore(copy, [folder], key);
    const [found] = copy.state().unverified, out = join(copy.root, 'one');
    await copy.run(['get', 'one', '--version', found.version_id, '--recovery-key-stdin', '--out', out], piped(key));
    expect(readFileSync(out, 'latin1')).toBe('the only copy');
  });

  test('fail the strict check also when the copy has no lock file, or another command holds it', async () => {
    const m = machine(), copy = machine(); await m.init();
    copyAt(m, copy, 'commit'); await put(m, 'two', 'the only copy');
    const lock = join(copy.gbrain, 'custody.lock'); rmSync(lock, { force: true });
    const done = await strict(copy);
    expect([done.exit, done.json.leftovers.map((item: any) => item.kind), existsSync(lock)]).toEqual([1, ['encrypted_files'], false]);
    expect((await copy.run(['status'])).json.leftovers.length).toBe(1);
    const empty = machine(); await empty.init(); expect((await strict(empty)).exit).toBe(0);
    const held = acquireNativeLockSync(join(empty.gbrain, 'custody.lock'), { timeoutMs: 0 });
    try { expect((await strict(empty)).json).toMatchObject({ code: 'custody_not_protected', reason: 'changed_during_check' }); } finally { held!.release(); }
  }, 30_000);

  test('fail the strict check also when the command that it waited for saves something meanwhile', async () => {
    const m = machine(); await m.init(); await m.run(['auto-backup', 'off']); expect((await strict(m)).exit).toBe(0);
    const env = { ...process.env, ...m.env } as Record<string, string>, state = (): string => String(spawnSync('ps', ['-o', 'state=', '-p', String(put.pid)]).stdout).trim();
    const put = spawn(process.execPath, [join(import.meta.dir, 'helpers', 'custody-stop-child.ts'), 'SIGSTOP', 'commit$', 'put', 'one', '--type', 'secret_file', '--stdin'], { env, stdio: ['pipe', 'ignore', 'ignore'] });
    const ended = new Promise<number | null>(resolve => put.on('exit', resolve)); put.stdin.end('the only copy');
    for (const until = Date.now() + 20_000; !state().startsWith('T') && Date.now() < until;) await Bun.sleep(20);
    expect([state()[0], m.state().credentials.length]).toEqual(['T', 0]);
    spawn('sh', ['-c', `sleep 1; kill -CONT ${put.pid}`], { stdio: 'ignore' });
    const { exit, json } = await strict(m);
    expect([exit, json.reason, await ended, m.state().credentials.length]).toEqual([1, 'changed_during_check', 0, 1]);
    expect((await strict(m)).exit).toBe(1);
  }, 60_000);

  test('go when the store has the same version undamaged, and never take a file of someone else with them', async () => {
    const m = machine(); await m.init(); await put(m, 'one', 'one');
    const current = join(m.creds, 'one.yaml.age'), bytes = readFileSync(current), { version_id: version } = m.state().credentials[0].current;
    const stage = (name: string, value: Uint8Array | string): string => { const folder = join(m.creds, '.staged-00000000000000aa'); mkdirSync(folder, { recursive: true, mode: 0o700 }); writeFileSync(join(folder, name), value, { mode: 0o600 }); return folder; };
    const write = (): Promise<Answer> => m.run(['auto-backup', 'off']);
    const spent = stage(`0-${version}.age`, bytes); stage('1.age', ''); await write(); expect(existsSync(spent)).toBe(false);
    for (const name of ['notes.txt', '0.age', `x${version}.age`]) { const folder = stage(name, 'mine'); await write(); expect([name, readFileSync(join(folder, name), 'latin1')]).toEqual([name, 'mine']); rmSync(folder, { recursive: true }); }
    const folder = stage(`0-${version}.age`, bytes); writeFileSync(current, 'damaged'); await write();
    expect(readFileSync(join(folder, `0-${version}.age`)).equals(bytes)).toBe(true);
  });

  test('stay with their key when the copy has no store yet, also after another one was made there', async () => {
    const a = machine(), m = machine(), copy = machine(); const { key } = await a.init(); await put(a, 'one', 'the only copy');
    const { bundle_sha256: hash } = (await backup(a)).json, file = join(a.root, 'o', 'b.age');
    copyAt(m, copy, 'new_ready'); expect((await restore(m, [file, '--bundle-sha256', hash], key)).exit).toBe(0);
    const machineKey = m.state().machine_key.path; rmSync(m.gbrain, { recursive: true });
    const folder = join(copy.gbrain, readdirSync(copy.gbrain).find(name => name.startsWith('custody.new-'))!), before = sealedIn(folder).map(path => readFileSync(path));
    expect(before.length).toBe(1);
    const named = [{ kind: 'encrypted_files', path: folder, keep: null }, { kind: 'machine_key', path: machineKey, keep: 'needed' }];
    const left = async (): Promise<unknown> => (await copy.run(['status'])).json.leftovers.filter((item: any) => item.kind !== 'restore');
    expect(await left()).toEqual(named);
    await copy.init(); await put(copy, 'two', 'two');
    expect([sealedIn(folder).map(path => readFileSync(path)), await left()]).toEqual([before, named]);
    await restore(copy, [file, '--bundle-sha256', hash], key);
    expect(existsSync(folder)).toBe(false);
  });
});

test('a waiting copy with the name or the file of one that stays here is not uploaded either', async () => {
  const m = machine(); const { key } = await m.init();
  const from = async (id: string, bundle: string, version: string, more: object): Promise<void> => {
    const file = join(m.root, `${bundle}.age`);
    writeFileSync(file, (await bundleOf(key, [{ id, value: `value ${version}`, version, ...more }], { bundle_id: bundle })).bytes);
    expect((await restore(m, [file], key)).exit).toBe(0);
  };
  await from('here', 'cb_00000000000000d1', 'cu_0000000000000001', { path: '~/token', backup: false });
  await from('here', 'cb_00000000000000d2', 'cu_0000000000000002', {});
  await from('there', 'cb_00000000000000d3', 'cu_0000000000000003', { path: '~/token' });
  await from('free', 'cb_00000000000000d4', 'cu_0000000000000004', { path: '~/other' });
  expect((await backup(m, '1.age')).json).toMatchObject({ entries: 3, excluded: [{ id: 'here' }] });
  expect((await accept(m, ['here', '--version', 'cu_0000000000000001', '--owner-checked'])).exit).toBe(0);
  const done = await backup(m, '2.age');
  expect([done.exit, done.json.entries, done.json.excluded.map((item: any) => [item.version_id, item.reason])]).toEqual([0, 1, ['1', '2', '3'].map(at => [`cu_000000000000000${at}`, 'backup_false'])]);
  const next = machine(); await restore(next, [join(m.root, 'o', '2.age')], key);
  expect((await next.run(['list'])).json.credentials.map((row: any) => row.id)).toEqual(['free']);
});

describe('a note about a stopped command that cannot be read', () => {
  const notes = (m: Machine): string => join(m.gbrain, 'custody-unfinished');
  test('is named and fails the strict check, with and without a store', async () => {
    for (const store of [true, false]) for (const text of ['not a record', '[]', 'null', '{"other":1}', '{"restore":5}', '{"restore":"cb_00000000000000aa",}']) {
      const m = machine(); if (store) await m.init();
      mkdirSync(notes(m), { recursive: true, mode: 0o700 }); const path = join(notes(m), 'aa.json'); writeFileSync(path, text, { mode: 0o600 });
      const status = await m.run(['status']), check = await strict(m);
      expect([text, status.json.leftovers, check.exit, check.json.leftovers]).toEqual([text, [{ kind: 'record', path, keep: 'unreadable' }], 1, [{ kind: 'record', path, keep: 'unreadable' }]]);
      expect((await m.text(['status'])).err + (await m.text(['doctor'])).out).toContain(path);
      expect((await m.run(['remove', '--leftover-notices'])).exit).toBe(2);
      expect(readFileSync(path, 'latin1')).toBe(text);
    }
  });

  test.skipIf(process.getuid?.() === 0)('counts too when the disk or its permissions keep gbrain from reading it', async () => {
    const m = machine(); await m.init();
    mkdirSync(notes(m), { recursive: true, mode: 0o700 }); const path = join(notes(m), 'aa.json'); writeFileSync(path, '{"restore":"cb_00000000000000aa"}', { mode: 0o000 });
    expect((await m.run(['status'])).json.leftovers).toEqual([{ kind: 'record', path, keep: 'unreadable' }]);
    chmodSync(notes(m), 0o000);
    try { expect((await m.run(['status'])).json.leftovers).toEqual([{ kind: 'record', path: notes(m), keep: 'unreadable' }]); } finally { chmodSync(notes(m), 0o700); }
    chmodSync(path, 0o600);
    expect((await m.run(['status'])).json.leftovers).toMatchObject([{ kind: 'restore', keep: 'unfinished' }]);
  });

  test('is not made up from one that was cut off before its command did anything', async () => {
    const m = machine(); await m.init(); mkdirSync(notes(m), { recursive: true, mode: 0o700 });
    const whole = '{"restore":"cb_00000000000000aa"}';
    for (let size = 0; size < whole.length; size++) { writeFileSync(join(notes(m), 'aa.json'), whole.slice(0, size)); expect([size, (await m.run(['status'])).json.leftovers]).toEqual([size, []]); }
  });
});

test('on a disk that can only replace, a second backup never replaces the first, also right after the look at its path', async () => {
  const m = machine(); await m.init(); await put(m, 'one', 'one');
  const out = join(m.root, 'o', 'b.age'), env = { ...process.env, ...m.env } as Record<string, string>;
  const run = spawnSync('bun', [join(import.meta.dir, 'helpers', 'custody-overtaken-child.ts'), 'backup', '--json', '--out', out], { env, encoding: 'utf8' });
  const { first, second } = JSON.parse(run.stdout.trim().split('\n').at(-1)!), answers = [first, second].map(done => ({ exit: done.exit, ...JSON.parse(done.said) }));
  const good = answers.filter(done => done.exit === 0);
  expect([good.length, new Bun.CryptoHasher('sha256').update(readFileSync(out)).digest('hex')]).toEqual([1, good[0]!.bundle_sha256]);
  expect(['custody_destination_exists', 'custody_lock_busy']).toContain(answers.find(done => done.exit !== 0)!.code);
  expect(readdirSync(join(m.root, 'o'))).toEqual(['b.age']);
}, 60_000);

describe('listing the storage', () => {
  const page = (at: number): string => `gbrain-custody/other/${at}.age`;
  const endless = { s3: () => { const made = new S3Storage({ backend: 's3', bucket: 'b', region: 'auto', accessKeyId: 'synthetic', secretAccessKey: 'synthetic' } as never); let asked = 0; (made as any).client = { send: async () => (asked > 1000 ? { IsTruncated: false } : { Contents: [{ Key: page(++asked), Size: 1 }], IsTruncated: true, NextContinuationToken: `t${asked}` }) }; return { made, asked: () => asked }; },
    supabase: () => { let asked = 0; const made = new SupabaseStorage({ backend: 'supabase', bucket: 'b', projectUrl: 'https://stub.example', serviceRoleKey: 'synthetic' } as never, (async () => { asked++; return Response.json(asked > 1000 ? [] : [{ name: `more-${asked}`, id: null, metadata: null }]); }) as never); return { made, asked: () => asked }; } };
  for (const kind of ['s3', 'supabase'] as const) test(`stops after a fixed number of pages: ${kind}`, async () => {
    const { made, asked } = endless[kind]();
    await expect(listStorage({ storage: made as unknown as StorageBackend, destination: 's3:stub.example/b', remote: true })).rejects.toMatchObject({ custodyCode: 'custody_storage_error' });
    expect(asked()).toBe(100);
  });

  test('looks for a new backup only in its own folder', async () => {
    const m = machine(); const { recoveryId } = await m.init(); await put(m, 'one', 'one');
    const store = memoryStorage(), asked: string[] = [];
    (store.target.storage as any).listWithMeta = async (prefix: string) => { asked.push(prefix); return [...store.objects.keys()].filter(key => key.startsWith(`${prefix}/`)).map(key => ({ key })); };
    expect((await m.run(['backup', '--to-storage'], { target: store.target })).exit).toBe(0);
    expect(asked).toEqual([`gbrain-custody/${recoveryId}/${m.state().origin_id}`]);
  });
});

test('put stores the bytes of the file that it opened and checked, also when its name leads elsewhere for a moment', () => {
  const folder = mkdtempSync(join(tmpdir(), 'custody-input-')); folders.push(folder);
  const path = join(folder, 'input'), text = 'the bytes of the checked file';
  writeFileSync(path, text);
  expect(readInputFile(path, 'secret_file')).toMatchObject({ bytes: Buffer.from(text) });
  const source = readFileSync(join(import.meta.dir, '..', 'src/core/custody/entries.ts'), 'utf8'); // test-reads-source-ok[structural]: a swap between two system calls can't be timed from here
  const body = source.slice(source.indexOf('export function readInputFile'), source.indexOf('return refuse(\'The input file kept changing'));
  expect([body.includes('readSync(fd,'), body.includes('readFileSync')]).toEqual([true, false]);
});

test('an init that is refused leaves no gbrain home behind', async () => {
  for (const args of [['--recovery-out', 'taken'], ['--recovery-out', 'new.key', '--machine-key', 'taken'], ['--use-existing', '--recovery-key-stdin', '--machine-key', 'taken']]) {
    const m = machine(), helper = machine(); const { key } = await helper.init();
    writeFileSync(join(m.root, 'taken'), 'mine');
    const before = tree(m.root), done = await m.run(['init', ...args.map(arg => arg === 'taken' || arg === 'new.key' ? join(m.root, arg) : arg)], args.includes('--recovery-key-stdin') ? piped(key) : {});
    expect([args, done.exit, done.json.code, existsSync(m.gbrain), tree(m.root)]).toEqual([args, 2, 'custody_destination_exists', false, before]);
  }
});

describe('every type of restored credential', () => {
  const TYPES = ['ssh_private_key', 'rclone_config', 'secret_file', 'vault_ref', 'harness_grant'] as const;
  const idOf = (type: string): string => type.replaceAll('_', '-'), points = (type: string): boolean => type === 'vault_ref' || type === 'harness_grant';
  async function restored(): Promise<{ m: Machine; key: string; hash: string; values: Record<string, Buffer> }> {
    const m = machine(); const { key } = await m.init();
    const keys = mkdtempSync(join(tmpdir(), 'custody-types-')); folders.push(keys);
    const values: Record<string, Buffer> = { ssh_private_key: sshKey(keys, ['-t', 'ed25519']), rclone_config: Buffer.from('[synthetic]\ntype = local\n'), secret_file: Buffer.from('a synthetic value'), vault_ref: Buffer.alloc(0), harness_grant: Buffer.alloc(0) };
    const file = join(m.root, 'all.age');
    writeFileSync(file, (await bundleOf(key, TYPES.map((type, at) => ({ id: idOf(type), type, value: values[type]!, version: `cu_000000000000000${at}` })))).bytes);
    const hash = new Bun.CryptoHasher('sha256').update(readFileSync(file)).digest('hex');
    expect((await restore(m, [file, '--bundle-sha256', hash], key)).json.restored.length).toBe(TYPES.length);
    return { m, key, hash, values };
  }
  const kept = (m: Machine): unknown => { const { credentials, unverified } = m.state(); return [credentials.map((entry: any) => entry.current.version_id), unverified.map((record: any) => record.version_id)]; };
  const version = (at: number): string => `cu_000000000000000${at}`;

  test.skipIf(!hasSshKeygen)('is put to use by accept alone, exactly as it was, and then backed up and removed', async () => {
    const { m, key, hash, values } = await restored();
    for (const [at, type] of TYPES.entries()) {
      const id = idOf(type), plan = await m.run(['accept', id, '--bundle-sha256', hash]);
      expect(plan.json.credentials[0]).toMatchObject({ id, type, becomes: 'current' });
      const before = tree(m.gbrain), refused = await m.run(['accept', id, '--bundle-sha256', hash, '--apply', '--expect', plan.json.hash]);
      expect([type, refused.exit === 0, tree(m.gbrain) === before]).toEqual([type, false, true]);
      expect((await accept(m, [id, '--bundle-sha256', hash])).json.accepted).toMatchObject([{ id, proof: 'bundle_hash' }]);
      expect(new Set((kept(m) as string[][])[0])).toEqual(new Set(TYPES.slice(0, at + 1).map((_, index) => version(index))));
      expect((kept(m) as string[][])[1]).toEqual(TYPES.slice(at + 1).map((_, index) => version(at + 1 + index)));
      const out = join(m.root, `out-${id}`), got = await m.run(['get', id, '--recovery-key-stdin', '--out', out], piped(key));
      expect([type, points(type) ? got.json.code : readFileSync(out).equals(values[type]!)]).toEqual([type, points(type) ? 'custody_input_invalid' : true]);
    }
    const again = await backup(m, 'again.age');
    expect([again.exit, again.json.entries, again.json.excluded.map((item: any) => item.id).sort()]).toEqual([0, TYPES.length, ['harness-grant', 'vault-ref']]);
    for (const [at, type] of TYPES.entries()) {
      const args = ['remove', idOf(type), '--accept-loss'], plan = await m.run(args);
      expect((await m.run([...args, '--apply', '--expect', plan.json.hash])).json.removed).toEqual([version(at)]);
    }
    expect([kept(m), readdirSync(m.creds).filter(name => name.endsWith('.age')), readdirSync(join(m.custody, 'versions'))]).toEqual([[[], []], [], []]);
  });

  test.skipIf(!hasSshKeygen)('can be removed while it waits, and nothing else changes', async () => {
    const { m, hash } = await restored();
    expect((await accept(m, [idOf('secret_file'), '--bundle-sha256', hash])).exit).toBe(0);
    // What the two pointers point at: a stored secret of a page, and a sign-in that gbrain renews.
    for (const path of ['secret-store/keys/k1.key', 'secret-store/spool/demo.json', 'credentials.json']) { mkdirSync(join(m.gbrain, path, '..'), { recursive: true, mode: 0o700 }); writeFileSync(join(m.gbrain, path), `synthetic ${path}`, { mode: 0o600 }); }
    const others = (): string => tree(m.root).split('\n').filter(row => !row.includes('/custody/state.json') && !row.includes('/custody/versions/')).join('\n'), untouched = others();
    const waiting = TYPES.filter(type => type !== 'secret_file');
    for (const [at, type] of waiting.entries()) {
      const args = ['remove', idOf(type), '--accept-loss'], plan = await m.run(args);
      expect((await m.run([...args, '--apply', '--expect', plan.json.hash])).json.removed).toEqual([version(TYPES.indexOf(type))]);
      expect(kept(m)).toEqual([[version(2)], waiting.slice(at + 1).map(left => version(TYPES.indexOf(left)))]);
      expect([existsSync(join(m.custody, 'versions', `${version(TYPES.indexOf(type))}.age`)), others()]).toEqual([false, untouched]);
    }
  });
});
