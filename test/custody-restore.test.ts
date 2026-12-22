import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setBundleLimitForTest } from '../src/core/custody/bundle.ts';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';
import { authKeyOf, recipientOf, sealEnvelope, sealRaw } from '../src/core/custody/envelope.ts';
import { cleanMachines, findLeaks, hasSshKeygen, machine, memoryStorage, owner, piped, printed, sshKey, tree, type Answer, type Machine } from './helpers/custody-home.ts';

afterEach(() => { __setChangeStepForTest(null); __setBundleLimitForTest(null); cleanMachines(); printed.length = 0; });

async function source(values: Record<string, Uint8Array | string>): Promise<{ a: Machine; key: string; bundle: string; hash: string; recoveryId: string }> {
  const a = machine();
  const { key, recoveryId } = await a.init();
  for (const [id, value] of Object.entries(values)) await a.run(['put', id, '--type', 'secret_file', '--stdin'], piped(value));
  const bundle = join(a.root, 'out', 'bundle.age');
  const done = await a.run(['backup', '--out', bundle]);
  if (done.exit !== 0) throw new Error(done.out);
  return { a, key, bundle, hash: done.json.bundle_sha256, recoveryId };
}
const restore = (m: Machine, bundle: string, key: string, more: string[] = []): Promise<Answer> => m.run(['restore', bundle, '--recovery-key-stdin', ...more], piped(key));
async function restored(m: Machine, bundle: string, key: string, more: string[] = []): Promise<Answer> {
  const plan = await restore(m, bundle, key, more);
  if (plan.exit !== 0) throw new Error(plan.out);
  return restore(m, bundle, key, [...more, '--apply', '--expect', plan.json.hash]);
}
async function read(m: Machine, id: string, key: string, more: string[] = []): Promise<string> {
  const out = join(m.root, `r-${randomBytes(4).toString('hex')}`);
  const done = await m.run(['get', id, '--recovery-key-stdin', '--out', out, ...more], piped(key));
  if (done.exit !== 0) throw new Error(done.out);
  return readFileSync(out).toString('latin1');
}

describe('custody restore', () => {
  test('a clean machine needs only the bundle and the key, and gets its own machine key', async () => {
    const secret = randomBytes(5000);
    const { a, key, bundle } = await source({ one: secret, two: 'two' });
    rmSync(a.home, { recursive: true });
    const b = machine();
    const before = tree(b.root);
    const plan = await restore(b, bundle, key);
    expect(plan.json).toMatchObject({ ok: true, preview: true, new: ['one', 'two'], unverified: ['one', 'two'], conflicts: [] });
    expect(tree(b.root)).toBe(before);
    const done = await restore(b, bundle, key, ['--apply', '--expect', plan.json.hash]);
    expect([done.exit, done.json.unverified]).toEqual([0, ['one', 'two']]);
    expect(done.json.machine_key.path.startsWith(b.keys)).toBe(true);
    expect(await read(b, 'one', key)).toBe(secret.toString('latin1'));
    expect(b.state().auto_backup).toBe(false);
    expect(existsSync(b.creds) ? readdirSync(b.creds) : []).toEqual([]);
    expect((await restored(b, bundle, key)).json).toMatchObject({ restored: [], existing: ['one', 'two'] });
    expect(findLeaks(b.gbrain, [secret, Buffer.from(key)])).toEqual([]);
  });

  test('the wrong key, a changed file, a cut file or a wrong hash restores nothing', async () => {
    const { a, key, bundle } = await source({ one: 'one' });
    const b = machine();
    const other = machine(); const wrong = await other.init();
    const before = tree(b.root);
    expect((await restore(b, bundle, wrong.key)).json.code).toBe('custody_wrong_recovery_key');
    const good = readFileSync(bundle);
    const flip = (at: number) => { const copy = Buffer.from(good); copy[at]! ^= 1; return copy; };
    for (const bytes of [flip(30), flip(good.length >> 1), flip(good.length - 1), good.subarray(0, good.length - 1), good.subarray(0, 200), Buffer.concat([good, Buffer.from('x')]), Buffer.alloc(0)]) {
      const path = join(a.root, 'bad.age'); writeFileSync(path, bytes);
      expect(['custody_damaged', 'custody_wrong_recovery_key']).toContain((await restore(b, path, key)).json.code);
    }
    const hash = await restore(b, bundle, key, ['--bundle-sha256', 'a'.repeat(64)]);
    expect([hash.json.code, hash.json.reason]).toEqual(['custody_input_invalid', 'origin_mismatch']);
    expect(printed.join('').match(/[0-9a-f]{64}/g)?.filter(item => hash.out.includes(item)) ?? []).toEqual([]);
    expect(tree(b.root)).toBe(before);
  });

  test('a well-formed bundle made with only the public key is refused; the same bytes with the right mark restore', async () => {
    const { a, key, bundle } = await source({ one: 'one' });
    const recipient = await recipientOf(key);
    const { openEnvelope } = await import('../src/core/custody/envelope.ts');
    const body = await openEnvelope('bundle', readFileSync(bundle), authKeyOf(key), key);
    const forged = join(a.root, 'forged.age');
    writeFileSync(forged, await sealEnvelope('bundle', body, randomBytes(32), [recipient]));
    const b = machine();
    const before = tree(b.root);
    expect((await restore(b, forged, key)).json.code).toBe('custody_damaged');
    writeFileSync(forged, await sealRaw(body, [recipient]));
    expect((await restore(b, forged, key)).json.code).toBe('custody_damaged');
    writeFileSync(forged, await sealRaw(Buffer.from('x'), [recipient, await recipientOf((await machine().init()).key)]));
    expect((await restore(b, forged, key)).json.code).toBe('custody_damaged');
    expect(tree(b.root)).toBe(before);
    writeFileSync(forged, await sealEnvelope('bundle', body, authKeyOf(key), [recipient]));
    expect((await restore(b, forged, key)).json.new).toEqual(['one']);
  });

  test('the right hash proves the file and activates nothing; only a yes at a terminal for exactly that set does', async () => {
    const { key, bundle, hash } = await source({ one: 'one' });
    const b = machine();
    const done = await restored(b, bundle, key, ['--bundle-sha256', hash]);
    expect(done.json).toMatchObject({ origin_proof: 'bundle_hash', unverified: ['one'] });
    expect([existsSync(b.creds) ? readdirSync(b.creds) : [], b.state().credentials]).toEqual([[], []]);
    expect(done.out).not.toContain(hash);
    const args = ['accept', 'one', '--bundle-sha256', hash], plan = (await b.run(args)).json, apply = [...args, '--apply', '--expect', plan.hash];
    for (const deps of [{}, piped(key), { person: false, ask: async () => 'yes' }]) expect((await b.run(apply, deps)).json.code).toBe('custody_owner_needed');
    expect((await b.run([...apply, '--recovery-key-stdin'], piped(key))).json.code).toBe('custody_owner_needed');
    for (const answer of ['no', '', 'y', null]) expect((await b.run(apply, { person: true, ask: async () => answer as string })).json.code).toBe('custody_owner_needed');
    expect(b.state().credentials).toEqual([]);
    const asked: string[] = [];
    expect((await b.run(apply, { person: true, ask: async question => { asked.push(question); return 'yes'; } })).json.accepted).toMatchObject([{ id: 'one', proof: 'bundle_hash' }]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(`one: version ${plan.credentials[0].version_id}, secret_file, 3 bytes, no file named, goes into backups, becomes the version in use`);
    expect(readdirSync(b.creds)).toEqual(['one.yaml.age']);
  });

  test('a yes for one restored set never puts another to use', async () => {
    const { a, key, bundle, hash } = await source({ one: 'one' });
    const other = await source({ one: 'something else' });
    const [b, c] = [machine(), machine()];
    await restored(b, bundle, key); await restored(c, other.bundle, other.key);
    const { json: plan } = await b.run(['accept', 'one', '--owner-checked']);
    expect((await c.run(['accept', 'one', '--owner-checked', '--apply', '--expect', plan.hash], owner)).json.code).toBe('custody_preview_changed');
    // What changes while the question is open is not what the owner said yes to.
    const swapped = await b.run(['accept', 'one', '--owner-checked', '--apply', '--expect', plan.hash], { person: true, ask: async () => { await b.run(['remove', 'one', '--accept-loss', '--apply', '--expect', (await b.run(['remove', 'one', '--accept-loss'])).json.hash]); return 'yes'; } });
    expect([swapped.json.code, b.state().credentials]).toEqual(['custody_not_found', []]);
    expect((await restored(a, bundle, key)).json).toMatchObject({ origin_proof: 'own_receipt', existing: ['one'] });
    const d = machine(); await restored(d, bundle, key, ['--bundle-sha256', hash]);
    expect(d.state().credentials).toEqual([]);
  });

  test('a conflict stops the whole restore', async () => {
    const { a, key, bundle } = await source({ one: 'one', two: 'two' });
    await a.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('changed'));
    const extra = await a.run(['remove', 'two', '--accept-loss']);
    await a.run(['remove', 'two', '--accept-loss', '--apply', '--expect', extra.json.hash]);
    const before = tree(a.creds);
    const plan = await restore(a, bundle, key);
    expect(plan.json.conflicts).toEqual([{ id: 'one', reason: 'name_in_use' }]);
    expect((await restore(a, bundle, key, ['--apply', '--expect', plan.json.hash])).json.code).toBe('custody_restore_conflict');
    expect(tree(a.creds)).toBe(before);
    expect((await restored(a, bundle, key, ['--only', 'two'])).json).toMatchObject({ origin_proof: 'own_receipt', unverified: ['two'] });
  });

  test('past a version in use that is the wrong one: back up, remove, restore, accept, with the lines it prints', async () => {
    const { a, key, bundle } = await source({ one: 'one', two: 'two' });
    const native = join(a.home, 'native'); writeFileSync(native, 'broken', { mode: 0o600 });
    await a.run(['put', 'one', '--type', 'secret_file', '--from-file', native, '--replace', '--accept-loss']);
    const plan = await restore(a, bundle, key), steps = plan.json.notices.find((item: any) => item.code === 'custody_name_in_use');
    expect(steps.ids).toEqual(['one']);
    expect((await restore(a, bundle, key, ['--apply', '--expect', plan.json.hash])).json.fix).toBe(steps.message);
    for (const word of ['custody backup', 'custody remove', 'custody restore', 'custody accept']) expect(steps.message).toContain(`gbrain ${word}`);
    expect((await restore(a, bundle, key, ['--replace'])).json.code).toBe('custody_input_invalid');
    const kept = join(a.root, 'out', 'broken.age'); await a.run(['backup', '--out', kept]);
    const { hash } = (await a.run(['remove', 'one', '--accept-loss'])).json;
    expect((await a.run(['remove', 'one', '--accept-loss', '--apply', '--expect', hash])).exit).toBe(0);
    expect((await restored(a, bundle, key, ['--only', 'one'])).json).toMatchObject({ restored: ['one'], unverified: ['one'] });
    expect([a.state().credentials.map((item: any) => item.id), readFileSync(native, 'utf8')]).toEqual([['two'], 'broken']);
    const args = ['accept', 'one', '--owner-checked'], ready = (await a.run(args)).json;
    expect((await a.run([...args, '--apply', '--expect', ready.hash], owner)).json.accepted).toMatchObject([{ id: 'one', becomes: 'current' }]);
    expect(await read(a, 'one', key)).toBe('one');
  });

  test('older versions that are missing here come back inactive beside the version in use, and each is accepted by itself', async () => {
    const { a, key } = await source({ one: 'first' });
    await a.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('second'));
    const bundle = join(a.root, 'out', 'both.age'); const { bundle_sha256: hash } = (await a.run(['backup', '--out', bundle])).json;
    const [older] = a.state().credentials[0].previous.map((item: any) => item.version_id), current = a.state().credentials[0].current.version_id;
    const drop = ['remove', 'one', '--version', older, '--accept-loss']; await a.run([...drop, '--apply', '--expect', (await a.run(drop)).json.hash]);
    const before = tree(a.creds);
    expect((await restored(a, bundle, key)).json).toMatchObject({ ok: true, restored: ['one'], unverified: ['one'], encrypted_recovery: 'complete' });
    expect([tree(a.creds), a.state().unverified.map((item: any) => [item.version_id, item.role]), a.state().credentials[0].previous]).toEqual([before, [[older, 'previous']], []]);
    const b = machine(); await restored(b, bundle, key, ['--bundle-sha256', hash]);
    const accept = async (more: string[]) => { const args = ['accept', 'one', '--bundle-sha256', hash, ...more]; return b.run([...args, '--apply', '--expect', (await b.run(args)).json.hash], owner); };
    expect((await accept([])).json).toMatchObject({ accepted: [{ version_id: current, becomes: 'current' }], left_unverified: [{ id: 'one', version_id: older }] });
    expect([b.state().unverified.length, b.state().credentials[0].previous]).toEqual([1, []]);
    expect((await accept(['--version', older])).json).toMatchObject({ accepted: [{ version_id: older, becomes: 'previous' }], left_unverified: [] });
    expect([await read(b, 'one', key), await read(b, 'one', key, ['--previous'])]).toEqual(['second', 'first']);
  });

  test('a restore never uploads, also of this machine\'s own backup', async () => {
    const m = machine(), { key } = await m.init(), store = memoryStorage(), on = { target: store.target };
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], { ...piped('one'), ...on });
    const [object] = [...store.objects.keys()], drop = ['remove', 'one', '--accept-loss'];
    await m.run([...drop, '--apply', '--expect', (await m.run(drop)).json.hash]);
    const before = store.objects.size, args = ['restore', '--from-storage', object!, '--recovery-key-stdin'];
    const done = await m.run([...args, '--apply', '--expect', (await m.run(args, { ...piped(key), ...on })).json.hash], { ...piped(key), ...on });
    expect([done.json.origin_proof, done.json.restored, store.objects.size]).toEqual(['own_receipt', ['one'], before]);
  });

  test('a machine with its own recovery key keeps it', async () => {
    const { a, key, bundle } = await source({ one: 'one', both: 'same' });
    const b = machine();
    const own = await b.init();
    await b.run(['put', 'both', '--type', 'secret_file', '--stdin'], piped('same'));
    expect((await restore(b, bundle, key)).json.conflicts).toEqual([{ id: 'both', reason: 'name_in_use' }]);
    const done = await restored(b, bundle, key, ['--only', 'one']);
    expect(done.json).toMatchObject({ recovery_id: own.recoveryId, unverified: ['one'] });
    expect(done.out).toContain(a.state().recovery.recovery_id);
    expect(await read(b, 'one', own.key)).toBe('one');
    expect((await b.run(['get', 'one', '--recovery-key-stdin', '--out', join(b.root, 'z')], piped(key))).json.code).toBe('custody_recovery_mismatch');
  });

  test('older versions come back too, and stay marked', async () => {
    const { a, key } = await source({ one: 'first' });
    await a.run(['put', 'one', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('second'));
    const bundle = join(a.root, 'out', 'b2.age');
    await a.run(['backup', '--out', bundle]);
    const b = machine();
    await restored(b, bundle, key);
    expect([await read(b, 'one', key), await read(b, 'one', key, ['--previous'])]).toEqual(['second', 'first']);
    const input = ['accept', 'one', '--owner-checked'];
    const plan = await b.run(input);
    expect(plan.json.left_unverified.length).toBe(1);
    expect((await b.run([...input, '--apply', '--expect', plan.json.hash], owner)).exit).toBe(0);
    const older = await b.run([...input, '--previous']);
    expect((await b.run([...input, '--previous', '--apply', '--expect', older.json.hash], owner)).exit).toBe(0);
    expect(b.state().unverified).toEqual([]);
    expect(await read(b, 'one', key, ['--previous'])).toBe('first');
    expect((await b.run(['recovery', 'rotate', '--recovery-out', join(b.root, 'n.key')], { person: true, ask: async () => 'yes' })).json.entries).toBe(2);
    expect(await read(b, 'one', readFileSync(join(b.root, 'n.key'), 'utf8'), ['--previous'])).toBe('first');
  });

  test('writes files only inside one new folder', async () => {
    const { key, bundle } = await source({ one: 'one', two: 'two' });
    const b = machine();
    mkdirSync(join(b.root, 'repo', '.git'), { recursive: true });
    for (const folder of [b.root, join(b.root, 'repo', 'x'), join(b.gbrain, 'x')]) for (const more of [[], ['--apply', '--expect', '0'.repeat(32)]]) expect((await restore(b, bundle, key, ['--write-files', folder, ...more])).exit).toBe(2);
    expect(existsSync(b.custody)).toBe(false);
    const folder = join(b.root, 'files-here');
    __setChangeStepForTest(() => { throw new Error('killed'); });
    expect((await restored(b, bundle, key, ['--write-files', folder])).exit).toBe(1);
    __setChangeStepForTest(null);
    expect([existsSync(folder), (await b.run(['list'])).json.credentials ?? []]).toEqual([false, []]);
    const done = await restored(b, bundle, key, ['--write-files', folder]);
    expect(done.json.written.map((item: any) => item.path)).toEqual([join(folder, 'files', 'one'), join(folder, 'files', 'two')]);
    expect([readFileSync(join(folder, 'files', 'one'), 'utf8'), statSync(join(folder, 'files', 'one')).mode & 0o777, statSync(folder).mode & 0o777]).toEqual(['one', 0o600, 0o700]);
  });

  test('a crash at any step leaves a new home with nothing or everything', async () => {
    const { key, bundle, hash } = await source({ one: 'one', two: 'two', three: 'three' });
    let steps = 0;
    __setChangeStepForTest(() => { steps++; });
    await restored(machine(), bundle, key, ['--bundle-sha256', hash]);
    expect(steps).toBeGreaterThan(6);
    for (let stop = 1; stop <= steps; stop++) {
      const b = machine();
      const plan = await restore(b, bundle, key, ['--bundle-sha256', hash]);
      let count = 0;
      __setChangeStepForTest(() => { if (++count === stop) throw new Error('killed'); });
      const killed = await restore(b, bundle, key, ['--bundle-sha256', hash, '--apply', '--expect', plan.json.hash]);
      __setChangeStepForTest(null);
      expect(killed.exit).toBe(1);
      const list = await b.run(['list']);
      const rows = list.json.credentials ?? [];
      expect([0, 3]).toContain(rows.length);
      for (const row of rows) expect(await read(b, row.id, key)).toBe(row.id);
      expect((await restored(b, bundle, key, ['--bundle-sha256', hash])).exit).toBe(0);
      expect((await b.run(['list'])).json.credentials.length).toBe(3);
    }
  }, 60_000);
});

describe('custody accept', () => {
  test('needs a proof, checks it, and says what it could not confirm', async () => {
    const { a, key, bundle, hash } = await source({ one: 'one', two: 'two' });
    const b = machine();
    await restored(b, bundle, key);
    rmSync(bundle); rmSync(a.root, { recursive: true });
    const plan = await b.run(['accept', 'one', 'two']);
    expect(plan.json.credentials.map((row: any) => [row.id, row.origin_id?.startsWith('om_'), row.backup])).toEqual([['one', true, true], ['two', true, true]]);
    expect(plan.out).not.toContain(hash);
    expect((await b.run(['accept', 'one', '--apply', '--expect', plan.json.hash], owner)).json.code).toBe('custody_input_invalid');
    expect((await b.run(['accept', 'one', '--bundle-sha256', 'b'.repeat(64)])).json).toMatchObject({ code: 'custody_input_invalid', reason: 'origin_mismatch' });
    const proven = await b.run(['accept', 'one', '--bundle-sha256', hash]);
    expect((await b.run(['accept', 'one', '--owner-checked', '--apply', '--expect', proven.json.hash], owner)).json.code).toBe('custody_preview_changed');
    expect((await b.run(['accept', 'one', '--bundle-sha256', hash, '--apply', '--expect', proven.json.hash], owner)).json.accepted).toMatchObject([{ id: 'one', proof: 'bundle_hash' }]);
    const checked = await b.run(['accept', 'two', '--owner-checked']);
    const done = await b.run(['accept', 'two', '--owner-checked', '--apply', '--expect', checked.json.hash], owner);
    expect(done.json.notices.map((item: any) => item.code)).toContain('custody_owner_checked');
    expect(b.state().unverified).toEqual([]);
    expect(await read(b, 'two', key)).toBe('two');
  });

  test.skipIf(!hasSshKeygen)('a fingerprint proves only the key it belongs to', async () => {
    const a = machine();
    const { key } = await a.init();
    const folder = join(a.root, 'made'); mkdirSync(folder);
    const print = (await a.run(['put', 'k', '--type', 'ssh_private_key', '--stdin'], piped(sshKey(folder, ['-t', 'ed25519'])))).json.entry.public_fingerprint;
    const other = (await a.run(['put', 'o', '--type', 'ssh_private_key', '--stdin'], piped(sshKey(folder, ['-t', 'ed25519'])))).json.entry.public_fingerprint;
    await a.run(['backup', '--out', join(a.root, 'out', 'x.age')]);
    const b = machine();
    printed.length = 0;
    await restored(b, join(a.root, 'out', 'x.age'), key);
    await b.run(['list']); await b.run(['status', 'k']); await b.run(['accept', 'k']);
    expect(printed.join('')).not.toContain(print);
    expect(readFileSync(join(b.custody, 'state.json'), 'utf8')).not.toContain(print);
    expect((await b.run(['accept', 'k', '--fingerprint', other])).json.reason).toBe('origin_mismatch');
    const plan = await b.run(['accept', 'k', '--fingerprint', print]);
    expect((await b.run(['accept', 'k', '--fingerprint', print, '--apply', '--expect', plan.json.hash], owner)).json.accepted[0].proof).toBe('fingerprint');
  });

  test('a copy that was unverified when it was packed is never proved by its new package', async () => {
    const { key, bundle } = await source({ one: 'one' });
    const b = machine();
    await restored(b, bundle, key);
    await b.run(['put', 'mine', '--type', 'secret_file', '--stdin'], piped('mine'));
    const packed = join(b.root, 'packed.age');
    const { json } = await b.run(['backup', '--out', packed]);
    const c = machine();
    const done = await restored(c, packed, key, ['--bundle-sha256', json.bundle_sha256]);
    expect(done.json).toMatchObject({ unverified: ['mine', 'one'] });
    const mine = ['accept', 'mine', '--bundle-sha256', json.bundle_sha256];
    expect((await c.run([...mine, '--apply', '--expect', (await c.run(mine)).json.hash], owner)).json.accepted).toMatchObject([{ id: 'mine', proof: 'bundle_hash' }]);
    expect((await c.run(['accept', 'one', '--bundle-sha256', json.bundle_sha256])).json.reason).toBe('origin_mismatch');
    expect((await b.run(['status', '--require-protected'])).json.code).toBe('custody_not_protected');
    expect((await b.run(['get', 'one', '--recovery-key-stdin', '--out', packed, '--replace'], piped(key))).json.code).toBe('custody_restore_conflict');
  });

  test('a crash after the proof is finished by the next command, and a changed place stays inactive', async () => {
    const { key, bundle, hash } = await source({ one: 'one', two: 'two', three: 'three' });
    const accept = ['accept', 'one', 'two', 'three', '--bundle-sha256', hash];
    let steps = 0;
    const count = machine(); await restored(count, bundle, key);
    __setChangeStepForTest(() => { steps++; });
    const plan0 = await count.run(accept); expect((await count.run([...accept, '--apply', '--expect', plan0.json.hash], owner)).exit).toBe(0);
    expect(steps).toBeGreaterThan(5);
    for (let stop = 1; stop <= steps; stop++) {
      __setChangeStepForTest(null);
      const b = machine(); await restored(b, bundle, key);
      const plan = await b.run(accept);
      let seen = 0;
      __setChangeStepForTest(() => { if (++seen === stop) throw new Error('killed'); });
      await b.run([...accept, '--apply', '--expect', plan.json.hash], owner);
      __setChangeStepForTest(null);
      expect((await b.run(['auto-backup', 'off'])).exit).toBe(0);
      expect([stop, b.state().credentials.map((entry: any) => entry.id), b.state().unverified]).toEqual([stop, ['one', 'three', 'two'], []]);
      for (const id of ['one', 'two', 'three']) expect(await read(b, id, key)).toBe(id);
    }
  }, 60_000);
});

describe('custody storage', () => {
  test('a lost machine comes back from storage with only the recovery key', async () => {
    const storage = memoryStorage();
    const on = { target: storage.target };
    const a = machine();
    const { key } = await a.init();
    await a.run(['put', 'one', '--type', 'secret_file', '--stdin'], { ...on, ...piped('one') });
    rmSync(a.root, { recursive: true });
    const b = machine();
    const list = await b.run(['backup', '--list'], on);
    expect(list.json.bundles.length).toBe(1);
    const from = ['restore', '--from-storage', list.json.bundles[0].object, '--recovery-key-stdin'];
    const plan = await b.run(from, { ...on, ...piped(key) });
    expect((await b.run([...from, '--apply', '--expect', plan.json.hash], { ...on, ...piped(key) })).exit).toBe(0);
    expect(await read(b, 'one', key)).toBe('one');
    expect([...storage.objects.values()].some(bytes => bytes.includes('one: '))).toBe(false);
  });

  test('a backup covers what was added while it was uploading', async () => {
    const storage = memoryStorage();
    const a = machine(); const { key } = await a.init();
    await a.run(['put', 'one', '--type', 'secret_file', '--stdin'], piped('one'));
    storage.before = async () => { await a.run(['put', 'late', '--type', 'secret_file', '--stdin'], piped('late')); };
    const done = await a.run(['backup', '--to-storage'], { target: storage.target });
    expect([done.exit, done.json.entries, storage.objects.size]).toEqual([0, 2, 2]);
    storage.before = async () => { await a.run(['recovery', 'rotate', '--recovery-key-stdin', '--recovery-out', join(a.root, 'n.key')], piped(key)); };
    expect((await a.run(['backup', '--to-storage'], { target: storage.target })).json.code).toBe('custody_recovery_mismatch');
  });

  test('the writer and the reader share one exact size limit', async () => {
    const { a, key, bundle } = await source({ one: randomBytes(3000) });
    const size = statSync(bundle).size;
    __setBundleLimitForTest(size);
    expect((await a.run(['backup', '--out', join(a.root, 'out', 'at.age')])).exit).toBe(0);
    expect((await restore(machine(), bundle, key)).exit).toBe(0);
    __setBundleLimitForTest(size - 1);
    const receipts = a.state().receipts.length;
    expect((await a.run(['backup', '--out', join(a.root, 'out', 'over.age')])).json.code).toBe('custody_store_full');
    expect([existsSync(join(a.root, 'out', 'over.age')), a.state().receipts.length]).toEqual([false, receipts]);
    expect((await restore(machine(), bundle, key)).json.code).toBe('custody_damaged');
  });

  test('a store at its size limit still backs up and restores whole, and one byte more is refused', async () => {
    const mib = 1024 * 1024, m = machine();
    const { key } = await m.init();
    const values = Array.from({ length: 64 }, () => randomBytes(mib));
    const warned: number[] = [];
    for (const [index, value] of values.entries()) {
      const done = await m.run(['put', `v${index}`, '--type', 'secret_file', '--stdin'], piped(value));
      expect(done.exit).toBe(0);
      const notice = done.json.notices.find((item: any) => item.code === 'custody_store_nearly_full');
      if (notice) { warned.push(index + 1); expect([notice.detail.limit, notice.detail.largest.length]).toEqual(['bytes', 5]); }
    }
    // 51 of 64 MiB is under 80%, and 52 is over it.
    expect(warned).toEqual(Array.from({ length: 13 }, (_, index) => index + 52));
    expect((await m.text(['status'])).out).toMatch(/100 ?%/);
    const before = tree(m.custody);
    expect((await m.run(['put', 'more', '--type', 'secret_file', '--stdin'], piped('x'))).json.code).toBe('custody_store_full');
    expect(tree(m.custody)).toBe(before);
    const bundle = join(m.root, 'out', 'full.age');
    expect((await m.run(['backup', '--out', bundle])).exit).toBe(0);
    const clean = machine();
    expect((await restored(clean, bundle, key)).json.restored).toHaveLength(64);
    for (const index of [0, 31, 63]) {
      const out = join(clean.root, `v${index}`);
      expect((await clean.run(['get', `v${index}`, '--recovery-key-stdin', '--out', out, '--version', clean.state().unverified.find((record: any) => record.id === `v${index}`).version_id], piped(key))).exit).toBe(0);
      expect(readFileSync(out).equals(values[index]!)).toBe(true);
    }
  }, 180_000);

  test('a local folder never counts as off the machine, and a key is never beside a backup', async () => {
    const storage = memoryStorage({ remote: false });
    const { a } = await source({ one: 'one' });
    expect((await a.run(['backup', '--to-storage'], { target: storage.target })).json).toMatchObject({ state: 'exported', all_protected: false });
    expect((await a.run(['backup', '--out', join(a.root, 'beside.age')])).json.code).toBe('custody_key_beside_backup');
  });

  test('an unexpected failure says nothing about what it was reading', async () => {
    const { a } = await source({ one: 'one' });
    const secret = randomBytes(24).toString('hex');
    __setChangeStepForTest(step => { if (!step.includes('/logs/')) throw Object.assign(new Error(`could not write ${secret}`), { code: 'ENOSPC', syscall: 'write' }); });
    const done = await a.run(['put', 'two', '--type', 'secret_file', '--stdin'], piped(secret));
    expect([done.exit, done.json.code, done.json.message, done.json.changed]).toEqual([1, 'custody_storage_error', 'The disk is full.', 'unknown']);
    expect(existsSync(done.json.trace)).toBe(true);
    expect(findLeaks(a.gbrain, [Buffer.from(secret)])).toEqual([]);
  });
});
