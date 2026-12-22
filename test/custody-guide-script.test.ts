/** The script that the guide publishes for an owner without gbrain has to answer exactly as gbrain does. */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { writeBackupArchive } from '../src/core/backup/archive.ts';
import { openBundle } from '../src/core/custody/bundle.ts';
import { authKeyOf, newIdentity, openEnvelope, recipientOf, sealEnvelope } from '../src/core/custody/envelope.ts';
import { parseRecoveryKey } from '../src/core/custody/keys.ts';
import { cleanMachines, findLeaks, hasSshKeygen, machine, piped, sshKey, tree, type Machine } from './helpers/custody-home.ts';

afterEach(cleanMachines);
const SCRIPT = join(import.meta.dir, '..', 'docs', 'guides', 'open-custody-backup.py');
const AGE = process.env.GBRAIN_TEST_AGE_BIN;
const REQUIRED = process.env.GBRAIN_TEST_AGE_REQUIRE === '1';
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

interface Ran { ok: boolean; out: string; files: Record<string, Buffer>; made: boolean }
function script(m: Machine, backup: string, key: string, options: { sha?: string; folder?: string; path?: string } = {}): Ran {
  const keyFile = join(m.root, `saved-${randomBytes(4).toString('hex')}.key`);
  writeFileSync(keyFile, key, { mode: 0o600 });
  const folder = options.folder ?? join(m.root, `opened-${randomBytes(4).toString('hex')}`);
  const done = spawnSync('python3', ['-I', SCRIPT, backup, keyFile, folder, ...(options.sha === undefined ? [] : [options.sha])], { encoding: 'utf8', env: { PATH: options.path ?? `${dirname(AGE!)}${delimiter}${process.env.PATH}`, HOME: m.home } });
  const made = options.folder === undefined && existsSync(folder);
  return { ok: done.status === 0, out: `${done.stdout}${done.stderr}`, made, files: made ? Object.fromEntries(readdirSync(folder).map(name => [name, readFileSync(join(folder, name))])) : {} };
}
/** What gbrain itself reads from the same bytes, under the names that the script gives. */
async function gbrain(bytes: Buffer, key: string): Promise<Record<string, string> | null> {
  try {
    const { entries } = await openBundle(bytes, await parseRecoveryKey(Buffer.from(key)));
    const named = new Set<string>();
    return Object.fromEntries(entries.map(({ entry, document }) => {
      const plain = (entry.role === 'current' || entry.role === 'live') && !named.has(entry.id); named.add(entry.id);
      return [plain ? entry.id : `${entry.id}.${entry.role}.${entry.version_id}`, sha(document.value ?? Buffer.from(document.text))];
    }));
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
async function archive(m: Machine, files: Record<string, Uint8Array>): Promise<string> {
  const folder = join(m.root, `parts-${randomBytes(4).toString('hex')}`); mkdirSync(folder, { recursive: true });
  const inputs = Object.entries(files).map(([path, bytes], index) => { const file = join(folder, String(index)); writeFileSync(file, bytes); return { path, file }; });
  const output = join(m.root, `archive-${randomBytes(4).toString('hex')}`);
  await writeBackupArchive(output, { kind: 'synthetic' }, inputs);
  return output;
}

describe.skipIf(!AGE && !REQUIRED)('the script in the guide and gbrain give the same answer', () => {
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
    for (const [id, value] of Object.entries(values)) {
      const sealed = readFileSync(join(m.creds, `${id}.yaml.age`));
      styles.add(/^value[^\n]*?:(?: \|\d?[-+]?)?/m.exec((await openEnvelope('credential', sealed, authKeyOf(key), key)).toString('utf8'))![0]);
      const one = script(m, join(m.creds, `${id}.yaml.age`), key);
      expect([id, digests(one)]).toEqual([id, { [id]: sha(value) }]);
    }
    expect([...styles].sort()).toEqual(['value: |', 'value: |+', 'value: |-', 'value: |2', 'value: |2+', 'value: |2-', 'value_base64:']);

    const other = machine(); const theirs = await other.init();
    await other.run(['put', 'theirs', '--type', 'secret_file', '--stdin'], piped('synthetic of another machine'));
    await other.run(['backup', '--out', join(other.root, 'o', 'b.age')]);
    const whole = await archive(m, { 'database.tar': randomBytes(3_000_000), 'credentials/bundle.age': bytes, 'credentials/pending/cb_0123456789abcdef.age': readFileSync(join(other.root, 'o', 'b.age')), 'config.json': Buffer.from('{}') });
    for (const saved of [hash, sha(readFileSync(whole))]) {
      const read = script(m, whole, key, { sha: saved });
      expect(digests(read)).toEqual(expected);
      expect(read.out).toContain('Not opened: the kept backup cb_0123456789abcdef');
      expect(read.out).toContain('not the memory');
      expect(read.out).not.toContain('No saved SHA-256');
    }
    const kept = script(m, await archive(m, { 'credentials/pending/cb_0123456789abcdef.age': readFileSync(join(other.root, 'o', 'b.age')) }), theirs.key);
    expect(Object.keys(kept.files)).toEqual([expect.stringMatching(/^theirs\.kept\.cu_[0-9a-f]{16}$/)]);
    expect(Object.values(kept.files)[0]!.toString()).toBe('synthetic of another machine');
  }, 120_000);

  test('names what a backup was made without', async () => {
    const { m, key } = await filled();
    writeFileSync(join(m.creds, 'crlf.yaml.age'), 'damaged');
    const partial = join(m.root, 'out', 'partial.age');
    expect((await m.run(['backup', '--out', partial])).exit).toBe(1);
    const ran = script(m, partial, key);
    expect(ran.ok).toBe(true);
    expect(ran.out).toContain('Missing from this backup: crlf (damaged)');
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
    const renamed = (id: string) => ({ ...body, entries: [{ ...first, id }] });
    const inner = (await openEnvelope('credential', Buffer.from(first.sealed_b64, 'base64'), mine, key)).toString('utf8');
    const machineKey = JSON.parse(readFileSync(join(m.custody, 'state.json'), 'utf8')).machine_key.recipient;
    const credential = async (text: string, auth = mine) => pack({ ...body, entries: [{ ...first, sealed_b64: (await sealEnvelope('credential', Buffer.from(text), auth, [machineKey, recipient])).toString('base64') }] });
    const forger = authKeyOf(await newIdentity());
    const bad: Record<string, Buffer> = {
      'first byte': flip(0), header: flip(60), middle: flip(good.length >> 1), 'last byte': flip(good.length - 1), 'cut in the middle': good.subarray(0, good.length >> 1), 'cut by one': good.subarray(0, -1), 'one more byte': Buffer.concat([good, Buffer.from('x')]), empty: Buffer.alloc(0),
      'not encrypted': Buffer.from(JSON.stringify(body)), 'made with the public key only': await pack(body, forger), 'one credential made with the public key only': await credential(inner, forger),
      'broken JSON': await pack('{"version":1,'), 'not an object': await pack('[]'), 'no entries list': await pack({ ...body, entries: null }), 'broken base64': await pack({ ...body, entries: [{ ...first, sealed_b64: `!${first.sealed_b64}` }] }), 'cut credential': await pack({ ...body, entries: [{ ...first, sealed_b64: first.sealed_b64.slice(0, 400) }] }),
      'the same credential twice': await pack({ ...body, entries: [first, first] }),
      'path in a name': await pack(renamed('../../x')), 'absolute path': await pack(renamed('/tmp/x')), 'option as a name': await pack(renamed('-o')), 'line break in a name': await pack(renamed('a\nb')), 'shell characters in a name': await pack(renamed('$(touch x);`id`')), 'another name inside': await pack(renamed('other')),
      'path in both names': await credential(inner.replace(/^id: .*$/m, 'id: ../../x')), 'no value': await credential(inner.replace(/^value_base64: .*\n/m, '')), 'broken value': await credential(inner.replace(/^value_base64: /m, 'value_base64: !')), 'wrong size': await credential(inner.replace(/^ {2}size: \d+$/m, '  size: 4')), 'no section of its own': await credential(inner.replace(/^gbrain:\n[^]*$/m, '')),
    };
    for (const [what, bytes] of Object.entries(bad)) {
      const file = join(m.root, 'bad.age'); writeFileSync(file, bytes);
      const before = tree(m.root).split('\n').length;
      const ran = script(m, file, key);
      expect([what, ran.ok, ran.made, await gbrain(bytes, key)]).toEqual([what, false, false, null]);
      expect([what, ran.out]).toEqual([what, expect.stringMatching(/^Stopped: .* Nothing was written\.\n$/)]);
      expect([what, tree(m.root).split('\n').length]).toEqual([what, before + 1]);
      if (what !== 'empty' && what !== 'first byte') {
        const whole = await archive(m, { 'credentials/bundle.age': bytes, database: Buffer.from('x') });
        expect([what, 'in an archive', script(m, whole, key).ok]).toEqual([what, 'in an archive', false]);
      }
    }
    const allowed = readdirSync(join(m.root, 'k')).map(name => join(m.root, 'k', name));
    expect(findLeaks(m.root, Object.values(values).filter(item => item.length > 24), allowed)).toEqual([]);

    const whole = readFileSync(await archive(m, { database: randomBytes(100), 'credentials/bundle.age': good }));
    for (const [what, bytes] of Object.entries({ 'cut archive': whole.subarray(0, -1), 'changed archive': Buffer.concat([whole.subarray(0, -1), Buffer.from([whole.at(-1)! ^ 1])]), 'cut list': whole.subarray(0, 60), 'no credentials': readFileSync(await archive(m, { database: Buffer.from('x') })) })) {
      const file = join(m.root, 'bad-archive'); writeFileSync(file, bytes);
      expect([what, script(m, file, key)]).toEqual([what, expect.objectContaining({ ok: false, made: false })]);
    }
  }, 180_000);

  test('stops before it writes when the key, the hash, the folder or a program is not right', async () => {
    const { m, key, bundle, hash } = await filled();
    const refused = (ran: Ran, text: string): void => { expect(ran.out).toContain(text); expect([ran.ok, ran.made]).toEqual([false, false]); };
    refused(script(m, bundle, await newIdentity()), 'age could not open it');
    refused(script(m, bundle, key.slice(0, -1)), 'Stopped:');
    refused(script(m, bundle, 'AGE-SECRET-KEY-1SYNTHETIC'), 'does not hold one recovery key');
    refused(script(m, bundle, ''), 'does not hold one recovery key');
    refused(script(m, bundle, key, { sha: `${hash.slice(0, -1)}${hash.endsWith('0') ? '1' : '0'}` }), 'does not have the SHA-256 that you saved');
    refused(script(m, bundle, key, { sha: '' }), 'does not have the SHA-256 that you saved');
    refused(script(m, join(m.root, 'nowhere'), key), 'could not be read');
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
