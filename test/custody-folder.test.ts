import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { finishDocument, newDocumentText } from '../src/core/custody/document.ts';
import { authKeyOf, newIdentity, recipientOf, recoveryIdOf, sealEnvelope } from '../src/core/custody/envelope.ts';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';
import { matchOf, openMatchKeys } from '../src/core/custody/recognition.ts';
import { cleanMachines, hasSshKeygen, machine, memoryStorage, piped, sshKey, tree, type Answer, type Machine } from './helpers/custody-home.ts';

afterEach(() => { __setChangeStepForTest(null); cleanMachines(); });

const put = (m: Machine, id: string, value: string | Uint8Array, more: string[] = []): Promise<Answer> => m.run(['put', id, '--type', 'secret_file', '--stdin', ...more], piped(value));
const replace = (m: Machine, id: string, value: string): Promise<Answer> => put(m, id, value, ['--replace', '--accept-loss']);
async function apply(m: Machine, args: string[], key?: string): Promise<Answer> {
  const deps = key ? piped(key) : {};
  const plan = await m.run(args, deps);
  if (plan.exit !== 0 || plan.json.conflicts?.length) return plan;
  return m.run([...args, '--apply', '--expect', plan.json.hash], deps);
}
const from = (path: string, more: string[] = []): string[] => ['restore', path, '--recovery-key-stdin', ...more];
async function read(m: Machine, id: string, key: string, more: string[] = []): Promise<string> {
  const out = join(m.root, `r-${randomBytes(4).toString('hex')}`);
  const done = await m.run(['get', id, '--recovery-key-stdin', '--out', out, ...more], piped(key));
  return done.exit === 0 ? readFileSync(out, 'latin1') : done.json.code;
}
const versionsOf = async (m: Machine, id: string, key: string): Promise<string[]> => {
  const { json } = await m.run(['status', id]);
  const all: string[] = [];
  for (const item of json.versions) all.push(await read(m, id, key, ['--version', item.version_id]));
  return all.sort();
};
/** A copy of `.gbrain` whose record is from before the change and whose files are from after it, or the other way round. */
async function skewed(m: Machine, record: 'older' | 'newer', change: () => Promise<Answer>): Promise<string> {
  const copy = join(m.root, `copy-${record}`);
  const before = join(m.root, `before-${record}`);
  cpSync(m.gbrain, before, { recursive: true });
  expect((await change()).exit).toBe(0);
  cpSync(record === 'older' ? m.gbrain : before, copy, { recursive: true });
  cpSync(join(record === 'older' ? before : m.gbrain, 'custody', 'state.json'), join(copy, 'custody', 'state.json'));
  return copy;
}
const owner = { person: true, ask: async () => 'yes' };

describe('restoring from a folder', () => {
  for (const record of ['older', 'newer'] as const) {
    test(`a copy whose record is ${record} than its files gives back every version it has, and says what is missing`, async () => {
      const a = machine();
      const { key } = await a.init();
      await put(a, 'one', 'first'); await put(a, 'steady', 'same');
      const copy = await skewed(a, record, () => replace(a, 'one', 'second'));
      const whole = tree(copy);
      const newest = a.state().credentials[0].current.version_id;
      const [want, missing] = record === 'older' ? [['first', 'second'], []] : [['first'], [{ kind: 'version', id: 'one', version_id: newest }]];
      const b = machine();
      const done = await apply(b, from(copy), key);
      expect([done.exit, done.json.code ?? null, done.json.missing]).toEqual(record === 'older' ? [0, null, []] : [1, 'custody_restore_partial', missing]);
      expect(done.json).toMatchObject({ source: 'folder', record_read: true, active: [], unreadable: [], restored: ['one', 'steady'] });
      expect(tree(copy)).toBe(whole);
      expect(await versionsOf(b, 'one', key)).toEqual(want);
      expect([b.state().credentials, b.state().managed_inventory]).toEqual([[], 'unknown']);
      const { versions } = (await b.run(['accept', 'one'])).json;
      if (record === 'older') {
        expect(versions.map((item: any) => item.version_id)).toContain(newest);
        expect((await apply(b, ['accept', 'one', '--version', newest, '--owner-checked'])).json.accepted[0].becomes).toBe('current');
        expect((await apply(b, ['accept', 'one', '--owner-checked'])).json.accepted[0].becomes).toBe('previous');
      } else await apply(b, ['accept', 'one', '--owner-checked']);
      await apply(b, ['accept', 'steady', '--owner-checked']);
      expect([await read(b, 'one', key), await read(b, 'steady', key), b.state().unverified]).toEqual([want.at(-1), 'same', []]);

      const c = machine();
      rmSync(a.keys, { recursive: true });
      mkdirSync(c.home, { recursive: true }); cpSync(copy, c.gbrain, { recursive: true });
      expect((await c.run(from(c.gbrain), piped(key))).json.code).toBe('custody_input_invalid');
      const moved = await c.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin'], piped(key));
      expect([moved.exit, moved.json.recovery_id, moved.json.managed_inventory]).toEqual([0, recoveryIdOf(await recipientOf(key)), 'known']);
      expect((await apply(c, from(moved.json.previous_folder), key)).json.missing).toEqual(missing);
      expect(await versionsOf(c, 'one', key)).toEqual(want);
    }, 60_000);
  }

  test('a quiet copy keeps the version in use as the one to accept first', async () => {
    const a = machine();
    const { key } = await a.init();
    await put(a, 'one', 'first'); await replace(a, 'one', 'second');
    const b = machine();
    await apply(b, from(a.gbrain), key);
    expect((await apply(b, ['accept', 'one', '--owner-checked'])).json).toMatchObject({ accepted: [{ becomes: 'current' }], left_unverified: [{ id: 'one' }] });
    expect(await read(b, 'one', key)).toBe('second');
  });

  test('left out of backups for one version means left out for all of them', async () => {
    const key = await newIdentity();
    const made = await bundleOf(key, [{ id: 'one', value: 'newest', version: 'cu_0000000000000002', backup: false }, { id: 'one', value: 'oldest', version: 'cu_0000000000000001', role: 'previous' }, { id: 'two', value: 'two', version: 'cu_0000000000000003' }]);
    const m = machine();
    const folder = join(m.root, 'copy'); mkdirSync(join(folder, 'creds'), { recursive: true }); mkdirSync(join(folder, 'versions'));
    writeFileSync(join(folder, 'creds', 'one.yaml.age'), made.sealed[0]!); writeFileSync(join(folder, 'versions', 'cu_0000000000000001.age'), made.sealed[1]!); writeFileSync(join(folder, 'creds', 'two.yaml.age'), made.sealed[2]!);
    expect((await apply(m, from(folder), key)).json).toMatchObject({ ok: true, record_read: false });
    expect(m.state().unverified.map((item: any) => [item.version_id, item.excluded])).toEqual([['cu_0000000000000002', true], ['cu_0000000000000001', true], ['cu_0000000000000003', false]]);
  });

  test('a copy made during a machine-key change opens with the recovery key', async () => {
    for (const record of ['older', 'newer'] as const) {
      const a = machine();
      const { key } = await a.init();
      await put(a, 'one', 'first'); await replace(a, 'one', 'second');
      const copy = await skewed(a, record, () => a.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key)));
      const b = machine();
      expect((await apply(b, from(copy), key)).exit).toBe(0);
      expect(await versionsOf(b, 'one', key)).toEqual(['first', 'second']);
    }
  }, 60_000);

  test('a copy made during a recovery-key change needs both keys, one after the other, in one home', async () => {
    const a = machine();
    const { key } = await a.init();
    await put(a, 'one', 'first'); await replace(a, 'one', 'second'); await put(a, 'bar', 'bar');
    const old = join(a.root, 'old'); cpSync(a.gbrain, old, { recursive: true });
    const out = join(a.root, 'next.key');
    expect((await a.run(['recovery', 'rotate', '--recovery-out', out], owner)).exit).toBe(0);
    const next = readFileSync(out, 'utf8').trim();
    const mixed = join(a.root, 'mixed'); cpSync(old, mixed, { recursive: true });
    cpSync(join(a.creds, 'one.yaml.age'), join(mixed, 'creds', 'one.yaml.age'));
    for (const order of [[next, key], [key, next]] as const) {
      const b = machine();
      const first = await apply(b, from(mixed), order[0]);
      expect([first.exit, first.json.code, first.json.reason]).toEqual([1, 'custody_restore_partial', 'folder_incomplete']);
      expect(first.json.unreadable.every((item: any) => item.reason === 'wrong_key')).toBe(true);
      const second = await apply(b, from(mixed), order[1]);
      expect([second.json.recovery_id, second.json.restored.length > 0]).toEqual([recoveryIdOf(await recipientOf(order[0])), true]);
      expect(await versionsOf(b, 'one', order[0])).toEqual(['first', 'second']);
      expect([b.state().unverified.map((item: any) => item.id).sort(), await read(b, 'bar', order[0])]).toEqual([['bar', 'one', 'one'], 'bar']);
      expect((await b.run(['accept', 'one'])).json.versions.length).toBe(2);
      expect((await apply(b, from(mixed), order[1])).json.restored).toEqual([]);
    }
  }, 60_000);

  test('it needs no record, names every bad file, imports none of them and changes nothing in the folder', async () => {
    const a = machine();
    const { key } = await a.init();
    for (const id of ['good', 'bent', 'moved', 'public']) await put(a, id, id);
    const copy = join(a.root, 'copy'); cpSync(a.gbrain, copy, { recursive: true });
    const at = (id: string) => join(copy, 'creds', `${id}.yaml.age`);
    const bent = readFileSync(at('bent')); bent[bent.length - 4]! ^= 1; writeFileSync(at('bent'), bent);
    cpSync(at('moved'), at('elsewhere')); rmSync(at('moved'));
    writeFileSync(at('public'), await sealEnvelope('credential', Buffer.from('version: 1\n'), authKeyOf(await newIdentity()), [await recipientOf(key), await recipientOf(await newIdentity())]));
    symlinkSync(at('good'), at('link'));
    for (const record of ['{ not json', null]) {
      if (record === null) rmSync(join(copy, 'custody', 'state.json')); else writeFileSync(join(copy, 'custody', 'state.json'), record);
      const before = tree(copy);
      const b = machine();
      const done = await apply(b, from(copy), key);
      expect([done.exit, done.json.unverified, done.json.record_read]).toEqual([1, ['good'], false]);
      expect(done.json.unreadable.map((item: any) => [item.file, item.reason]).sort()).toEqual([['creds/bent.yaml.age', 'damaged'], ['creds/elsewhere.yaml.age', 'damaged'], ['creds/link.yaml.age', 'not_a_regular_file'], ['creds/public.yaml.age', 'damaged']]);
      expect(tree(copy)).toBe(before);
    }
    const b = machine();
    expect((await b.run(from(copy, ['--bundle-sha256', 'a'.repeat(64)]), piped(key))).json.code).toBe('custody_input_invalid');
    expect((await b.run(from(copy, ['--replace']), piped(key))).json.code).toBe('custody_input_invalid');
    expect((await b.run(from(copy), piped(await newIdentity()))).json.reason).toBe('wrong_key');
    expect((await b.run(from(a.root), piped(key))).json.code).toBe('custody_input_invalid');
    truncateSync(at('bent'), 0); writeFileSync(at('bent'), Buffer.alloc(5 * 1024 * 1024));
    expect((await b.run(from(copy), piped(key))).json.unreadable).toContainEqual({ file: 'creds/bent.yaml.age', reason: 'too_large' });
    expect(existsSync(b.gbrain) && existsSync(b.custody)).toBe(false);
  }, 60_000);

  test('two contents under one version id are imported in neither form', async () => {
    const key = await newIdentity();
    const made = await bundleOf(key, [{ id: 'one', value: 'first', version: 'cu_00000000000000aa' }]);
    const other = await bundleOf(key, [{ id: 'one', value: 'other', version: 'cu_00000000000000aa' }]);
    const m = machine();
    const folder = join(m.root, 'copy'); mkdirSync(join(folder, 'creds'), { recursive: true }); mkdirSync(join(folder, 'custody', 'versions'), { recursive: true });
    writeFileSync(join(folder, 'creds', 'one.yaml.age'), made.sealed[0]!); writeFileSync(join(folder, 'custody', 'versions', 'cu_00000000000000aa.age'), other.sealed[0]!);
    const plan = await m.run(from(folder), piped(key));
    expect([plan.json.new, plan.json.unreadable.map((item: any) => item.reason)]).toEqual([[], ['two_contents']]);
  });

  test('an accepted credential with other content is still a conflict', async () => {
    const a = machine();
    const { key } = await a.init();
    await put(a, 'one', 'first');
    const copy = join(a.root, 'copy'); cpSync(a.gbrain, copy, { recursive: true });
    await replace(a, 'one', 'second'); await replace(a, 'one', 'third');
    const before = tree(a.creds);
    expect((await apply(a, from(copy), key)).json.conflicts ?? (await a.run(from(copy), piped(key))).json.conflicts).toEqual([{ id: 'one', reason: 'name_in_use' }]);
    expect(tree(a.creds)).toBe(before);
  });
});

/** A genuine bundle with chosen contents, made with the keys that a machine would use. */
async function bundleOf(key: string, items: Array<{ id: string; value: string | Uint8Array; version: string; role?: string; type?: string; path?: string; backup?: false }>): Promise<{ bytes: Buffer; sealed: Buffer[] }> {
  const authKey = authKeyOf(key), recipient = await recipientOf(key), second = await recipientOf(await newIdentity());
  const at = '2026-12-01T00:00:00.000Z';
  const sealed: Buffer[] = [];
  for (const item of items) {
    const value = Buffer.from(item.value as Uint8Array);
    const document = finishDocument(`${newDocumentText({ id: item.id, type: (item.type ?? 'secret_file') as 'secret_file', remote: null, path: item.path ?? null })}${item.backup === false ? 'backup: false\n' : ''}`, { value }, { version_id: item.version, filename: null, size: value.length, created_at: at, updated_at: at });
    sealed.push(await sealEnvelope('credential', Buffer.from(document.text), authKey, [second, recipient]));
  }
  const origin = { status: 'local', bundle_id: null, bundle_sha256: null, source_origin_id: null, bundle_created_at: null, at };
  const body = {
    version: 1, bundle_id: 'cb_00000000000000bb', recovery_id: recoveryIdOf(recipient), created_at: at, origin_id: 'om_00000000000000cc', partial: false, reconnect: { creds_sign_ins: 0 },
    entries: items.map((item, index) => ({ id: item.id, version_id: item.version, role: item.role ?? 'current', from: origin, sealed_b64: sealed[index]!.toString('base64') })),
  };
  return { bytes: await sealEnvelope('bundle', Buffer.from(JSON.stringify(body)), authKey, [recipient]), sealed };
}
const three = (path?: string) => [
  { id: 'one', value: 'newest', version: 'cu_0000000000000003', path }, { id: 'one', value: 'middle', version: 'cu_0000000000000002', role: 'previous', path }, { id: 'one', value: 'oldest', version: 'cu_0000000000000001', role: 'previous', path },
];

describe('a damaged copy here', () => {
  /** Runs one numbered step of the printed text word for word, with its placeholders filled in and its options repeated where it says so. */
  async function step(m: Machine, text: string, number: number, fill: Record<string, string>, key: string): Promise<Answer> {
    const line = new RegExp(`^${number}\\. gbrain custody (.*?)(?:, then again|\\. )`, 'm').exec(text)![1]!;
    const words = line.replace(/<[^>]+>/g, name => fill[name]!).split(' ');
    return words[0] === 'init' ? m.run([...words, '--recovery-key-stdin'], piped(key)) : apply(m, [...words, '--recovery-key-stdin'], key);
  }

  test('is never restored over, and the printed steps bring back everything, also what is newer than the backup', async () => {
    for (const harm of ['current', 'previous'] as const) {
      const a = machine();
      const { key } = await a.init();
      await put(a, 'one', 'first'); await replace(a, 'one', 'second'); await put(a, 'steady', 'same');
      const backup = join(a.root, 'out', 'b.age');
      const hash = (await a.run(['backup', '--out', backup])).json.bundle_sha256;
      await put(a, 'newer', 'made after the backup'); await replace(a, 'steady', 'changed after the backup');
      const { current, previous } = a.state().credentials.find((entry: any) => entry.id === 'one');
      writeFileSync(harm === 'current' ? join(a.creds, 'one.yaml.age') : join(a.custody, 'versions', `${previous[0].version_id}.age`), randomBytes(400));
      const before = tree(a.gbrain);

      const plan = await a.run(['restore', backup, '--recovery-key-stdin', '--only', 'one'], piped(key));
      expect(plan.json.conflicts).toEqual([{ id: 'one', reason: 'damaged_here' }]);
      const refused = await a.run(['restore', backup, '--recovery-key-stdin', '--only', 'one', '--apply', '--expect', plan.json.hash], piped(key));
      expect([refused.exit, refused.json.code, refused.json.reason, refused.json.changed]).toEqual([1, 'custody_restore_conflict', 'damaged_here', 'nothing']);
      expect(tree(a.gbrain)).toBe(before);
      const steps = refused.json.fix;
      expect(steps).toBe(plan.json.notices.find((item: any) => item.code === 'custody_damaged_here').message);

      const moved = await step(a, steps, 1, {}, key);
      const folder = moved.json.previous_folder;
      const old = await step(a, steps, 2, { '<that folder>': folder }, key);
      expect([old.exit, old.json.missing.map((item: any) => item.version_id)]).toEqual([1, [harm === 'current' ? current.version_id : previous[0].version_id]]);
      const rest = await step(a, steps, 3, { '<your backup>': backup }, key);
      expect([rest.exit, rest.json.restored]).toEqual([0, ['one']]);
      expect(await versionsOf(a, 'one', key)).toEqual(['first', 'second']);
      expect(await versionsOf(a, 'steady', key)).toEqual(['changed after the backup', 'same']);
      for (const [id, more] of [['one', ['--version', current.version_id]], ['steady', []], ['newer', []]] as const) {
        const done = await apply(a, ['accept', id, ...more, ...(id === 'one' && harm === 'current' ? ['--bundle-sha256', hash] : ['--owner-checked'])]);
        expect(done.json.accepted?.[0]?.becomes).toBe('current');
      }
      expect([await read(a, 'one', key), await read(a, 'steady', key), await read(a, 'newer', key)]).toEqual(['second', 'changed after the backup', 'made after the backup']);
      expect(existsSync(folder)).toBe(true);
      expect((await a.run(['list'])).json.credentials.filter((row: any) => row.state === 'ready').map((row: any) => row.id)).toEqual(['newer', 'one', 'steady']);
    }
  }, 60_000);

  test('a file in the way of an unfinished change is named, blocks nothing that reads, and nothing is lost', async () => {
    const a = machine();
    const { key } = await a.init();
    await put(a, 'one', 'first');
    __setChangeStepForTest(name => { if (name === 'committed') throw new Error('killed'); });
    await replace(a, 'one', 'second');
    __setChangeStepForTest(null);
    const at = join(a.creds, 'one.yaml.age');
    const other = randomBytes(300); writeFileSync(at, other);
    expect(await read(a, 'one', key)).toBe('second');
    expect((await a.run(['doctor'])).json.findings).toContainEqual(expect.objectContaining({ code: 'custody_entry_damaged', path: at }));
    expect((await a.run(['status', '--require-protected'])).json.unfinished_change).toBe(true);
    for (const args of [['put', 'two', '--type', 'secret_file', '--stdin'], ['init', '--start-over', '--recovery-out', join(a.root, 'n.key')]]) {
      const stopped = await a.run(args, piped('two'));
      expect([stopped.exit, stopped.json.code, stopped.json.reason, stopped.json.path]).toEqual([1, 'custody_entry_damaged', 'file_in_the_way', at]);
      expect(stopped.json.fix).toContain(`Move ${at}`);
    }
    expect(readFileSync(at).equals(other)).toBe(true);
    renameSync(at, join(a.root, 'kept'));
    expect((await put(a, 'two', 'two')).exit).toBe(0);
    expect([await read(a, 'one', key), await read(a, 'one', key, ['--previous'])]).toEqual(['second', 'first']);
  });
});

describe('where an accepted version goes', () => {
  test('the first one accepted is in use, a later one joins the older ones, and the preview says so', async () => {
    const key = await newIdentity();
    const m = machine();
    const file = join(m.root, 'b.age'); writeFileSync(file, (await bundleOf(key, three('~/native'))).bytes);
    expect((await apply(m, from(file), key)).exit).toBe(0);
    const oldest = ['accept', 'one', '--version', 'cu_0000000000000001', '--owner-checked'];
    expect((await m.run(oldest)).json.credentials[0]).toMatchObject({ becomes: 'current', newer_waiting: 'cu_0000000000000003', conflict: null });
    expect((await apply(m, oldest)).json.accepted[0].becomes).toBe('current');
    expect(await read(m, 'one', key)).toBe('oldest');
    writeFileSync(join(m.home, 'native'), 'oldest', { mode: 0o600 });
    const newest = await apply(m, ['accept', 'one', '--owner-checked']);
    expect(newest.json.accepted).toMatchObject([{ version_id: 'cu_0000000000000003', becomes: 'previous' }]);
    await apply(m, ['accept', 'one', '--previous', '--owner-checked']);
    const [entry] = m.state().credentials;
    expect([entry.current.version_id, ...entry.previous.map((item: any) => item.version_id)]).toEqual(['cu_0000000000000001', 'cu_0000000000000003', 'cu_0000000000000002']);
    expect(await read(m, 'one', key)).toBe('oldest');
  });

  test('a different file at the described path stops only the version that would be in use', async () => {
    const key = await newIdentity();
    const m = machine();
    const file = join(m.root, 'b.age'); writeFileSync(file, (await bundleOf(key, three('~/native'))).bytes);
    await apply(m, from(file), key);
    writeFileSync(join(m.home, 'native'), 'newest', { mode: 0o600 });
    const keyed = (args: string[]) => apply(m, [...args, '--recovery-key-stdin'], key);
    expect((await m.run(['accept', 'one', '--owner-checked'])).json.code).toBe('custody_recovery_key_required');
    expect((await keyed(['accept', 'one', '--version', 'cu_0000000000000002', '--owner-checked'])).json.code).toBe('custody_restore_conflict');
    expect((await keyed(['accept', 'one', '--owner-checked'])).json.accepted[0].becomes).toBe('current');
    expect((await apply(m, ['accept', 'one', '--version', 'cu_0000000000000002', '--owner-checked'])).json.accepted[0].becomes).toBe('previous');
  });

  test.skipIf(!hasSshKeygen)('a key whose secret part belongs to another key is refused, whatever public part it shows', async () => {
    const m = machine();
    await m.init();
    const folder = join(m.root, 'made'); mkdirSync(folder);
    const field = (bytes: Buffer, at: number) => { const size = bytes.readUInt32BE(at); return { bytes: bytes.subarray(at + 4, at + 4 + size), next: at + 4 + size }; };
    for (const args of [['-t', 'ed25519'], ['-t', 'rsa', '-b', '2048']]) {
      const [victim, own] = [sshKey(folder, args), sshKey(folder, args)].map(text => Buffer.from(text.toString('latin1').split('\n').slice(1, -2).join(''), 'base64'));
      const parts = (body: Buffer) => { let at = 15; for (let i = 0; i < 3; i++) at = field(body, at).next; const pub = field(body, at + 4); const secret = field(body, pub.next); const all = [Buffer.alloc(0)]; let next = 8; for (let i = 0; i < (args[1] === 'rsa' ? 7 : 3); i++) { const item = field(secret.bytes, next); all.push(item.bytes); next = item.next; } return { head: body.subarray(0, pub.next), secret: secret.bytes, fields: all.slice(1) }; };
      const [real, false_] = [parts(victim!), parts(own!)];
      const packed = (items: Buffer[]) => Buffer.concat(items.flatMap(item => { const size = Buffer.alloc(4); size.writeUInt32BE(item.length); return [size, item]; }));
      const mixes = args[1] === 'rsa'
        ? [[0, 1, 2], [0, 1, 2, 3], [0, 1, 2, 4]].map(taken => real.fields.map((item, i) => taken.includes(i) ? item : false_.fields[i]!)).concat([real.fields.map((item, i) => i === 5 ? Buffer.from([1]) : i === 6 ? real.fields[1]! : i === 3 ? false_.fields[3]! : item)])
        : [[real.fields[0]!, real.fields[1]!, Buffer.concat([false_.fields[2]!.subarray(0, 32), real.fields[1]!])]];
      for (const mix of mixes) {
        const body = Buffer.concat([real.secret.subarray(0, 8), packed([...mix, Buffer.alloc(0)])]);
        const padded = Buffer.concat([body, Buffer.from(Array.from({ length: (8 - body.length % 8) % 8 }, (_, i) => i + 1))]);
        const size = Buffer.alloc(4); size.writeUInt32BE(padded.length);
        const text = `-----BEGIN OPENSSH PRIVATE KEY-----\n${Buffer.concat([real.head, size, padded]).toString('base64').replace(/.{70}/g, '$&\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
        const done = await m.run(['put', 'k', '--type', 'ssh_private_key', '--stdin'], piped(text));
        expect([args[1], done.exit, done.json.message]).toEqual([args[1], 2, expect.stringContaining('do not belong together')]);
      }
    }
  });

  test.skipIf(!hasSshKeygen)('a fingerprint never proves a key that gbrain cannot open', async () => {
    const m = machine();
    const folder = join(m.root, 'made'); mkdirSync(folder);
    const key = await newIdentity();
    const locked = sshKey(folder, ['-t', 'ed25519'], 'a passphrase');
    const real = readFileSync(join(folder, 'k0'));
    const print = Bun.spawnSync(['ssh-keygen', '-lf', join(folder, 'k0')]).stdout.toString().split(' ')[1]!;
    const text = Buffer.from(real.toString('latin1').split('\n').slice(1, -2).join(''), 'base64');
    randomBytes(32).copy(text, text.length - 40);
    const forged = `-----BEGIN OPENSSH PRIVATE KEY-----\n${text.toString('base64').replace(/.{70}/g, '$&\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
    const file = join(m.root, 'b.age');
    writeFileSync(file, (await bundleOf(key, [{ id: 'real', value: locked, version: 'cu_0000000000000001', type: 'ssh_private_key' }, { id: 'false', value: forged, version: 'cu_0000000000000002', type: 'ssh_private_key' }])).bytes);
    expect((await apply(m, from(file), key)).exit).toBe(0);
    for (const id of ['real', 'false']) {
      const done = await m.run(['accept', id, '--fingerprint', print]);
      expect([done.exit, done.json.reason, done.json.fix.includes('--bundle-sha256') && done.json.fix.includes('--owner-checked')]).toEqual([2, 'fingerprint_not_provable', true]);
      expect(done.out).not.toContain(print);
    }
    expect((await apply(m, ['accept', 'real', '--owner-checked'])).json.accepted[0].proof).toBe('owner_checked');
  });
});

describe('key changes and confirmation', () => {
  test('each key change makes a new match key, moves what is still stored to it, and keeps an old one only for what is gone', async () => {
    const m = machine();
    const { key } = await m.init();
    await put(m, 'gone', 'gone\n'); await put(m, 'one', 'first'); await put(m, 'blank', '\n\n');
    const plan = await m.run(['remove', 'gone', '--accept-loss']);
    await m.run(['remove', 'gone', '--accept-loss', '--apply', '--expect', plan.json.hash]);
    const own = () => readFileSync(m.state().machine_key.path, 'utf8').trim();
    const recognises = async (identity: string, bytes: string) => { const keys = await openMatchKeys(m.state(), identity); return m.state().never_readable.filter((row: any) => keys.some(item => { const found = matchOf(item, Buffer.from(bytes)); return found?.match === row.match && found?.size === row.size && item.id === row.match_key; })).map((row: any) => row.id); };
    const ids = () => m.state().match_keys.map((item: any) => item.id);
    const leaked = (await openMatchKeys(m.state(), own()))[0]!;
    expect(await recognises(own(), 'first\r\n')).toEqual(['one']);
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
    expect([ids().length, ids()[1]]).toEqual([2, leaked.id]);
    expect([await recognises(own(), 'first'), await recognises(key, 'gone'), await recognises(own(), '\n')]).toEqual([['one'], ['gone'], []]);
    await put(m, 'pin', '483920');
    const row = m.state().never_readable.at(-1);
    expect([row.id, row.match_key, row.match === matchOf(leaked, Buffer.from('483920'))!.match]).toEqual(['pin', ids()[0], false]);
    const out = join(m.root, 'next.key');
    expect((await m.run(['recovery', 'rotate', '--recovery-out', out], owner)).exit).toBe(0);
    rmSync(m.state().machine_key.path);
    const next = readFileSync(out, 'utf8').trim();
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(next))).exit).toBe(0);
    expect([ids().length, ids()[1], m.state().managed_inventory]).toEqual([2, leaked.id, 'known']);
    for (const [bytes, id] of [['first', 'one'], ['gone', 'gone'], ['483920', 'pin']] as const) expect([await recognises(own(), bytes), await recognises(next, bytes)]).toEqual([[id], [id]]);
    writeFileSync(join(m.custody, 'state.json'), JSON.stringify({ ...m.state(), match_keys: [{ id: ids()[0], sealed_b64: 'AAAA' }] }));
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(next))).exit).toBe(0);
    expect(m.state().managed_inventory).toBe('unknown');
    expect(await read(m, 'one', next)).toBe('first');
  }, 60_000);

  test('a key typed in lowercase is the same key', async () => {
    const m = machine();
    const { key } = await m.init();
    await put(m, 'one', 'first');
    expect(await read(m, 'one', `  ${key.toLowerCase()}\n`)).toBe('first');
  });

  test('a restore is proved by this machine\'s own recorded backup, with its exact bytes and something in it', async () => {
    const storage = memoryStorage();
    const on = { target: storage.target };
    const m = machine();
    const { key, keyFile } = await m.init(); rmSync(keyFile);
    const confirm = async () => (await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...on, ...piped(key) })).json;
    await m.run(['backup', '--to-storage'], on);
    expect(await confirm()).toMatchObject({ ok: true, restore_proven: false });
    await m.run(['put', 'one', '--type', 'secret_file', '--stdin'], { ...on, ...piped('one') });
    const { object } = m.state().receipts.at(-1);
    storage.objects.set(object.replace(/\/20\d\d-/, '/2099-'), Buffer.from('not a backup'));
    expect(await confirm()).toMatchObject({ ok: true, restore_proven: true });
    storage.objects.set(object, (await bundleOf(key, three())).bytes);
    expect(await confirm()).toMatchObject({ ok: false, code: 'custody_restore_unproven' });
    expect(readdirSync(m.creds)).toEqual(['one.yaml.age']);
  });
});
