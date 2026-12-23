/** The script that the guide publishes for an owner without gbrain has to answer exactly as gbrain does. */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { openBundle } from '../src/core/custody/bundle.ts';
import { authKeyOf, newIdentity, openEnvelope, openRaw, recipientOf, sealEnvelope, sealRaw } from '../src/core/custody/envelope.ts';
import { parseRecoveryKey } from '../src/core/custody/keys.ts';
import { __trustFoldersAboveForTest } from '../src/core/custody/native.ts';
import { bundleOf, cleanMachines, findLeaks, hasSshKeygen, machine, piped, sshKey, tree, type Machine } from './helpers/custody-home.ts';

afterEach(cleanMachines);
const SCRIPT = join(import.meta.dir, '..', 'docs', 'guides', 'open-custody-backup.py');
const AGE = process.env.GBRAIN_TEST_AGE_BIN;
const REQUIRED = process.env.GBRAIN_TEST_REQUIRE_AGE === '1';
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

interface Ran { ok: boolean; out: string; files: Record<string, Buffer>; made: boolean }
function script(m: Machine, backup: string, key: string, options: { sha?: string; folder?: string; path?: string; lang?: string } = {}): Ran {
  const keyFile = join(m.root, `saved-${randomBytes(4).toString('hex')}.key`);
  writeFileSync(keyFile, key, { mode: 0o600 });
  const folder = options.folder ?? join(m.root, `opened-${randomBytes(4).toString('hex')}`);
  const done = spawnSync('python3', ['-I', SCRIPT, backup, keyFile, folder, ...(options.sha === undefined ? [] : [options.sha])], { encoding: 'utf8', env: { PATH: options.path ?? `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home, ...(options.lang ? { LC_ALL: options.lang, PYTHONUTF8: '0', PYTHONCOERCECLOCALE: '0' } : {}) } });
  const made = options.folder === undefined && existsSync(folder);
  return { ok: done.status === 0, out: `${done.stdout}${done.stderr}`, made, files: made ? Object.fromEntries(readdirSync(folder).map(name => [name, readFileSync(join(folder, name))])) : {} };
}
/** What gbrain itself reads from the same bytes, under the names that the script gives. A reference has no file. */
async function gbrain(bytes: Buffer, key: string): Promise<Record<string, string> | null> {
  try {
    const { entries } = await openBundle(bytes, await parseRecoveryKey(Buffer.from(key)));
    const files: Record<string, string> = {};
    for (const { entry, document } of entries) {
      if (!document.value) continue;
      const label = entry.from.status === 'unverified' ? 'unverified' : entry.role;
      files[(label === 'live' || label === 'current') && !(entry.id in files) ? entry.id : `${entry.id}+${label}+${entry.version_id}`] = sha(document.value);
    }
    return files;
  } catch { return null; }
}
const digests = (ran: Ran): Record<string, string> => Object.fromEntries(Object.entries(ran.files).map(([name, bytes]) => [name, sha(bytes)]));

async function filled(): Promise<{ m: Machine; key: string; bundle: string; hash: string; values: Record<string, Buffer> }> {
  const m = machine(); const { key } = await m.init();
  const values: Record<string, Buffer> = {
    binary: randomBytes(5000), crlf: Buffer.from('alpha\r\nbeta\r\n'), 'no-newline': Buffer.from('synthetic-value-one'), 'one-newline': Buffer.from('synthetic: "a: b"\n# not a comment\n'),
    'many-newlines': Buffer.from('synthetic-value-two and more text\n\n\n'), 'leading-space': Buffer.from('  indented first line\nsecond line here\n'), 'space-none': Buffer.from(' indented, with no newline at the end'),
    'space-many': Buffer.from('\n  starts empty, then text that is long\n\n\n'), unicode: Buffer.from('päss wörd 密码 and some more text\n'), 'looks-yaml': Buffer.from('value: |\n  nested\ngbrain:\n  size: 3\n  version_id: cu_0000000000000000\n'),
    remote: Buffer.from('[synthetic]\ntype = drive\ntoken = {"access_token":"made-up"}\n'),
  };
  if (hasSshKeygen) { mkdirSync(join(m.root, 'k')); values.ssh = sshKey(join(m.root, 'k'), ['-t', 'ed25519']); }
  for (const [id, value] of Object.entries(values)) {
    const kind = id === 'ssh' ? ['ssh_private_key'] : id === 'remote' ? ['rclone_config', '--remote', 'synthetic'] : ['secret_file'];
    expect((await m.run(['put', id, '--type', ...kind, '--stdin'], piped(value))).exit).toBe(0);
  }
  await m.run(['put', 'unicode', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('a newer value for it'));
  values.unicode = Buffer.from('a newer value for it');
  const bundle = join(m.root, 'out', 'b.age');
  const done = await m.run(['backup', '--out', bundle]);
  expect(done.exit).toBe(0);
  return { m, key, bundle, hash: done.json.bundle_sha256, values };
}
interface Part { path: string; bytes: Uint8Array; size?: unknown; sha256?: string }
const NO_MARK = '0'.repeat(64);
/** An archive in the format of `gbrain backup create`, marked with the auth key. Each part can lie about itself. */
function packed(parts: Part[], auth: Buffer | null, change: { after?: Uint8Array; json?: (text: string) => string } = {}): Buffer {
  const listed = { kind: 'gbrain-pglite', ...(auth ? { credentials: { mark: NO_MARK } } : {}), format_version: 1, entries: parts.map(part => ({ path: part.path, size: part.size ?? part.bytes.length, sha256: part.sha256 ?? sha(part.bytes) })) };
  let text = (change.json ?? (same => same))(JSON.stringify(listed));
  if (auth) text = text.replace(NO_MARK, createHmac('sha256', auth).update('gbrain-archive/1\n').update(text).digest('hex'));
  const size = Buffer.alloc(4); size.writeUInt32BE(Buffer.byteLength(text));
  return Buffer.concat([Buffer.from('GBRAIN-BACKUP-1\n'), size, Buffer.from(text), ...parts.map(part => part.bytes), change.after ?? Buffer.alloc(0)]);
}
const saveAs = (m: Machine, bytes: Uint8Array): string => { const file = join(m.root, `made-${randomBytes(4).toString('hex')}`); writeFileSync(file, bytes); return file; };
const MAIN = 'credentials/bundle.age', KEPT = 'credentials/pending/cb_0123456789abcdef.age';

describe.skipIf(!AGE && !REQUIRED)('the script in the guide and gbrain give the same answer', () => {
  test('the newest bytes of a key file that could not be stored yet come out under its own name', async () => {
    const m = machine(); __trustFoldersAboveForTest(m.root);
    try {
      const { key } = await m.init(), file = join(m.home, 'keys', 'demo'), bundle = join(m.root, 'out', 'newest.age');
      mkdirSync(dirname(file), { mode: 0o700 }); writeFileSync(file, 'value A', { mode: 0o600 });
      expect((await m.run(['put', 'demo', '--type', 'secret_file', '--from-file', file, '--source', file])).exit).toBe(0);
      writeFileSync(file, 'value B'); expect((await m.run(['reload'])).exit).toBe(0);
      writeFileSync(file, 'value C');
      expect((await m.run(['backup', '--out', bundle])).json.blocked).toEqual(['demo']);
      const ran = script(m, bundle, key);
      expect([ran.ok, ran.files.demo?.toString(), Object.values(ran.files).map(String).sort()]).toEqual([true, 'value C', ['value A', 'value B', 'value C']]);
      expect(digests(ran)).toEqual((await gbrain(readFileSync(bundle), key))!);
    } finally { __trustFoldersAboveForTest(null); }
  });

  test('for every way that gbrain writes a value, in a bundle, a single file and an ordinary archive', async () => {
    const { m, key, bundle, hash, values } = await filled();
    const bytes = readFileSync(bundle);
    const expected = (await gbrain(bytes, key))!;
    for (const [id, value] of Object.entries(values)) expect([id, expected[id]]).toEqual([id, sha(value)]);
    const before = tree(m.root).split('\n').length;
    const ran = script(m, bundle, `\n  ${key.toLowerCase()}  \n`);
    expect(ran.out).toContain('No saved SHA-256 was given');
    expect(digests(ran)).toEqual(expected);
    expect(Object.keys(expected).length).toBe(Object.keys(values).length + 1);
    expect(tree(m.root).split('\n').length).toBe(before + 2 + Object.keys(expected).length);
    for (const value of Object.values(values).filter(item => item.length > 24)) expect(ran.out).not.toContain(value.toString('latin1').trim().slice(0, 24));

    const styles = new Set<string>();
    for (const id of Object.keys(values)) styles.add(/^value[^\n]*?:(?: \|\d?[-+]?)?/m.exec((await openEnvelope('credential', readFileSync(join(m.creds, `${id}.yaml.age`)), authKeyOf(key), key)).toString('utf8'))![0]);
    expect([...styles].sort()).toEqual(['value: |', 'value: |+', 'value: |-', 'value: |2', 'value: |2+', 'value: |2-', 'value_base64:']);

    const other = machine(); const theirs = await other.init();
    await other.run(['put', 'theirs', '--type', 'secret_file', '--stdin'], piped('synthetic of another machine'));
    const kept = readFileSync((await other.run(['backup', '--out', join(other.root, 'o', 'b.age')]), join(other.root, 'o', 'b.age')));
    const plain = packed([{ path: 'database.tar', bytes: randomBytes(3_000_000) }, { path: MAIN, bytes }, { path: 'config.json', bytes: Buffer.from('{}') }], authKeyOf(key));
    for (const saved of [hash, sha(plain)]) {
      const read = script(m, saveAs(m, plain), key, { sha: saved });
      expect([read.ok, digests(read)]).toEqual([true, expected]);
      expect(read.out).toContain('not the memory');
      expect(read.out).not.toContain('No saved SHA-256');
    }
    // A kept backup is only copied out, still encrypted, and then opens by itself. A damaged one never stops the others.
    const both = packed([{ path: MAIN, bytes }, { path: KEPT, bytes: kept }], authKeyOf(key));
    const read = script(m, saveAs(m, both), key, { sha: hash });
    expect([read.ok, digests(read)]).toEqual([false, { ...expected, 'kept+cb_0123456789abcdef.age': sha(kept) }]);
    expect(read.out).toContain('still encrypted');
    const alone = script(m, saveAs(m, packed([{ path: KEPT, bytes: kept }], null)), key);
    expect([alone.ok, digests(alone)]).toEqual([false, { 'kept+cb_0123456789abcdef.age': sha(kept) }]);
    expect(alone.out).toContain('NOTHING WAS CHECKED');
    expect(alone.out).not.toContain('made with your recovery key');
    expect(script(m, saveAs(m, alone.files['kept+cb_0123456789abcdef.age']!), theirs.key).files.theirs?.toString()).toBe('synthetic of another machine');
    const broken = script(m, saveAs(m, packed([{ path: MAIN, bytes }, { path: KEPT, bytes: kept, sha256: sha(bytes) }, { path: 'database.tar', bytes: Buffer.from('x'), sha256: sha(bytes) }], authKeyOf(key))), key);
    expect([broken.ok, digests(broken)]).toEqual([false, expected]);
    expect(broken.out).toContain(`Damaged, and not opened: ${KEPT}.\nDamaged, and not opened: database.tar.`);
  }, 120_000);

  test('leaves out a kept backup that is too large to hold in memory, and names it', async () => {
    const { m, key, bundle } = await filled();
    const bytes = readFileSync(bundle), size = 512 * 1024 * 1024 + 1, large = 'credentials/pending/cb_fedcba9876543210.age';
    const zeros = Buffer.alloc(1 << 20), hash = createHash('sha256');
    for (let left = size; left > 0; left -= zeros.length) hash.update(left < zeros.length ? zeros.subarray(0, left) : zeros);
    const file = saveAs(m, packed([{ path: MAIN, bytes }, { path: KEPT, bytes: Buffer.from('kept bytes') }, { path: large, bytes: Buffer.alloc(0), size, sha256: hash.digest('hex') }], authKeyOf(key)));
    truncateSync(file, statSync(file).size + size);
    const ran = script(m, file, key);
    expect([ran.ok, digests(ran)]).toEqual([false, { ...(await gbrain(bytes, key))!, 'kept+cb_0123456789abcdef.age': sha(Buffer.from('kept bytes')) }]);
    expect(ran.out).toContain(`Too large to copy with the others: ${large}`);
    expect(ran.out).not.toContain('Damaged');
  }, 120_000);

  test('says which copies nobody approved and which are older, and never shows a value', async () => {
    const m = machine(); const { key } = await m.init();
    const at = '2026-12-01T00:00:00.000Z', from = { status: 'local', bundle_id: null, bundle_sha256: null, source_origin_id: null, bundle_created_at: null, at };
    const secret = 'path: /secret-value-line-one\n  path: /secret-value-line-two\nid: secret-value-line-three\ngbrain: secret-value-line-four\n';
    const { bytes } = await bundleOf(key, [
      { id: 'copied', value: secret, version: 'cu_0000000000000001' }, { id: 'mixed', value: 'accepted', version: 'cu_0000000000000002', path: '~/k\u00e9y/x' }, { id: 'mixed', value: 'older', version: 'cu_0000000000000003', role: 'previous' },
      { id: 'mixed', value: 'doubtful', version: 'cu_0000000000000004', role: 'previous' }, { id: 'points', value: '', version: 'cu_0000000000000005', type: 'vault_ref' },
    ], {}, entries => entries.map(entry => ['cu_0000000000000001', 'cu_0000000000000004'].includes(entry.version_id) ? { ...entry, from: { ...from, status: 'unverified' } } : entry));
    const expected = await gbrain(bytes, key);
    expect(Object.keys(expected!).sort()).toEqual(['copied+unverified+cu_0000000000000001', 'mixed', 'mixed+previous+cu_0000000000000003', 'mixed+unverified+cu_0000000000000004']);
    for (const options of [{}, { sha: sha(bytes) }, { lang: 'C' }]) {
      const ran = script(m, saveAs(m, bytes), key, options);
      expect([ran.ok, digests(ran)]).toEqual([true, expected!]);
      expect(ran.out).not.toMatch(/secret-value|doubtful|accepted/);
      expect(ran.out.split('\n').filter(line => line.includes('NOT APPROVED')).map(line => line.split(':')[0])).toEqual(['copied+unverified+cu_0000000000000001', 'mixed+unverified+cu_0000000000000004']);
      expect(ran.out).toContain('points: nothing to write');
      expect(ran.out).toMatch(/Its program reads ~\/k(é|\\xe9)y\/x/);
    }
  }, 60_000);

  test('gives every file a name of its own, whatever a credential is called', async () => {
    const m = machine(); const { key } = await m.init();
    const { bytes } = await bundleOf(key, [{ id: 'cb_0123456789abcdef.age', value: 'the credential itself', version: 'cu_0000000000000001' }, { id: 'a.previous.cu_0000000000000003', value: 'named like an older one', version: 'cu_0000000000000002' }, { id: 'a', value: 'now', version: 'cu_0000000000000004' }, { id: 'a', value: 'before', version: 'cu_0000000000000003', role: 'previous' }]);
    const ran = script(m, saveAs(m, packed([{ path: MAIN, bytes }, { path: KEPT, bytes: Buffer.from('kept bytes') }], authKeyOf(key))), key);
    expect(Object.fromEntries(Object.entries(ran.files).map(([name, content]) => [name, content.toString()]))).toEqual({ 'cb_0123456789abcdef.age': 'the credential itself', 'kept+cb_0123456789abcdef.age': 'kept bytes', 'a.previous.cu_0000000000000003': 'named like an older one', a: 'now', 'a+previous+cu_0000000000000003': 'before' });
  });

  test('is the script whose checksum the guide gives', () => {
    const guide = readFileSync(join(dirname(SCRIPT), 'credential-custody.md'), 'utf8'), after = guide.slice(guide.indexOf('shasum -a 256 open-custody-backup.py'));
    expect(/`([0-9a-f]{64})`/.exec(after)?.[1]).toBe(sha(readFileSync(SCRIPT)));
  });

  test('the guide gives each age download the checksum that CI pins for it', () => {
    const guide = readFileSync(join(dirname(SCRIPT), 'credential-custody.md'), 'utf8'), pinned = readFileSync(join(import.meta.dir, '../scripts/ci-install-age.sh'), 'utf8');
    const version = /^version=(\S+)$/m.exec(pinned)![1], pins = [...pinned.matchAll(/arch=(\w+); sha256=([0-9a-f]{64})/g)], rows = new Map([...guide.matchAll(/`(age-v[^`]+\.tar\.gz)` \| `([0-9a-f]{64})`/g)].map(row => [row[1], row[2]]));
    expect([pins.length, pins.map(([, arch]) => rows.get(`age-${version}-linux-${arch}.tar.gz`))]).toEqual([2, pins.map(pin => pin[2])]);
    expect([rows.size, new Set([...rows.values(), sha(readFileSync(SCRIPT))]).size]).toEqual([4, 5]);
  });

  test('names what a backup was made without', async () => {
    const { m, key } = await filled();
    writeFileSync(join(m.creds, 'crlf.yaml.age'), 'damaged');
    const partial = join(m.root, 'out', 'partial.age');
    expect((await m.run(['backup', '--out', partial])).exit).toBe(1);
    const ran = script(m, partial, key);
    expect(ran.ok).toBe(false);
    expect(ran.out).toContain('Missing from this backup: crlf (damaged)');
    expect(ran.out).toContain('Look for the rest in another backup');
    expect(digests(ran)).toEqual((await gbrain(readFileSync(partial), key))!);
  }, 60_000);

  test('both refuse every damaged and forged file, and the script leaves nothing', async () => {
    const { m, key, bundle, values } = await filled();
    const good = readFileSync(bundle);
    const mine = authKeyOf(key), recipient = await recipientOf(key);
    const body = JSON.parse((await openEnvelope('bundle', good, mine, key)).toString('utf8'));
    const flip = (at: number): Buffer => { const copy = Buffer.from(good); copy[at]! ^= 1; return copy; };
    const pack = (value: unknown, auth = mine): Promise<Buffer> => sealEnvelope('bundle', Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), auth, [recipient]);
    const first = body.entries[0];
    const entry = (change: object) => pack({ ...body, entries: [{ ...first, ...change }] });
    const forger = authKeyOf(await newIdentity());
    const bad: Record<string, Buffer> = {
      'first byte': flip(0), header: flip(60), middle: flip(good.length >> 1), 'last byte': flip(good.length - 1), 'cut in the middle': good.subarray(0, good.length >> 1), 'cut by one': good.subarray(0, -1), 'one more byte': Buffer.concat([good, Buffer.from('x')]), empty: Buffer.alloc(0),
      'not encrypted': Buffer.from(JSON.stringify(body)), 'made with the public key only': await pack(body, forger), 'ASCII armour': Buffer.from(`-----BEGIN AGE ENCRYPTED FILE-----\n${good.toString('base64')}\n-----END AGE ENCRYPTED FILE-----\n`),
      'a second recipient': await sealRaw(await openRaw(good, key, 1), [recipient, await recipientOf(await newIdentity())]), 'a credential file': readFileSync(join(m.creds, 'crlf.yaml.age')), 'another kind': await sealEnvelope('draft', Buffer.from(JSON.stringify(body)), mine, [recipient]),
      'broken JSON': await pack('{"version":1,'), 'not an object': await pack('[]'), 'no entries list': await pack({ ...body, entries: null }), 'another version': await pack({ ...body, version: 2 }), 'no id of its own': await pack({ ...body, bundle_id: null }), 'version is true': await pack({ ...body, version: true }), 'entries as an object': await pack({ ...body, entries: {} }), 'missing list as an object': await pack({ ...body, omitted: {} }), 'left-out list as an object': await pack({ ...body, excluded: {} }),
      ...Object.fromEntries(await Promise.all(([['no id', { id: null }], ['id is a number', { id: 1 }], ['no reason', { reason: null }], ['reason is an object', { reason: { a: 1 } }], ['no version field', { version_id: undefined }], ['bad version', { version_id: 'x' }]] as const).flatMap(([what, change]) => (['omitted', 'excluded'] as const).map(async list => [`${list}: ${what}`, await pack({ ...body, partial: list === 'omitted', [list]: [{ id: 'x', version_id: null, reason: 'damaged', ...change }] })] as const)))),
      'hides what is missing': await pack({ ...body, omitted: [{ id: 'x', version_id: null, reason: 'damaged' }] }),
      'broken base64': await entry({ value_b64: `!${first.value_b64}` }), 'loose base64': await entry({ value_b64: `${first.value_b64}\n` }), 'no value': await entry({ value_b64: null }), 'empty value': await entry({ value_b64: '' }), 'a reference with a value': await entry({ type: 'vault_ref' }),
      'no name': await entry({ id: null }), 'no version': await entry({ version_id: null }), 'unknown role': await entry({ role: 'newest' }), 'unknown type': await entry({ type: 'file' }), 'unknown origin': await entry({ from: { status: 'trusted' } }), 'path is not text': await entry({ path: ['/x'] }),
      'the same credential twice': await pack({ ...body, entries: [first, first] }),
      'path in a name': await entry({ id: '../../x' }), 'absolute path': await entry({ id: '/tmp/x' }), 'option as a name': await entry({ id: '-o' }), 'line break in a name': await entry({ id: 'a\nb' }), 'shell characters in a name': await entry({ id: '$(touch x);`id`' }), 'capitals in a name': await entry({ id: 'A' }),
    };
    for (const [what, bytes] of Object.entries(bad)) {
      const file = join(m.root, 'bad.age'); writeFileSync(file, bytes);
      const before = tree(m.root).split('\n').length;
      const ran = script(m, file, key);
      expect([what, ran.ok, ran.made, await gbrain(bytes, key)]).toEqual([what, false, false, null]);
      expect([what, ran.out]).toEqual([what, expect.stringMatching(/^Stopped: .* Nothing was written\.\n$/)]);
      expect([what, tree(m.root).split('\n').length]).toEqual([what, before + 1]);
      const whole = script(m, saveAs(m, packed([{ path: MAIN, bytes }, { path: 'database.tar', bytes: Buffer.from('x') }], mine)), key);
      expect([what, 'in an archive', whole.ok, whole.made]).toEqual([what, 'in an archive', false, false]);
    }
    const allowed = [...readdirSync(join(m.root, 'k')).map(name => join(m.root, 'k', name)), ...readdirSync(m.root).filter(name => name.startsWith('made-')).map(name => join(m.root, name))];
    expect(findLeaks(m.root, Object.values(values).filter(item => item.length > 24), allowed)).toEqual([]);

    // The script reads no YAML. Text that only the owner's own key could have sealed can be broken: gbrain refuses, and the script still gives the exact value.
    const text = await entry({ before: `${first.before}broken: [unclosed\n` });
    const opened = script(m, saveAs(m, text), key);
    expect([await gbrain(text, key), opened.ok, digests(opened)]).toEqual([null, true, { [first.id]: sha(Buffer.from(first.value_b64, 'base64')) }]);
  }, 180_000);

  test('refuses an archive that was changed, whatever hash is given, and writes nothing', async () => {
    const { m, key, bundle, hash } = await filled();
    const good = readFileSync(bundle), mine = authKeyOf(key);
    const forged = (await bundleOf(key, [{ id: 'crlf', value: 'a value from someone else', version: 'cu_0000000000000001' }])).bytes;
    const main: Part = { path: MAIN, bytes: good }, database: Part = { path: 'database.tar', bytes: randomBytes(100) };
    const whole = packed([database, main], mine);
    const huge = Buffer.from(whole); huge.writeUInt32BE(0xffffffff, 16);
    const bad: Record<string, Buffer> = {
      'two bundles, forged first': packed([{ path: MAIN, bytes: forged }, main], mine), 'two bundles, forged last': packed([main, { path: MAIN, bytes: forged }], mine), 'the same kept backup twice': packed([main, { path: KEPT, bytes: good }, { path: KEPT, bytes: good }], mine),
      'bundle replaced': packed([database, { path: MAIN, bytes: forged }], authKeyOf(await newIdentity())), 'no mark': packed([database, main], null), 'mark of another key': packed([database, main], authKeyOf(await newIdentity())),
      'mark and its name apart': packed([database, main], mine, { json: text => text.replace(`"mark":"${NO_MARK}"`, `"mark":  "${NO_MARK}","x":"\\"mark\\":\\""`) }), 'two marks': packed([database, main], mine, { json: text => text.replace('"kind"', `"mark":"${NO_MARK}","kind"`) }), 'list changed after the mark': Buffer.from(whole.toString('latin1').replace('gbrain-pglite', 'gbrain-pglitf'), 'latin1'),
      'one more byte': packed([database, main], mine, { after: Buffer.from('x') }), 'cut by one': whole.subarray(0, -1), 'cut in the list': whole.subarray(0, 60), 'cut before the list': whole.subarray(0, 18), 'a list of 4 GB': huge,
      'negative size': packed([{ ...database, size: -100 }, main], mine), 'size as text': packed([{ ...database, size: '100' }, main], mine), 'size as true': packed([{ path: 'x', bytes: Buffer.from('x'), size: true }, main], mine), 'sizes that hide each other': packed([{ ...database, size: 200 }, { ...main, size: good.length - 100 }], mine),
      'damaged bundle': packed([database, { ...main, sha256: sha(forged) }], mine), 'no credentials': packed([database], null), 'a credential where the bundle belongs': packed([{ path: MAIN, bytes: readFileSync(join(m.creds, 'crlf.yaml.age')) }], mine),
    };
    for (const [what, bytes] of Object.entries(bad)) for (const saved of [undefined, hash, sha(bytes)]) {
      const ran = script(m, saveAs(m, bytes), key, saved === undefined ? {} : { sha: saved });
      expect([what, ran.ok, ran.made, ran.out.split('\n').length]).toEqual([what, false, false, 2]);
      expect([what, ran.out]).toEqual([what, expect.stringMatching(/^Stopped: .* Nothing was written\.\n$/)]);
    }
  }, 120_000);

  test('leaves no readable file when it is stopped while it writes, and nothing that looks complete after a kill', async () => {
    const m = machine(); const { key } = await m.init();
    const values = Array.from({ length: 60 }, (_, index) => ({ id: `file-${index}`, value: randomBytes(400_000), version: `cu_${String(index).padStart(16, '0')}` }));
    const file = saveAs(m, (await bundleOf(key, values)).bytes), saved = saveAs(m, Buffer.from(key));
    const env = { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home };
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGKILL'] as const) {
      const folder = join(m.root, `out-${name}`), work = `${folder}.unfinished`;
      const child = spawn('python3', ['-I', SCRIPT, file, saved, folder], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const ended = new Promise<string>(done => { let out = ''; child.stderr.on('data', part => { out += part; }); child.on('close', () => done(out)); });
      while (child.exitCode === null && !(existsSync(work) && readdirSync(work).length > 3)) await Bun.sleep(1);
      child.kill(name);
      const said = await ended;
      expect([name, existsSync(folder)]).toEqual([name, false]);
      if (name !== 'SIGKILL') { expect([name, existsSync(work), said]).toEqual([name, false, 'Stopped: it was interrupted. Nothing was written.\n']); continue; }
      expect(existsSync(work)).toBe(true);
      const again = script(m, file, key, { folder });
      expect([again.ok, existsSync(folder), again.out]).toEqual([false, false, expect.stringContaining(`${work} can hold readable secrets. Delete it`)]);
      rmSync(work, { recursive: true });
      expect(script(m, file, key, { folder: `${folder}/` }).ok).toBe(true);
      expect(readdirSync(folder)).toHaveLength(60);
    }
    // Another program does something in the folder before the script is stopped. Then nothing at all goes, because nothing shows any more whose the rest is.
    const away = join(m.root, 'away'), other = join(m.root, 'other');
    const swaps: Record<string, (work: string) => void> = {
      // As `cp -p` would, and ext4 can give it the number of the deleted file.
      'a file with the same bytes and times': work => { const at = join(work, 'file-0'), same = readFileSync(at), { atimeMs, mtimeMs } = statSync(at); rmSync(at); writeFileSync(at, same); utimesSync(at, atimeMs / 1000, mtimeMs / 1000); },
      'a changed file': work => { writeFileSync(join(work, 'file-1'), 'not from the script'); },
      'a missing file': work => { rmSync(join(work, 'file-1')); },
      'one more file': work => { writeFileSync(join(work, 'notes.txt'), 'mine'); },
      'a link': work => { const at = join(work, 'file-0'); renameSync(at, join(m.root, 'moved')); symlinkSync(join(m.root, 'moved'), at); },
      'a second name for a file': work => { linkSync(join(work, 'file-0'), join(m.root, 'second')); },
      'an open folder': work => { chmodSync(work, 0o755); },
      'another folder at its name': work => { renameSync(work, away); mkdirSync(other); writeFileSync(join(other, 'file-0'), values[0]!.value); symlinkSync(other, work); },
    };
    for (const [what, swap] of Object.entries(swaps)) {
      const folder = join(m.root, `shared-${what.replaceAll(' ', '-')}`), work = `${folder}.unfinished`, child = spawn('python3', ['-I', SCRIPT, file, saved, folder], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const ended = new Promise<[string, number | null]>(done => { let out = ''; child.stderr.on('data', part => { out += part; }); child.on('close', code => done([out, code])); });
      while (!(existsSync(work) && readdirSync(work).length > 3)) await Bun.sleep(1);
      child.kill('SIGSTOP');
      while (!spawnSync('ps', ['-o', 'stat=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout.trim().startsWith('T')) await Bun.sleep(1);
      swap(work);
      const before = readdirSync(work).map(name => [name, sha(readFileSync(join(work, name)))]);
      child.kill('SIGINT'); child.kill('SIGCONT');
      const [out, code] = await ended;
      expect([what, out, code]).toEqual([what, expect.stringContaining(`${work} is still there and can hold readable secrets`), 1]);
      // The file that was being written when the script was halted can be longer now.
      const after = new Map(readdirSync(work).map(name => [name, sha(readFileSync(join(work, name)))])), changed = before.filter(([name, hash]) => after.get(name!) !== hash).map(([name]) => name!);
      expect([what, changed.length <= 1, changed.every(name => after.has(name)), existsSync(folder)]).toEqual([what, true, true, false]);
      rmSync(away, { recursive: true, force: true });
    }
    // Every delete goes through the open folder, so nothing that takes the folder's name in between can be meant.
    const seen = join(m.root, 'seen'), watched = `import os,runpy,signal,sys\nout=open(${JSON.stringify(seen)},'w')\nmade=[0]\ndef hook(event,args):\n  if event in ('os.remove','os.rmdir'): out.write(f'{event} {args[1]}\\n'); out.flush()\n  if event=='open' and 'file-' in str(args[0]):\n    made[0]+=1\n    if made[0]==9: os.kill(os.getpid(),signal.SIGINT)\nsys.addaudithook(hook)\nsys.argv=sys.argv[1:]\nrunpy.run_path(sys.argv[0],run_name='__main__')`;
    const audited = spawnSync('python3', ['-I', '-c', watched, SCRIPT, file, saved, join(m.root, 'watched')], { env, encoding: 'utf8' }), deletes = readFileSync(seen, 'utf8').trim().split('\n').filter(row => row.length > 0);
    expect([audited.stderr, deletes.length > 5, deletes.filter(row => / (?:-1|None)$/.test(row))]).toEqual(['Stopped: it was interrupted. Nothing was written.\n', true, []]);
    // The look at the name comes last. A file that takes the name while the bytes are read for the last time stays.
    const late = join(m.root, 'late.unfinished'), swapped = `import os,runpy,signal,sys\nread=os.pread\nmade=[0]\nreads=[0]\ndef hook(event,args):\n  if event=='open' and 'file-' in str(args[0]):\n    made[0]+=1\n    if made[0]==9: os.kill(os.getpid(),signal.SIGINT)\ndef pread(fd,size,at):\n  data=read(fd,size,at)\n  reads[0]+=1\n  if reads[0]==10:\n    new=os.open(${JSON.stringify(join(m.root, 'theirs'))},os.O_WRONLY|os.O_CREAT,0o600)\n    os.write(new,data)\n    os.replace(${JSON.stringify(join(m.root, 'theirs'))},os.readlink(f'/proc/self/fd/{fd}'))\n  return data\nos.pread=pread\nsys.addaudithook(hook)\nsys.argv=sys.argv[1:]\nrunpy.run_path(sys.argv[0],run_name='__main__')`;
    const beaten = spawnSync('python3', ['-I', '-c', swapped, SCRIPT, file, saved, join(m.root, 'late')], { env, encoding: 'utf8' });
    expect([beaten.status, beaten.stderr, existsSync(late) ? readdirSync(late).length : 0]).toEqual([1, expect.stringContaining(`${late} is still there and can hold readable secrets`), 9]);
    rmSync(late, { recursive: true });
    const open = spawnSync('bash', ['-c', `umask 0177; exec python3 -I "$@"`, 'x', SCRIPT, file, saved, join(m.root, 'not-private')], { env, encoding: 'utf8' });
    expect([open.status, open.stderr, existsSync(join(m.root, 'not-private.unfinished'))]).toEqual([1, expect.stringContaining('doesn\'t keep a folder to your account'), false]);
    const small = join(m.root, 'limited');
    const full = spawnSync('bash', ['-c', `ulimit -f 200; trap '' XFSZ; exec python3 -I "$@"`, 'x', SCRIPT, file, saved, small], { env, encoding: 'utf8' });
    expect([full.stderr, existsSync(small), existsSync(`${small}.unfinished`)]).toEqual([expect.stringContaining('could not be filled'), false, false]);
  }, 120_000);

  test('another program\'s file that arrives after the last look before a delete stays, keeps or gets back its name, and is named after a kill', async () => {
    const m = machine(); const { key } = await m.init();
    const file = saveAs(m, (await bundleOf(key, Array.from({ length: 12 }, (_, index) => ({ id: `file-${index}`, value: Buffer.from(`value ${index}`), version: `cu_${String(index).padStart(16, '0')}` })))).bytes), saved = saveAs(m, Buffer.from(key));
    const env = { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home }, THEIRS = 'another program wrote this';
    // The hook runs right before the system call. The first one that takes a file's name away finds another program's file there.
    const hooked = (work: string, then: string): string => `import os,runpy,signal,sys\nwork=${JSON.stringify(work)}\nmade=[0]\nname=[None]\ndef put(at,text):\n  with open(work+'/.new','w') as new: new.write(text)\n  os.replace(work+'/.new',work+'/'+at)\ndef hook(event,args):\n  if event=='open' and str(args[0]).startswith('file-'):\n    made[0]+=1\n    if made[0]==9: os.kill(os.getpid(),signal.SIGINT)\n  if event in ('os.remove','os.rename') and str(args[0]).startswith('file-') and name[0] is None:\n    name[0]=args[0]\n    put(args[0],${JSON.stringify(THEIRS)})\n  elif name[0] and ((event=='os.link') if ${JSON.stringify(then)}!='kill at once' else (event=='fcntl.fcntl')):\n    ${then.startsWith('kill') ? 'os.kill(os.getpid(),signal.SIGKILL)' : then === 'taken' ? "put(name[0],'a third one')" : 'pass'}\nsys.addaudithook(hook)\n${then === 'kill at once' ? "real=os.stat\ndef stat(*a,**k):\n  if name[0] and str(a[0]).startswith('.checking-'): os.kill(os.getpid(),signal.SIGKILL)\n  return real(*a,**k)\nos.stat=stat\n" : ''}sys.argv=sys.argv[1:]\nrunpy.run_path(sys.argv[0],run_name='__main__')`;
    for (const then of ['back', 'taken', 'kill', 'kill at once']) {
      const folder = join(m.root, then.replaceAll(' ', '-')), work = `${folder}.unfinished`, done = spawnSync('python3', ['-I', '-c', hooked(work, then), SCRIPT, file, saved, folder], { env, encoding: 'utf8' });
      const theirs = readdirSync(work).filter(name => readFileSync(join(work, name), 'utf8') === THEIRS);
      expect([then, theirs.length, done.signal, existsSync(folder)]).toEqual([then, 1, then.startsWith('kill') ? 'SIGKILL' : null, false]);
      expect([then, theirs[0]]).toEqual([then, then === 'back' ? expect.stringMatching(/^file-\d+$/) : expect.stringMatching(/^\.checking-[0-9a-f]{32}-file-\d+$/)]);
      if (then === 'taken') expect(readFileSync(join(work, theirs[0]!.slice(43)), 'utf8')).toBe('a third one');
      if (!then.startsWith('kill')) expect([then, done.status, done.stderr]).toEqual([then, 1, expect.stringContaining(`${work} is still there and can hold readable secrets`)]);
    }
  }, 60_000);

  test('a folder with the working name that is there already is not called its own', async () => {
    const m = machine(), { key } = await m.init(), saved = join(m.root, 'saved.key'), folder = join(m.root, 'opened'), note = join(`${folder}.unfinished`, 'note'); writeFileSync(saved, key, { mode: 0o600 });
    const file = saveAs(m, (await bundleOf(key, [{ id: 'a', value: Buffer.from('value'), version: `cu_${'0'.repeat(16)}` }])).bytes); mkdirSync(dirname(note)); writeFileSync(note, 'mine');
    const done = spawnSync('python3', ['-I', SCRIPT, file, saved, folder], { env: { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home }, encoding: 'utf8' });
    expect([done.status, done.stderr.includes('Delete it only after you looked into it, because something else can have put it there. Move away what you want to keep.'), readFileSync(note, 'utf8'), existsSync(folder)]).toEqual([1, true, 'mine', false]);
  });

  test('a finished file that another program shortens stays, and the folder never gets its name', async () => {
    const m = machine(); const { key } = await m.init();
    const file = saveAs(m, (await bundleOf(key, ['a', 'b'].map((id, index) => ({ id, value: Buffer.from(`value ${index}`), version: `cu_${String(index).padStart(16, '0')}` })))).bytes), saved = saveAs(m, Buffer.from(key)), env = { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home };
    for (const fails of [true, false]) {
      const folder = join(m.root, `opened-${fails}`), work = `${folder}.unfinished`;
      const hooked = `import os,runpy,sys\ndef hook(event,args):\n  if event=='open' and args[0]=='b' and args[2] & os.O_CREAT:\n    os.truncate(${JSON.stringify(join(work, 'a'))},3)\n    ${fails ? "raise OSError(28,'No space left on device')" : 'pass'}\nsys.addaudithook(hook)\nsys.argv=sys.argv[1:]\nrunpy.run_path(sys.argv[0],run_name='__main__')`;
      const done = spawnSync('python3', ['-I', '-c', hooked, SCRIPT, file, saved, folder], { env, encoding: 'utf8' });
      expect([fails, done.status, existsSync(folder), existsSync(work) && readFileSync(join(work, 'a'), 'utf8'), done.stderr]).toEqual([fails, 1, false, 'val', expect.stringContaining(`${work} is still there and can hold readable secrets`)]);
    }
  }, 60_000);

  test('a file that another program has open for writing stays when the script deletes its own, and is named', async () => {
    const m = machine(); const { key } = await m.init();
    const file = saveAs(m, (await bundleOf(key, Array.from({ length: 12 }, (_, index) => ({ id: `file-${index}`, value: Buffer.from(`value ${index}`), version: `cu_${String(index).padStart(16, '0')}` })))).bytes), saved = saveAs(m, Buffer.from(key));
    const env = { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home }, folder = join(m.root, 'opened'), work = `${folder}.unfinished`, sign = join(m.root, 'sign');
    // Another program opens the first file that is to go, right before the script moves it, and writes when the script has ended.
    const writer = `(exec 3<>"$1"; touch "$2.open"; for i in $(seq 2000); do [ -e "$2.go" ] && break; sleep 0.01; done; printf 'WRITTEN LATE' >&3; exec 3>&-; touch "$2.done") </dev/null >/dev/null 2>&1 & while [ ! -e "$2.open" ]; do sleep 0.005; done`;
    const hooked = `import os,runpy,signal,subprocess,sys\nmade=[0]\nseen=[False]\ndef hook(event,args):\n  if event=='open' and str(args[0]).startswith('file-'):\n    made[0]+=1\n    if made[0]==9: os.kill(os.getpid(),signal.SIGINT)\n  if event in ('os.remove','os.rename') and str(args[0]).startswith('file-') and not seen[0]:\n    seen[0]=True\n    subprocess.run(['bash','-c',${JSON.stringify(writer)},'writer',${JSON.stringify(work)}+'/'+args[0],${JSON.stringify(sign)}])\nsys.addaudithook(hook)\nsys.argv=sys.argv[1:]\nrunpy.run_path(sys.argv[0],run_name='__main__')`;
    const done = spawnSync('python3', ['-I', '-c', hooked, SCRIPT, file, saved, folder], { env, encoding: 'utf8' });
    expect(existsSync(`${sign}.open`)).toBe(true);
    writeFileSync(`${sign}.go`, ''); while (!existsSync(`${sign}.done`)) await Bun.sleep(5);
    const left = existsSync(work) ? readdirSync(work).filter(name => readFileSync(join(work, name), 'utf8').startsWith('WRITTEN LATE')) : [];
    expect([left, done.status, done.stderr]).toEqual([[expect.stringMatching(/^file-\d+$/)], 1, expect.stringContaining(`${work} is still there and can hold readable secrets`)]);
  }, 60_000);

  test.skipIf(process.platform !== 'linux')('on a network disk, and on one that a program serves, the script deletes nothing when it fails', async () => {
    const m = machine(); const { key } = await m.init();
    const file = saveAs(m, (await bundleOf(key, ['a', 'b'].map((id, index) => ({ id, value: Buffer.from(`value ${index}`), version: `cu_${String(index).padStart(16, '0')}` })))).bytes), saved = saveAs(m, Buffer.from(key)), env = { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home };
    for (const [disk, stays] of [['ext4 /dev/sda', false], ['nfs4 server:/x', true], ['fuse.sshfs me@host:/x', true], ['fuse.cloud cloud', true], ['fuseblk /dev/sdb1', false]] as const) {
      const folder = join(m.root, disk.replace(/\W/g, '')), work = `${folder}.unfinished`;
      const hooked = `import builtins,io,os,re,runpy,signal,sys\nreal=open\ndef other(path,*a,**k):\n  if path!='/proc/self/mountinfo': return real(path,*a,**k)\n  with real(path) as f: return io.StringIO(re.sub(r'(?m)^(\\S+ \\S+ \\S+ \\S+) \\S+(.*) - \\S+ \\S+',r'\\1 /\\2 - ${disk}',f.read()))\nbuiltins.open=other\ndef hook(event,args):\n  if event=='open' and args[0]=='b' and args[2] & os.O_CREAT: raise OSError(28,'No space left on device')\nsys.addaudithook(hook)\nsys.argv=sys.argv[1:]\nrunpy.run_path(sys.argv[0],run_name='__main__')`;
      const done = spawnSync('python3', ['-I', '-c', hooked, SCRIPT, file, saved, folder], { env, encoding: 'utf8' });
      expect([disk, done.status, existsSync(work) ? readdirSync(work) : [], done.stderr.includes(`${work} is still there and can hold readable secrets`)]).toEqual([disk, 1, stays ? ['a'] : [], stays]);
    }
  }, 60_000);

  test.skipIf(process.platform !== 'linux')('on a disk where others can read whatever the permissions say, the script writes nothing', async () => {
    const m = machine(); const { key } = await m.init();
    const file = saveAs(m, (await bundleOf(key, [{ id: 'a', value: Buffer.from('value of a'), version: 'cu_0000000000000001' }])).bytes), saved = saveAs(m, Buffer.from(key)), env = { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home };
    // One entry of an NFS version 4 list: allowed or denied, no flags, may read, and who.
    const list = (...entries: Array<[number, string]>): string => Buffer.concat([Buffer.from([0, 0, 0, entries.length]), ...entries.map(([kind, who]) => Buffer.concat([Buffer.from([0, 0, 0, kind, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, who.length]), Buffer.from(who.padEnd(Math.ceil(who.length / 4) * 4, '\0'))]))]).toString('hex');
    const cases: Array<[string, string, string | null, 'refuses' | 'writes' | 'warns']> = [
      ['/mnt/share', 'cifs //server/share rw,uid=1000,dir_mode=0700', null, 'refuses'], ['/mnt/share', 'smb3 //server/share rw,dir_mode=0700', null, 'refuses'], ['/mnt/share', 'nfs4 server:/x rw', null, 'refuses'],
      ['/mnt/share', 'fuse.sshfs me@host:/x rw,user_id=0', null, 'refuses'], ['/mnt/c', '9p C:\\134 rw', null, 'refuses'], ['/host', 'virtiofs share rw', null, 'refuses'], ['/usb', 'fuseblk /dev/sdb1 rw,allow_other', null, 'refuses'],
      ['/data', 'zfs pool rw', list([0, 'OWNER@'], [0, 'EVERYONE@']), 'refuses'], ['/data', 'zfs pool rw', list([0, 'OWNER@'], [1, 'EVERYONE@']), 'writes'],
      ['/usb', 'fuseblk /dev/sdb1 rw,allow_other,default_permissions', null, 'writes'], ['/data', 'ext4 /dev/sdb1 rw', null, 'writes'], ['/', '9p root rw', null, 'writes'], ['/', 'overlay overlay rw', null, 'writes'], ['', '', null, 'warns'],
    ];
    for (const [index, [at, disk, entries, answer]] of cases.entries()) {
      const folder = join(m.root, `disk-${index}`);
      const hooked = `import builtins,errno,io,os,re,runpy,sys\nreal=open\ndef other(path,*a,**k):\n  if path!='/proc/self/mountinfo': return real(path,*a,**k)\n  if not ${JSON.stringify(at)}: raise OSError(13,'Permission denied')\n  with real(path) as f: return io.StringIO(re.sub(r'(?m)^(\\S+ \\S+ \\S+ \\S+) \\S+(.*) - .*',lambda m: m[1]+' '+${JSON.stringify(at)}+m[2]+' - '+${JSON.stringify(disk)},f.read()))\nbuiltins.open=other\ndef listed(place,name):\n  if name=='system.nfs4_acl_xdr' and ${JSON.stringify(entries ?? '')}: return bytes.fromhex(${JSON.stringify(entries ?? '')})\n  raise OSError(errno.ENODATA,'none')\nos.getxattr=listed\nsys.argv=sys.argv[1:]\nrunpy.run_path(sys.argv[0],run_name='__main__')`;
      const done = spawnSync('python3', ['-I', '-c', hooked, SCRIPT, file, saved, folder], { env, encoding: 'utf8' });
      expect([disk, done.status, existsSync(`${folder}.unfinished`), existsSync(folder) ? readFileSync(join(folder, 'a'), 'utf8') : null, done.stderr.includes('others can read files on that disk'), done.stdout.includes("can't tell whether others can read files on that disk")])
        .toEqual([disk, answer === 'refuses' ? 1 : 0, false, answer === 'refuses' ? null : 'value of a', answer === 'refuses', answer === 'warns']);
    }
  }, 60_000);

  test.skipIf(process.platform !== 'darwin')('in a folder whose access list opens everything in it, the script writes nothing', async () => {
    const { m, key, bundle, hash } = await filled();
    const shared = join(m.root, 'shared'); mkdirSync(shared, { mode: 0o700 });
    expect(spawnSync('/bin/chmod', ['+a', 'everyone allow read,search,list,file_inherit,directory_inherit', shared]).status).toBe(0);
    const [file, saved, folder] = [bundle, saveAs(m, Buffer.from(key)), join(shared, 'opened')], run = (): { status: number | null; stderr: string } => spawnSync('python3', ['-I', SCRIPT, file, saved, folder, hash], { env: { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home }, encoding: 'utf8' });
    const refused = run();
    expect([refused.status, readdirSync(shared), refused.stderr.includes('others can read files on that disk')]).toEqual([1, [], true]);
    expect(spawnSync('/bin/chmod', ['-N', shared]).status).toBe(0);
    expect([run().status, readdirSync(shared)]).toEqual([0, ['opened']]);
  }, 60_000);

  test('stops before it writes when the key, the hash, the folder or a program is not right', async () => {
    const { m, key, bundle, hash } = await filled();
    const refused = (ran: Ran, text: string): void => { expect(ran.out).toContain(text); expect([ran.ok, ran.made]).toEqual([false, false]); };
    refused(script(m, bundle, await newIdentity()), 'age could not open it');
    refused(script(m, bundle, key.slice(0, -1)), 'Stopped:');
    const taken_key = script(m, bundle, key); expect(taken_key.out).not.toContain('Other accounts');
    refused(script(m, bundle, 'AGE-SECRET-KEY-1SYNTHETIC'), 'does not hold one recovery key');
    refused(script(m, bundle, ''), 'does not hold one recovery key');
    refused(script(m, bundle, key, { sha: `${hash.slice(0, -1)}${hash.endsWith('0') ? '1' : '0'}` }), 'does not have the SHA-256 that you saved');
    refused(script(m, bundle, key, { sha: '' }), 'does not have the SHA-256 that you saved');
    refused(script(m, join(m.root, 'nowhere'), key), 'the backup could not be read');
    expect(script(m, bundle, key, { sha: `${hash.toUpperCase()}\n` }).ok).toBe(true);

    const taken = join(m.root, 'taken'); mkdirSync(taken); writeFileSync(join(taken, 'crlf'), 'mine');
    const file = join(m.root, 'a-file'); writeFileSync(file, 'mine');
    for (const folder of [taken, file]) {
      const before = tree(folder);
      expect(script(m, bundle, key, { folder }).out).toContain('already exists');
      expect(tree(folder)).toBe(before);
    }
    const python = dirname(Bun.which('python3')!);
    const bin = join(m.root, 'bin'); mkdirSync(bin);
    if (!existsSync(join(python, 'age'))) refused(script(m, bundle, key, { path: python }), 'age is not installed');
    for (const version of ['v1.1.1', '1.2.0', '(devel)']) {
      writeFileSync(join(bin, 'age'), `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
      refused(script(m, bundle, key, { path: `${bin}${delimiter}${python}` }), 'needs age 1.3 or later');
    }
    const folder = join(m.root, 'mode'); script(m, bundle, key, { folder });
    expect([statSync(folder).mode & 0o777, ...new Set(readdirSync(folder).map(name => statSync(join(folder, name)).mode & 0o777))]).toEqual([0o700, 0o600]);
  }, 60_000);
});

describe.skipIf(!AGE && !REQUIRED)('a folder on the way that another user could change', () => {
  const ready = async (): Promise<{ m: Machine; mine: string; open: string; run: (folder: string) => Ran }> => {
    const m = machine(), { key } = await m.init(), bundle = join(m.root, 'copies', 'store.age'), mine = join(m.root, 'mine'), open = join(m.root, 'open');
    await m.run(['put', 'deploy', '--type', 'secret_file', '--stdin'], piped('synthetic value of a deploy file 5521'));
    expect((await m.run(['backup', '--out', bundle])).exit).toBe(0);
    for (const [path, mode] of [[mine, 0o700], [open, 0o777]] as const) { mkdirSync(path); chmodSync(path, mode); }
    return { m, mine, open, run: folder => script(m, bundle, key, { folder }) };
  };

  test('stops the script before it writes, also behind links, and the message names it', async () => {
    const { m, mine, open, run } = await ready();
    mkdirSync(join(open, 'below'), { mode: 0o700 }); symlinkSync(mine, join(open, 'link')); symlinkSync(join(open, 'link'), join(mine, 'own')); symlinkSync('../open/../mine', join(mine, 'around'));
    for (const way of [open, join(open, 'below'), join(open, 'link'), join(mine, 'own'), join(mine, 'around')]) {
      const before = tree(m.root).split('\n').filter(row => !row.includes('saved-')), done = run(join(way, 'opened'));
      expect([way, done.ok, done.out.includes('another user of this computer can change') && done.out.includes('/open,') && done.out.includes('Nothing was written')]).toEqual([way, false, true]);
      expect(tree(m.root).split('\n').filter(row => !row.includes('saved-'))).toEqual(before);
    }
  }, 60_000);

  test('a folder such as /tmp, a link of my own and a missing folder work as before', async () => {
    const { m, mine, open, run } = await ready();
    chmodSync(open, 0o1777); symlinkSync(mine, join(m.root, 'own'));
    for (const folder of [join(open, 'opened'), join(m.root, 'own', 'opened')]) expect([run(folder), readdirSync(folder)]).toMatchObject([{ ok: true }, ['deploy']]);
    const missing = run(join(mine, 'not', 'there'));
    expect([missing.ok, missing.out.includes('Nothing was written')]).toEqual([false, true]);
  }, 60_000);

  test('says where the files really are, also when a link was changed while it wrote', async () => {
    const { m, mine, run } = await ready(), here = realpathSync(mine), own = join(realpathSync(m.root), 'own'), other = join(m.root, 'other');
    const straight = run(join(here, 'opened'));
    expect([straight.ok, straight.out.includes(`The files are in ${here}/opened.`), straight.out.includes('not the path that you typed')]).toEqual([true, true, false]);
    symlinkSync(here, own); mkdirSync(other);
    const linked = run(join(own, 'linked'));
    expect([linked.ok, linked.out.includes(`The files are in ${here}/linked.`), linked.out.includes('not the path that you typed')]).toEqual([true, true, true]);
    const swapped = `import os,runpy,sys\ndef hook(event,args):\n  if event=='os.rename' and os.readlink(${JSON.stringify(own)})!=${JSON.stringify(other)}: os.unlink(${JSON.stringify(own)}); os.symlink(${JSON.stringify(other)},${JSON.stringify(own)})\nsys.addaudithook(hook)\nsys.argv=sys.argv[1:]\nrunpy.run_path(sys.argv[0],run_name='__main__')`;
    const done = spawnSync('python3', ['-I', '-c', swapped, SCRIPT, join(m.root, 'copies', 'store.age'), join(m.root, 'recovery.key'), join(own, 'late')], { encoding: 'utf8', env: { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}` } });
    expect([done.status, done.stdout.includes(`The files are in ${here}/late.`), done.stdout.includes('not the path that you typed'), readdirSync(join(here, 'late')), readdirSync(other)]).toEqual([0, true, true, ['deploy'], []]);
  }, 60_000);

  const team = process.getgroups!().find(group => group !== 0 && group !== process.getuid!());
  test.skipIf(process.platform !== 'linux' || team === undefined)('a group that may hold others never goes by in silence', async () => {
    const { m, run } = await ready(), at = join(m.root, 'team');
    mkdirSync(at); chownSync(at, -1, team!); chmodSync(at, 0o775);
    const done = run(join(at, 'opened'));
    expect([done.out.includes(done.ok ? 'can\'t tell whether another user' : 'another user of this computer can change'), done.out.includes('directly in /tmp')]).toEqual([true, true]);
  }, 60_000);

  test('works in a folder that hands its group on to new folders', async () => {
    const { mine, run } = await ready(), folder = join(mine, 'opened');
    chmodSync(mine, 0o2700);
    expect([run(folder), readdirSync(folder), statSync(folder).mode & 0o777]).toMatchObject([{ ok: true }, ['deploy'], 0o700]);
  }, 60_000);

  test('what the script cannot find out gives a line and does not stop it', async () => {
    const { m, mine, run } = await ready(), folder = join(mine, 'opened');
    const real = readFileSync(SCRIPT, 'utf8'), at = join(m.root, 'blind.py'), blind = real.replace('def changeable(path):', 'def changeable(path):\n    raise OSError');
    expect(blind).not.toBe(real);
    writeFileSync(at, blind);
    const saved = readdirSync(m.root).find(name => name === 'recovery.key')!, done = spawnSync('python3', ['-I', at, join(m.root, 'copies', 'store.age'), join(m.root, saved), folder], { encoding: 'utf8', env: { PATH: `${dirname(AGE!)}${delimiter}${process.env.PATH}` } });
    expect([done.status, done.stdout.includes('can\'t tell whether another user'), readdirSync(folder)]).toEqual([0, true, ['deploy']]);
    expect(run(join(mine, 'again')).out).not.toContain('can\'t tell whether');
  }, 60_000);
});
