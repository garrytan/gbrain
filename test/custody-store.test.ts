import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nearlyFull } from '../src/core/custody/state.ts';
import { cleanMachines, findLeaks, hasSshKeygen, machine, memoryStorage, owner, piped, printed, sshKey, tree, type Machine } from './helpers/custody-home.ts';

afterEach(() => { cleanMachines(); printed.length = 0; });

const file = (m: Machine, name: string, bytes: Uint8Array, mode = 0o600): string => { const path = join(m.root, name); writeFileSync(path, bytes, { mode }); chmodSync(path, mode); return path; };
async function back(m: Machine, id: string, key: string, more: string[] = []): Promise<Buffer> {
  const out = join(m.root, `out-${randomBytes(4).toString('hex')}`);
  const done = await m.run(['get', id, '--recovery-key-stdin', '--out', out, ...more], piped(key));
  if (done.exit !== 0) throw new Error(done.out);
  return readFileSync(out);
}

describe('custody init', () => {
  test('creates both keys apart from the store, and prints neither', async () => {
    const m = machine();
    const { key, keyFile } = await m.init();
    const [name] = readdirSync(m.keys);
    const machineKey = readFileSync(join(m.keys, name!), 'utf8').trim();
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(m.keys, name!)).mode & 0o777).toBe(0o600);
    expect(statSync(m.keys).mode & 0o777).toBe(0o700);
    expect(printed.join('')).not.toContain(key);
    expect(printed.join('')).not.toContain(machineKey);
    expect(findLeaks(m.gbrain, [Buffer.from(key), Buffer.from(machineKey)])).toEqual([]);
    const again = await m.run(['init', '--recovery-out', join(m.root, 'second.key')]);
    expect([again.exit, again.json.code]).toEqual([2, 'custody_already_initialized']);
    expect(existsSync(join(m.root, 'second.key'))).toBe(false);
  });

  test('warns above 80% of the versions and of the credentials, not at it', async () => {
    const m = machine(); await m.init();
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('one'));
    const state = m.state(), [entry] = state.credentials;
    const credentials = (count: number) => nearlyFull({ ...state, credentials: Array.from({ length: count }, (_, index) => ({ ...entry, id: `c${index}` })) });
    const versions = (count: number) => nearlyFull({ ...state, credentials: [{ ...entry, previous: Array.from({ length: count - 1 }, () => entry.current) }] });
    expect([credentials(800), versions(800)]).toEqual([null, null]);
    expect(credentials(801)).toMatchObject({ percent: 80 });
    expect(versions(801)).toMatchObject({ limit: 'versions', percent: 80, largest: [{ id: 'one' }] });
  });

  test.skipIf(!existsSync('/dev/shm'))('lets a key and a value go to memory-backed storage, and a backup not', async () => {
    const m = machine(), folder = mkdtempSync('/dev/shm/custody-test-');
    try {
      expect((await m.run(['init', '--recovery-out', join(folder, 'r.key')])).exit).toBe(0);
      await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('a value that is short-lived'));
      expect((await m.run(['get', 'one', '--out', join(folder, 'one')], owner)).exit).toBe(0);
      expect(readFileSync(join(folder, 'one'), 'utf8')).toBe('a value that is short-lived');
      expect((await m.run(['backup', '--out', join(folder, 'b.age')])).json.code).toBe('custody_destination_unsafe');
      expect(readdirSync(folder).sort()).toEqual(['one', 'r.key']);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });

  test('refuses key paths inside gbrain, Git and existing files, and writes nothing', async () => {
    const m = machine();
    mkdirSync(join(m.root, 'repo', '.git'), { recursive: true });
    const before = tree(m.root);
    for (const args of [
      ['--recovery-out', join(m.gbrain, 'r.key')], ['--recovery-out', join(m.root, 'repo', 'r.key')], ['--recovery-out', join(m.root, 'repo', 'r.key'), '--allow-git-destination'],
      ['--recovery-out', '-'], ['--recovery-out', '/dev/stdout'], ['--recovery-out', join(m.root, 'r.key'), '--machine-key', join(m.root, 'repo', 'm.key'), '--allow-git-destination'], ['--recovery-out', join(m.root, 'r.key'), '--machine-key', join(m.gbrain, 'm.key')],
    ]) {
      const done = await m.run(['init', ...args]);
      expect([done.exit, done.json.code]).toEqual([2, 'custody_destination_unsafe']);
    }
    rmSync(m.gbrain, { recursive: true, force: true });
    expect(tree(m.root)).toBe(before);
  });
});

describe('custody put and get', () => {
  test('gives back exact bytes for every kind of content', async () => {
    const m = machine();
    const { key } = await m.init();
    const all = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
    const cases: Record<string, Buffer> = {
      bytes: all, one: Buffer.from('x'), newline: Buffer.from('\n'), newlines: Buffer.from('a\n\n\n'), bom: Buffer.from('\ufefftoken\n'), crlf: Buffer.from('a\r\nb\r\n'), bare: Buffer.from('no final newline'),
      indented: Buffer.from('  leading\n\n   more \n'), yaml: Buffer.from('no: yes\n- &a *b !!str 0123\n# c\n---\n...\n'), unicode: Buffer.from('päss wörd \u2028 \u0085 🔑\n'), tab: Buffer.from('\tkey\tvalue \n'), hash: Buffer.from('#only a comment'),
      invalid: Buffer.from([0xff, 0xfe, 0x41, 0xc3]), short: Buffer.from('x\n'.repeat(5000)), s65535: randomBytes(65535), s65536: randomBytes(65536), s65537: randomBytes(65537), full: randomBytes(1_048_576),
    };
    for (const [id, bytes] of Object.entries(cases)) {
      const done = await m.run(['put', id.toLowerCase(), '--type', 'secret_file', '--stdin'], piped(bytes));
      expect([id, done.exit]).toEqual([id, 0]);
      expect([id, (await back(m, id.toLowerCase(), key)).equals(bytes)]).toEqual([id, true]);
    }
  }, 60_000);

  test('keeps the file mode, with group and others removed unless asked', async () => {
    const m = machine();
    const { key } = await m.init();
    for (const mode of [0o600, 0o400, 0o644]) expect((await m.run(['put', `m${mode.toString(8)}`, '--type', 'secret_file', '--from-file', file(m, `f${mode}`, Buffer.from('v'), mode)])).exit).toBe(0);
    const modeOf = async (id: string, more: string[] = []) => { const out = join(m.root, `${id}${more.length}`); await m.run(['get', id, '--recovery-key-stdin', '--out', out, ...more], piped(key)); return statSync(out).mode & 0o777; };
    expect([await modeOf('m600'), await modeOf('m400'), await modeOf('m644'), await modeOf('m644', ['--exact-mode'])]).toEqual([0o600, 0o400, 0o600, 0o644]);
  });

  test.skipIf(!hasSshKeygen)('stores every private key format exactly, and a restored key still works', async () => {
    const m = machine();
    const { key } = await m.init();
    const folder = join(m.root, 'made'); mkdirSync(folder);
    const kinds: Record<string, [string[], string?]> = {
      ed25519: [['-t', 'ed25519']], rsa: [['-t', 'rsa', '-b', '2048']], ecdsa: [['-t', 'ecdsa', '-b', '384']], pkcs1: [['-t', 'rsa', '-b', '2048', '-m', 'PEM']], pkcs8: [['-t', 'ecdsa', '-m', 'PKCS8']],
      locked: [['-t', 'ed25519'], 'phrase'], 'locked-pem': [['-t', 'rsa', '-b', '2048', '-m', 'PEM'], 'phrase'], 'locked-pkcs8': [['-t', 'rsa', '-b', '2048', '-m', 'PKCS8'], 'phrase'],
    };
    for (const [id, [args, phrase]] of Object.entries(kinds)) {
      const made = sshKey(folder, args, phrase);
      for (const [suffix, bytes] of [['', made], ['-crlf', Buffer.from(made.toString().replace(/\n/g, '\r\n'))], ['-bare', Buffer.from(made.toString().trimEnd())]] as const) {
        const done = await m.run(['put', id + suffix, '--type', 'ssh_private_key', '--stdin'], piped(bytes));
        expect([id + suffix, done.exit]).toEqual([id + suffix, 0]);
        expect((await back(m, id + suffix, key)).equals(bytes)).toBe(true);
        expect(done.json.entry.ssh_passphrase_protected).toBe(phrase !== undefined);
        if (suffix === '') {
          const path = file(m, `check-${id}`, bytes);
          const print = spawnSync('ssh-keygen', ['-lf', path], { encoding: 'utf8' }).stdout.split(' ')[1];
          if (bytes.includes('OPENSSH')) expect(done.json.entry.public_fingerprint).toBe(print);
        }
      }
      for (const bad of [made.subarray(0, made.length - 40), Buffer.from(made.toString().split('\n').filter((_, line) => line !== 3).join('\n')), Buffer.concat([Buffer.from('note\n'), made]), readFileSync(join(folder, `k${readdirSync(folder).length - 2}.pub`))]) {
        const refused = await m.run(['put', 'bad', '--type', 'ssh_private_key', '--stdin'], piped(bad));
        expect([id, refused.exit, refused.json.code]).toEqual([id, 2, 'custody_input_invalid']);
      }
    }
  }, 120_000);

  test('refuses bad input and leaves the store byte-identical', async () => {
    const m = machine();
    await m.init();
    const before = tree(m.gbrain);
    const canary = `Canary-${randomBytes(16).toString('hex')} x`;
    const cases: Array<[string[], Uint8Array]> = [
      [['put', 'empty', '--type', 'secret_file', '--stdin'], Buffer.alloc(0)], [['put', 'big', '--type', 'secret_file', '--stdin'], Buffer.alloc(1_048_577, 65)], [['put', 'big', '--type', 'ssh_private_key', '--stdin'], Buffer.alloc(65_537, 65)],
      [['put', canary, '--type', 'secret_file', '--stdin'], Buffer.from('v')], [['put', 'a', canary, '--type', 'secret_file', '--stdin'], Buffer.from('v')], [['put', 'a', `--${canary}`, '--stdin'], Buffer.from('v')], [['put', 'a', '--type', canary, '--stdin'], Buffer.from('v')],
      [['put', 'a', `--type=secret_file`, '--stdin', `--mode=${canary}`], Buffer.from('v')], [['put', 'r', '--type', 'rclone_config', '--stdin'], Buffer.from('[drive]\n')], [['put', 'r', '--type', 'rclone_config', '--remote', 'other', '--stdin'], Buffer.from('[drive]\n')],
      [['put', 'v', '--type', 'vault_ref', '--stdin'], Buffer.from('v')], [['put', 'a', '--type', 'secret_file', '--stdin', '--filename', '../x'], Buffer.from('v')], [[canary], Buffer.alloc(0)], [['recovery', canary], Buffer.alloc(0)],
    ];
    for (const [args, bytes] of cases) {
      const done = await m.run(args, piped(bytes));
      expect([args.slice(0, 2).join(' ').replace(canary, '…'), done.exit, done.json.code]).toEqual([args.slice(0, 2).join(' ').replace(canary, '…'), 2, 'custody_input_invalid']);
      expect(done.json.changed).toBe('nothing');
      expect(done.json.fix).not.toMatch(/--(accept-loss|replace|start-over|allow-)/);
    }
    expect(printed.join('')).not.toContain(canary.slice(0, 20));
    expect(tree(m.gbrain)).toBe(before);
    const leaked = await m.run(['put', 'a', 'AGE-SECRET-KEY-PQ-1ABC', '--stdin'], piped('v'));
    expect(leaked.json.message).toContain('treat it as exposed');
  });

  test('replacing keeps the older version, and refuses to lose one with no backup', async () => {
    const m = machine();
    const { key } = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('first'));
    expect((await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('x'))).json.code).toBe('custody_exists');
    const refused = await m.run(['put', 'a', '--type', 'secret_file', '--stdin', '--replace'], piped('second'));
    expect([refused.exit, refused.json.code]).toEqual([3, 'custody_unprotected_loss']);
    expect((await back(m, 'a', key)).toString()).toBe('first');
    expect((await m.run(['put', 'a', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('second'))).json.replaced).toBe(true);
    expect((await back(m, 'a', key)).toString()).toBe('second');
    expect((await back(m, 'a', key, ['--previous'])).toString()).toBe('first');
    expect((await m.run(['put', 'a', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('third'))).exit).toBe(0);
    expect((await back(m, 'a', key, ['--previous'])).toString()).toBe('second');
    expect(readdirSync(join(m.custody, 'versions')).length).toBe(1);
  });

  test('get needs a yes from the owner or the recovery key', async () => {
    const m = machine();
    const { key } = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('value'));
    const out = join(m.root, 'out');
    expect((await m.run(['get', 'a', '--out', out])).json.code).toBe('custody_owner_needed');
    expect((await m.run(['get', 'a', '--out', out], { person: true, ask: async () => 'no' })).json.code).toBe('custody_owner_needed');
    expect(existsSync(out)).toBe(false);
    expect((await m.run(['get', 'a', '--out', out], { person: true, ask: async () => 'yes' })).exit).toBe(0);
    expect((await m.run(['get', 'a', '--out', out, '--recovery-key-stdin'], piped(key))).json.code).toBe('custody_destination_exists');
    writeFileSync(out, 'other');
    expect((await m.run(['get', 'a', '--out', out, '--recovery-key-stdin', '--replace'], piped(key))).exit).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('value');
    symlinkSync(out, join(m.root, 'link'));
    mkdirSync(join(m.root, 'repo', '.git'), { recursive: true });
    for (const path of [join(m.root, 'link'), join(m.gbrain, 'x'), join(m.root, 'repo', 'x'), join(m.custody, 'state.json'), join(m.root, 'recovery.key'), '/dev/null']) {
      expect((await m.run(['get', 'a', '--out', path, '--recovery-key-stdin', '--replace'], piped(key))).json.code).toBe('custody_destination_unsafe');
    }
    expect((await m.run(['get', 'a', '--out', join(m.root, 'repo', 'x'), '--recovery-key-stdin', '--allow-git-destination'], piped(key))).exit).toBe(0);
  });
});

describe('custody keys', () => {
  test('a copy of .gbrain opens nothing without a key, and everything with the recovery key', async () => {
    const a = machine();
    const { key } = await a.init();
    const secret = randomBytes(32);
    await a.run(['put', 'a', '--type', 'secret_file', '--stdin', '--filename', 'hidden-name.txt'], piped(secret));
    const b = machine();
    cpSync(a.gbrain, b.gbrain, { recursive: true });
    rmSync(a.keys, { recursive: true });
    const out = join(b.root, 'out');
    const other = machine(); const wrong = await other.init();
    expect((await b.run(['get', 'a', '--out', out], { person: true, ask: async () => 'yes' })).json.code).toBe('custody_machine_key_missing');
    expect((await b.run(['get', 'a', '--out', out, '--recovery-key-stdin'], piped(wrong.key))).json.code).toBe('custody_recovery_mismatch');
    expect(existsSync(out)).toBe(false);
    expect(findLeaks(b.gbrain, [secret, Buffer.from(key), Buffer.from('hidden-name.txt')])).toEqual([]);
    expect((await back(b, 'a', key)).equals(secret)).toBe(true);
    writeFileSync(join(b.gbrain, 'control'), secret.toString('base64'));
    expect(findLeaks(b.gbrain, [secret])).toEqual([join(b.gbrain, 'control')]);
  });

  test('a new machine key opens everything, and the old one nothing', async () => {
    const m = machine();
    const { key } = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('one'));
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('two'));
    const oldPath = m.state().machine_key.path;
    const before = tree(m.creds);
    rmSync(oldPath);
    expect((await m.run(['put', 'b', '--type', 'secret_file', '--stdin'], piped('x'))).json.code).toBe('custody_machine_key_missing');
    expect((await m.run(['list'])).json.credentials[0].reason).toBe('machine_key_missing');
    expect(tree(m.creds)).toBe(before);
    const done = await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key));
    expect([done.exit, done.json.resealed]).toEqual([0, 2]);
    expect((await back(m, 'a', key, ['--previous'])).toString()).toBe('one');
    const out = join(m.root, 'plain');
    expect((await m.run(['get', 'a', '--out', out], { person: true, ask: async () => 'yes' })).exit).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('two');
  });

  test('an unsafe or foreign machine key is refused with the right fix and never touched', async () => {
    const m = machine(); await m.init();
    const other = machine(); await other.init();
    const { path } = m.state().machine_key;
    const own = readFileSync(path);
    chmodSync(path, 0o644);
    let done = await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('v'));
    expect([done.json.reason, done.json.fix.includes('chmod 600')]).toEqual(['unsafe_permissions', true]);
    writeFileSync(path, readFileSync(other.state().machine_key.path)); chmodSync(path, 0o600);
    done = await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('v'));
    expect([done.json.reason, done.json.fix.includes('chmod')]).toEqual(['mismatch', false]);
    rmSync(path); writeFileSync(join(m.root, 'elsewhere'), own, { mode: 0o600 }); symlinkSync(join(m.root, 'elsewhere'), path);
    done = await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('v'));
    expect([done.json.reason, done.json.fix.includes('chmod')]).toEqual(['not_regular', false]);
  });

  test('rotation works without the old recovery key and retires it for new files only', async () => {
    const m = machine();
    const first = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('one'));
    const bundle = join(m.root, 'old.age');
    await m.run(['backup', '--out', join(m.root, 'b', 'old.age')]);
    const next = join(m.root, 'next.key');
    expect((await m.run(['recovery', 'rotate', '--recovery-out', next])).json.code).toBe('custody_owner_needed');
    const done = await m.run(['recovery', 'rotate', '--recovery-out', next], { person: true, ask: async () => 'yes' });
    expect([done.exit, done.json.previous_recovery_id]).toEqual([0, first.recoveryId]);
    expect((await m.run(['get', 'a', '--out', bundle, '--recovery-key-stdin'], piped(first.key))).json.code).toBe('custody_recovery_mismatch');
    expect((await back(m, 'a', readFileSync(next, 'utf8'))).toString()).toBe('one');
    const b = machine();
    expect((await b.run(['restore', join(m.root, 'b', 'old.age'), '--recovery-key-stdin'], piped(first.key))).json.new).toEqual(['a']);
  });

  test('a changed setting, a loose file or a missing record stops every command', async () => {
    const m = machine();
    const { key } = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('one'));
    const path = join(m.custody, 'state.json');
    const good = readFileSync(path, 'utf8');
    chmodSync(path, 0o644);
    let done = await m.run(['put', 'b', '--type', 'secret_file', '--stdin'], piped('x'));
    expect([done.json.code, done.json.reason, done.json.fix.includes('chmod 600')]).toEqual(['custody_state_unusable', 'unsafe_permissions', true]);
    chmodSync(path, 0o600);
    const state = JSON.parse(good);
    const other = machine(); await other.init();
    for (const change of [
      (s: any) => { s.recovery.auth_key_sealed_b64 = `${s.recovery.auth_key_sealed_b64.slice(0, -9)}AAAA${s.recovery.auth_key_sealed_b64.slice(-5)}`; }, (s: any) => { s.recovery.recipient = other.state().recovery.recipient; },
      (s: any) => { s.recovery.recipient = other.state().recovery.recipient; s.recovery.recovery_id = other.state().recovery.recovery_id; }, (s: any) => { s.credentials[0].current.id = '../x'; },
    ]) {
      const copy = structuredClone(state); change(copy); writeFileSync(path, JSON.stringify(copy));
      done = await m.run(['put', 'b', '--type', 'secret_file', '--stdin'], piped('x'));
      expect(done.json.code).toBe('custody_state_unusable');
    }
    rmSync(path);
    for (const args of [['put', 'b', '--type', 'secret_file', '--stdin'], ['init', '--recovery-out', join(m.root, 'z')], ['list'], ['status']]) expect((await m.run(args, piped('x'))).json.code).toBe('custody_state_unusable');
    expect(existsSync(join(m.creds, 'a.yaml.age'))).toBe(true);
    writeFileSync(path, good, { mode: 0o600 });
    expect((await back(m, 'a', key)).toString()).toBe('one');
  });

  test('damage to one credential file never affects another', async () => {
    const m = machine();
    const { key } = await m.init();
    for (const id of ['a', 'b', 'c']) await m.run(['put', id, '--type', 'secret_file', '--stdin'], piped(id));
    await m.run(['put', 'c', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('c2'));
    const path = (id: string) => join(m.creds, `${id}.yaml.age`);
    const flipped = readFileSync(path('a')); flipped[flipped.length - 5]! ^= 1; writeFileSync(path('a'), flipped);
    const older = m.state().credentials[2].previous[0].version_id;
    cpSync(join(m.custody, 'versions', `${older}.age`), path('c'));
    cpSync(path('b'), path('d'));
    const get = (id: string) => m.run(['get', id, '--out', join(m.root, `o-${id}`), '--recovery-key-stdin'], piped(key));
    expect((await get('a')).json.code).toBe('custody_entry_damaged');
    expect((await get('c')).json.code).toBe('custody_entry_damaged');
    expect((await get('d')).json.code).toBe('custody_not_found');
    expect((await back(m, 'b', key)).toString()).toBe('b');
    const codes = (await m.run(['doctor'])).json.findings.map((item: any) => `${item.code} ${item.id}`);
    expect(codes).toEqual(expect.arrayContaining(['custody_entry_damaged a', 'custody_older_copy c', 'custody_unknown_copy d']));
    const out = join(m.root, 'bk', 'x.age');
    const done = await m.run(['backup', '--out', out]);
    expect([done.exit, done.json.code, done.json.partial, done.json.omitted.map((item: any) => item.id)]).toEqual([1, 'custody_backup_incomplete', true, ['a', 'c', 'd']]);
    expect(existsSync(out)).toBe(true);
  });
});

describe('custody remove and start over', () => {
  test('previews first, refuses a loss, and follows the preview exactly', async () => {
    const m = machine();
    await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('one'));
    const plain = await m.run(['remove', 'a']);
    expect((await m.run(['remove', 'a', '--apply', '--expect', plain.json.hash])).json.code).toBe('custody_unprotected_loss');
    const agreed = await m.run(['remove', 'a', '--accept-loss']);
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('two'));
    expect((await m.run(['remove', 'a', '--accept-loss', '--apply', '--expect', agreed.json.hash])).json.code).toBe('custody_preview_changed');
    const again = await m.run(['remove', 'a', '--accept-loss']);
    expect((await m.run(['remove', 'a', '--accept-loss', '--apply', '--expect', again.json.hash])).json.removed.length).toBe(2);
    expect(readdirSync(m.creds)).toEqual([]);
    expect(readdirSync(join(m.custody, 'versions'))).toEqual([]);
    expect(m.state().never_readable.length).toBe(2);
  });

  test('start-over keeps the old store whole and remembers its files', async () => {
    const m = machine();
    const first = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--from-file', file(m, 'src', Buffer.from('one'))]);
    await m.run(['auto-backup', 'off']);
    const sealed = readFileSync(join(m.creds, 'a.yaml.age'));
    const remembered = m.state().never_readable;
    const done = await m.run(['init', '--start-over', '--recovery-out', join(m.root, 'new.key')]);
    expect([done.exit, done.json.auto_backup]).toEqual([0, false]);
    expect((await m.run(['list'])).json.credentials).toEqual([]);
    expect(readFileSync(join(done.json.previous_folder, 'creds', 'a.yaml.age')).equals(sealed)).toBe(true);
    expect(m.state().never_readable).toEqual(remembered);
    expect(m.state().managed_inventory).toBe('known');
    expect(readFileSync(first.keyFile, 'utf8').trim()).toBe(first.key);
    expect((await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('again'))).exit).toBe(0);
    writeFileSync(join(m.custody, 'state.json'), 'broken');
    const second = await m.run(['init', '--start-over', '--recovery-out', join(m.root, 'third.key')]);
    expect([second.exit, m.state().managed_inventory]).toEqual([0, 'unknown']);
  });
});

describe('custody protection', () => {
  test('a credential is protected only after an upload, a confirmed key and a proven restore', async () => {
    const m = machine();
    const { key, keyFile } = await m.init();
    const storage = memoryStorage();
    const on = { target: storage.target };
    const put = await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], { ...on, ...piped('one') });
    expect([put.json.entry.protected, put.json.notices[0].code]).toEqual([false, 'custody_recovery_unconfirmed']);
    expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...on, ...piped(key) })).json).toMatchObject({ matches: true, confirmed: false, restore_proven: true, recovery_key_on_machine: true });
    expect((await m.run(['status', '--require-protected'], on)).json.code).toBe('custody_not_protected');
    rmSync(keyFile);
    expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...on, ...piped(key) })).json).toMatchObject({ confirmed: true, restore_proven: true });
    const good = await m.run(['status', '--require-protected'], on);
    expect(good.json).toMatchObject({ ok: true, scope: 'credentials_only', memory: 'not_checked' });
    for (const fault of ['hide', 'download', 'change'] as const) {
      storage.fault[fault] = true;
      expect((await m.run(['status', '--require-protected'], on)).json.code).toBe('custody_not_protected');
      const plan = await m.run(['remove', 'a'], on);
      expect(plan.json.protected).toBe(true);
      expect((await m.run(['remove', 'a', '--apply', '--expect', plan.json.hash], on)).json.code).toBe('custody_unprotected_loss');
      storage.fault[fault] = false;
    }
    const uploads = storage.calls.length;
    const plan = await m.run(['remove', 'a'], on);
    expect((await m.run(['remove', 'a', '--apply', '--expect', plan.json.hash], on)).json.removed.length).toBe(1);
    expect(storage.calls.length).toBeGreaterThan(uploads);
  }, 30_000);

  test('an upload that fails, comes back changed or cannot be listed never protects anything', async () => {
    const m = machine();
    await m.init();
    const storage = memoryStorage();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('one'));
    for (const fault of ['upload', 'download', 'change', 'hide'] as const) {
      for (const name of ['upload', 'download', 'change', 'hide'] as const) storage.fault[name] = name === fault;
      const done = await m.run(['backup', '--to-storage'], { target: storage.target });
      expect([fault, done.exit, done.json.code]).toEqual([fault, 1, 'custody_backup_unverified']);
      const put = await m.run(['put', `b-${fault}`, '--type', 'secret_file', '--stdin'], { target: storage.target, ...piped('x') });
      expect([put.exit, put.json.entry.protected]).toEqual([0, false]);
      if (fault !== 'hide') expect(put.json.notices.map((item: any) => item.code)).toContain('custody_backup_failed');
    }
  }, 30_000);
});
