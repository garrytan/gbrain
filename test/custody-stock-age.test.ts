import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { recipientOf } from '../src/core/custody/envelope.ts';
import { cleanMachines, hasSshKeygen, machine, piped, sshKey, tree, type Machine } from './helpers/custody-home.ts';

afterEach(cleanMachines);
const AGE = process.env.GBRAIN_TEST_AGE_BIN;
const REQUIRED = process.env.GBRAIN_TEST_REQUIRE_AGE === '1';

test.skipIf(!REQUIRED)('this lane has the pinned age program', () => {
  expect(spawnSync(AGE ?? '', ['--version'], { encoding: 'utf8' }).stdout?.trim()).toBe('v1.4.0');
});

const open = (m: Machine, keyFile: string, sealed: string): { ok: boolean; bytes: Buffer } => {
  const out = join(m.root, `plain-${randomBytes(4).toString('hex')}`);
  const done = spawnSync(AGE!, ['-d', '-i', keyFile, '-o', out, sealed]);
  return { ok: done.status === 0, bytes: done.status === 0 ? readFileSync(out) : Buffer.alloc(0) };
};
const saveKey = (m: Machine, key: string): string => { const path = join(m.root, 'saved.key'); writeFileSync(path, `${key}\n`, { mode: 0o600 }); return path; };
/** What an owner does by hand: drop the first line, then read the value out of the YAML. */
const valueIn = (plain: Buffer): Buffer => {
  const file = yaml.load(plain.subarray(plain.indexOf(0x0a) + 1).toString('utf8')) as Record<string, any>;
  return file.value_base64 !== undefined ? Buffer.from(file.value_base64, 'base64') : Buffer.from(file.value, 'utf8');
};

describe.skipIf(!AGE && !REQUIRED)('the reference age program, with no gbrain', () => {
  test('opens every credential file and backup that gbrain writes', async () => {
    const m = machine(); const { key } = await m.init();
    const saved = saveKey(m, key);
    const values: Record<string, Buffer> = { binary: randomBytes(150_000), text: Buffer.from('user: alice-example\npassword: "a: b"\n'), short: Buffer.from('x') };
    if (hasSshKeygen) { mkdirSync(join(m.root, 'k')); values.ssh = sshKey(join(m.root, 'k'), ['-t', 'ed25519']); }
    for (const [id, value] of Object.entries(values)) await m.run(['put', id, '--type', id === 'ssh' ? 'ssh_private_key' : 'secret_file', '--stdin'], piped(value));
    await m.run(['put', 'short', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('newer'));
    values.short = Buffer.from('newer');
    for (const [id, value] of Object.entries(values)) expect([id, valueIn(open(m, saved, join(m.creds, `${id}.yaml.age`)).bytes).equals(value)]).toEqual([id, true]);
    for (const name of readdirSync(join(m.custody, 'versions'))) expect(valueIn(open(m, saved, join(m.custody, 'versions', name)).bytes).toString()).toBe('x');

    const bundle = join(m.root, 'out', 'b.age');
    await m.run(['backup', '--out', bundle]);
    const plain = open(m, saved, bundle).bytes;
    expect(plain.subarray(0, 24).toString()).toBe('gbrain-custody/2 bundle ');
    const body = JSON.parse(plain.subarray(plain.indexOf(0x0a) + 1).toString('utf8'));
    expect(body.entries.length).toBe(Object.keys(values).length + 1);
    const current = body.entries.filter((item: { role: string }) => item.role === 'current');
    expect(Object.fromEntries(current.map((entry: { id: string; value_b64: string }) => [entry.id, createHash('sha256').update(Buffer.from(entry.value_b64, 'base64')).digest('hex')])))
      .toEqual(Object.fromEntries(Object.entries(values).map(([id, value]) => [id, createHash('sha256').update(value).digest('hex')])));
  });

  test('opens nothing with the machine key alone in a backup, or with another recovery key', async () => {
    const m = machine(); await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('x'));
    const bundle = join(m.root, 'out', 'b.age');
    await m.run(['backup', '--out', bundle]);
    const machineKey = join(m.keys, readdirSync(m.keys)[0]!);
    expect(open(m, machineKey, bundle).ok).toBe(false);
    expect(open(m, machineKey, join(m.creds, 'a.yaml.age')).ok).toBe(true);
    const other = machine(); const { keyFile } = await other.init();
    expect([open(m, keyFile, bundle).ok, open(m, keyFile, join(m.creds, 'a.yaml.age')).ok]).toEqual([false, false]);
  });

  test('cannot forge a backup from the public key', async () => {
    const m = machine(); const { key } = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('x'));
    const bundle = join(m.root, 'out', 'b.age');
    await m.run(['backup', '--out', bundle]);
    const plain = open(m, saveKey(m, key), bundle).bytes.toString('latin1');
    const seal = async (text: string): Promise<string> => {
      const from = join(m.root, 'forged.txt'), to = join(m.root, 'forged.age');
      writeFileSync(from, Buffer.from(text, 'latin1'));
      expect(spawnSync(AGE!, ['-r', await recipientOf(key), '-o', to, from]).status).toBe(0);
      return to;
    };
    const b = machine(); const before = tree(b.root);
    const forged = await b.run(['restore', await seal(plain.replace(/ [0-9a-f]{64}\n/, ` ${'a'.repeat(64)}\n`)), '--recovery-key-stdin'], piped(key));
    expect(forged.json.code).toBe('custody_damaged');
    expect(tree(b.root)).toBe(before);
    expect((await b.run(['restore', await seal(plain), '--recovery-key-stdin'], piped(key))).json.new).toEqual(['a']);
  });
});
