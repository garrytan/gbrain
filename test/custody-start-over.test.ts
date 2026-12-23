/** A start-over that is killed at any step says what happened, and every way on brings all credentials back, with and without the old recovery key. */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanMachines, machine, piped, tree, type Machine } from './helpers/custody-home.ts';

afterEach(cleanMachines);
const environment = (m: Machine): Record<string, string> => Object.fromEntries(Object.entries({ ...process.env, ...m.env, NODE_ENV: undefined }).filter((item): item is [string, string] => item[1] !== undefined));
const child = (name: string, m: Machine, args: string[], input = '') => spawnSync(process.execPath, [join(import.meta.dir, 'helpers', name), ...args], { env: environment(m), input });
const IDS = ['one', 'two'];
const value = (id: string): string => `synthetic value of ${id}, 0123456789`;
async function stored(): Promise<{ m: Machine; key: string; out: string }> {
  const m = machine(), { key } = await m.init();
  for (const id of IDS) expect((await m.run(['put', id, '--type', 'secret_file', '--stdin'], piped(value(id)))).exit).toBe(0);
  return { m, key, out: join(m.root, 'new.key') };
}
/** Every step after which the switch is recorded and not finished. */
const STEPS = ['switch_recorded', 'switch_credential', 'switch_moved'];
const kill = (m: Machine, at: string, out: string): void => expect(child('custody-kill-child.ts', m, [at, 'init', '--start-over', '--recovery-out', out]).signal).toBe('SIGKILL');
const oldStore = (text: string): string => /gbrain custody restore (\S*custody\.old-[\w-]+)/.exec(text)![1]!;
/** A copy that was made file by file in the middle of a start-over, and lacks what `leaves` names. */
function copyWithout(m: Machine, leaves: (path: string) => boolean): Machine { const copy = machine(); cpSync(m.gbrain, copy.gbrain, { recursive: true, filter: path => !leaves(path) }); return copy; }
/** Restores with exactly the line that doctor prints, and reads each value. */
async function bringBack(m: Machine, key: string | null, open: string): Promise<void> {
  const doctor = await m.text(['doctor']), folder = oldStore(doctor.out + doctor.err), args = ['restore', folder, ...(key ? ['--recovery-key-stdin'] : [])], given = key ? piped(key) : {};
  const plan = await m.run(args, given);
  expect([plan.exit, plan.json.new, plan.json.unreadable, plan.json.missing]).toEqual([0, IDS, [], []]);
  const done = await m.run([...args, '--apply', '--expect', plan.json.hash], given);
  expect([done.exit, done.json.restored]).toEqual([0, IDS]);
  for (const id of IDS) { expect((await m.run(['get', id, '--recovery-key-stdin', '--out', join(m.root, `out-${id}`)], piped(open))).exit).toBe(0); expect(readFileSync(join(m.root, `out-${id}`), 'utf8')).toBe(value(id)); }
}
/** Starts over again with a new key, and then runs every restore that doctor prints. */
async function startAgain(m: Machine, key: string | null, ids = IDS): Promise<void> {
  const next = join(m.root, 'next.key'), args = key ? ['--recovery-key-stdin'] : [], given = () => key ? piped(key) : {};
  expect((await m.run(['init', '--start-over', '--recovery-out', next])).exit).toBe(0);
  const said = await m.text(['doctor']), folders = [...new Set([...(said.out + said.err).matchAll(/gbrain custody restore (\S+)/g)].map(match => match[1]!))];
  for (const folder of folders) { const plan = await m.run(['restore', folder, ...args], given()); await m.run(['restore', folder, ...args, '--apply', '--expect', plan.json.hash], given()); }
  for (const id of ids) { expect([id, (await m.run(['get', id, '--recovery-key-stdin', '--out', join(m.root, `again-${id}`)], piped(keyIn(next)))).exit]).toEqual([id, 0]); expect(readFileSync(join(m.root, `again-${id}`), 'utf8')).toBe(value(id)); }
  expect((await m.run(['status'])).json).toMatchObject({ credentials: 0, unverified: ids.length });
}
const keyIn = (path: string): string => readFileSync(path, 'utf8').match(/AGE-SECRET-KEY-PQ-1[A-Z0-9]+/)![0];

describe('a start-over that is killed', () => {
  test.each(STEPS)('at %s is named with its new keys by every command that only looks, and nothing changes', async at => {
    const { m, out } = await stored();
    kill(m, at, out);
    const before = tree(m.root), machineKeys = readdirSync(join(m.env.XDG_CONFIG_HOME!, 'gbrain-machine-key')).map(name => join(m.env.XDG_CONFIG_HOME!, 'gbrain-machine-key', name));
    for (const command of ['status', 'list', 'doctor']) {
      const done = await m.run([command]);
      expect([command, done.exit]).toEqual([command, 1]);
      if (command !== 'doctor') expect([done.json.reason, done.json.recovery_key, machineKeys.includes(done.json.machine_key)]).toEqual(['start_over_unfinished', out, true]);
      const said = await m.text([command]), text = said.out + said.err;
      expect([command, text.includes(out), text.includes('No credential is gone'), text.includes('record is missing')]).toEqual([command, true, true, false]);
    }
    expect(tree(m.root)).toBe(before);
  }, 120_000);

  test.each(STEPS)('at %s is finished by the printed command, and the old credentials come back with and without the old key', async at => {
    for (const withKey of [true, false]) {
      const { m, key, out } = await stored();
      kill(m, at, out);
      expect((await m.run(['remove', '--leftover-notices'])).exit).toBe(0);
      expect((await m.run(['status'])).json.recovery_key_on_machine).toBe(true);
      await bringBack(m, withKey ? key : null, keyIn(out));
    }
  }, 120_000);

  test('is finished by the next command that writes, which then does its own work', async () => {
    for (const at of STEPS) {
      const { m, out } = await stored();
      kill(m, at, out);
      const said = await m.text(['put', 'three', '--type', 'secret_file', '--stdin'], piped('a third synthetic value, 0123456789'));
      expect([at, said.exit, said.err.includes('is finished now'), existsSync(join(m.gbrain, 'custody-switch.json'))]).toEqual([at, 0, true, false]);
      await bringBack(m, null, keyIn(out));
      expect((await m.run(['list'])).json.credentials.map((item: { id: string }) => item.id)).toContain('three');
    }
  }, 120_000);
});

describe('a start-over whose prepared store is missing or not whole', () => {
  const LACKS: Array<[string, (path: string) => boolean]> = [['the folder', path => /custody\.new-[0-9a-f]+$/.test(path)], ['its record', path => /custody\.new-[0-9a-f]+\/state\.json$/.test(path)]];
  test.each(STEPS.flatMap(at => LACKS.map(([what, leaves]) => [at, what, leaves] as const)))('stopped at %s, without %s: no command calls it finished or writes into the old store', async (at, _what, leaves) => {
    const { m, key, out } = await stored();
    kill(m, at, out);
    const copy = copyWithout(m, leaves), before = tree(copy.gbrain), put = ['put', 'three', '--type', 'secret_file', '--stdin'];
    for (const args of [['status'], ['doctor'], put, ['auto-backup', 'off'], ['backup', '--out', join(copy.root, 'o', 'b.age')]]) {
      const done = await copy.text(args, piped('a third synthetic value, 0123456789')), said = done.out + done.err;
      expect([args[0], done.exit, said.includes('not here, or not whole'), said.includes('is finished now')]).toEqual([args[0]!, 1, true, false]);
    }
    expect(tree(copy.gbrain).replaceAll(/^.*(custody\.lock|\.locks|logs).*$/gm, '')).toBe(before.replaceAll(/^.*(custody\.lock|\.locks|logs).*$/gm, ''));
    await startAgain(copy, null);
    const again = copyWithout(m, leaves);
    await startAgain(again, key);
  }, 120_000);

  test.each(STEPS)('stopped at %s, with a switch record that can not be read: the start-over is the way out, also without the old key', async at => {
    const { m, out } = await stored();
    kill(m, at, out);
    writeFileSync(join(m.gbrain, 'custody-switch.json'), '{');
    expect((await m.run(['remove', '--leftover-notices'])).json.reason).toBe('start_over_incomplete');
    await startAgain(m, null);
  }, 120_000);

  test('the second start-over can be killed at any step too', async () => {
    const { m, out } = await stored();
    kill(m, 'switch_credential', out);
    const lacks = (path: string): boolean => /custody\.new-[0-9a-f]+$/.test(path), args = (copy: Machine) => ['init', '--start-over', '--recovery-out', join(copy.root, 'second.key')];
    const first = copyWithout(m, lacks), steps = JSON.parse(child('custody-kill-child.ts', first, ['0', ...args(first)]).stdout.toString()).steps as string[];
    expect(steps).toEqual(expect.arrayContaining(['switch_recorded', 'switch_credential', 'switch_moved']));
    for (const [index, step] of steps.entries()) {
      const copy = copyWithout(m, lacks);
      expect([step, child('custody-kill-child.ts', copy, [String(index + 1), ...args(copy)]).signal]).toEqual([step, 'SIGKILL']);
      const record = join(copy.gbrain, 'custody-switch.json'), begun = !existsSync(record) || readFileSync(record, 'utf8') !== readFileSync(join(m.gbrain, 'custody-switch.json'), 'utf8');
      expect([step, (await copy.run(['remove', '--leftover-notices'])).json.reason ?? null]).toEqual([step, begun ? null : 'start_over_incomplete']);
      await startAgain(copy, null);
    }
  }, 120_000);

  test('a copy that has the earlier record beside the new store in use: what was stored there since comes back too, and no key is called useless', async () => {
    const { m, out } = await stored();
    kill(m, 'switch_moved', out);
    const record = readFileSync(join(m.gbrain, 'custody-switch.json'));
    expect((await m.run(['put', 'three', '--type', 'secret_file', '--stdin'], piped(value('three')))).exit).toBe(0);
    writeFileSync(join(m.gbrain, 'custody-switch.json'), record, { mode: 0o600 });
    const said = await m.text(['put', 'four', '--type', 'secret_file', '--stdin'], piped(value('four')));
    expect([said.exit, said.err.includes('not whole'), said.err.includes('opens nothing')]).toEqual([1, true, false]);
    await startAgain(m, null, [...IDS, 'three']);
  }, 60_000);

  test('a copy made file by file around a move: whatever is there twice, a command either finishes or names the way out', async () => {
    const { m, out } = await stored(), old = machine(), late = (from: Machine, to: Machine, name: string) => cpSync(join(from.gbrain, name), join(to.gbrain, name), { recursive: true });
    cpSync(m.gbrain, old.gbrain, { recursive: true });
    kill(m, 'switch_moved', out);
    const prepared = readdirSync(m.gbrain).find(name => name.startsWith('custody.new-'))!, moved = readdirSync(m.gbrain).find(name => name.startsWith('custody.old-'))!;
    const both = copyWithout(m, () => false), twice = copyWithout(m, () => false), alone = copyWithout(m, path => path.endsWith(moved));
    // The prepared store was copied before the last move, and the same one again after it.
    cpSync(join(both.gbrain, prepared), both.custody, { recursive: true });
    expect((await both.run(['remove', '--leftover-notices'])).exit).toBe(0);
    await bringBack(both, null, keyIn(out));
    // The old store was copied before the first move, and again after it.
    late(old, twice, 'custody'); late(old, twice, 'creds');
    expect((await twice.run(['remove', '--leftover-notices'])).json.reason).toBe('start_over_incomplete');
    await startAgain(twice, null);
    // The new store is in use, and the old one was not copied.
    renameSync(join(alone.gbrain, prepared), alone.custody);
    expect((await alone.run(['put', 'three', '--type', 'secret_file', '--stdin'], piped(value('three')))).exit).toBe(0);
    expect((await alone.run(['get', 'three', '--recovery-key-stdin', '--out', join(alone.root, 'three')], piped(keyIn(out)))).exit).toBe(0);
  }, 60_000);

  test('a kill after the last move and before the record is gone still counts as finished', async () => {
    const { m, out } = await stored();
    kill(m, 'switch_moved', out);
    renameSync(join(m.gbrain, readdirSync(m.gbrain).find(name => name.startsWith('custody.new-'))!), m.custody);
    expect((await m.run(['status'])).json).toMatchObject({ reason: 'start_over_unfinished', recovery_key: out });
    expect((await m.run(['remove', '--leftover-notices'])).exit).toBe(0);
    await bringBack(m, null, keyIn(out));
  }, 60_000);
});

describe('the old recovery key is lost', () => {
  test('a whole start-over still leaves a way back, and the credentials stay inactive until the owner accepts them', async () => {
    const { m, out } = await stored();
    expect((await m.run(['init', '--start-over', '--recovery-out', out])).exit).toBe(0);
    await bringBack(m, null, keyIn(out));
    expect((await m.run(['status'])).json).toMatchObject({ credentials: 0, unverified: 2, confirmed: false });
  }, 60_000);

  test.skipIf(!existsSync('/dev/shm'))('with the credentials folder on another disk, doctor names both parts, and both come back', async () => {
    const other = mkdtempSync('/dev/shm/custody-test-'), m = machine(), out = join(m.root, 'new.key');
    try {
      await m.init(); rmSync(m.creds, { recursive: true, force: true }); symlinkSync(other, m.creds, 'dir');
      for (const id of IDS) expect((await m.run(['put', id, '--type', 'secret_file', '--stdin'], piped(value(id)))).exit).toBe(0);
      expect((await m.run(['put', 'two', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss'], piped('a newer synthetic value of two'))).exit).toBe(0);
      kill(m, 'switch_credential', out);
      expect((await m.run(['remove', '--leftover-notices'])).exit).toBe(0);
      const said = await m.text(['doctor']), folders = [...new Set([...(said.out + said.err).matchAll(/gbrain custody restore (\S+)/g)].map(match => match[1]!))];
      expect(folders.length).toBe(2);
      for (const folder of folders) { const plan = await m.run(['restore', folder]); await m.run(['restore', folder, '--apply', '--expect', plan.json.hash]); }
      // The older version came from the first folder and the newer one from the second, so nothing says which was in use.
      const get = (...more: string[]) => m.run(['get', 'two', ...more, '--recovery-key-stdin'], piped(keyIn(out))), unsure = await get('--out', join(m.root, 'unsure'));
      expect([unsure.exit, unsure.json.versions.length, existsSync(join(m.root, 'unsure'))]).toEqual([2, 2, false]);
      const newest = [...unsure.json.versions].sort((a, b) => a.updated_at < b.updated_at ? 1 : -1)[0].version_id;
      expect((await get('--version', newest, '--out', join(m.root, 'newest'))).exit).toBe(0);
      expect(readFileSync(join(m.root, 'newest'), 'utf8')).toBe('a newer synthetic value of two');
      const listed = (await m.run(['list'])).json, text = JSON.stringify(listed);
      expect([text.includes('one'), text.includes('two'), (await m.run(['status'])).json.unverified, (await m.run(['doctor'])).out.includes('custody_old_store')]).toEqual([true, true, 2, false]);
    } finally { rmSync(other, { recursive: true, force: true }); }
  }, 60_000);

  test('without the old machine key, or for a folder that was not moved aside here, the recovery key is still needed', async () => {
    const { m, key, out } = await stored(), other = await stored();
    const old = (await m.run(['status'])).json.machine_key.path as string;
    expect((await m.run(['init', '--start-over', '--recovery-out', out])).exit).toBe(0);
    rmSync(old);
    const said = await m.text(['doctor']), doctor = said.out + said.err, folder = oldStore(doctor);
    expect(doctor).not.toContain('or without it');
    for (const path of [folder, other.m.gbrain]) expect((await m.run(['restore', path])).json.code).toBe('custody_recovery_key_required');
    await bringBack(m, key, keyIn(out));
  }, 60_000);

  test('a folder that has the name of a credential file in the old set is reported and stops nothing', async () => {
    const { m, out } = await stored();
    expect((await m.run(['init', '--start-over', '--recovery-out', out])).exit).toBe(0);
    const old = join(m.gbrain, readdirSync(m.gbrain).find(name => name.startsWith('custody.old-'))!);
    mkdirSync(join(old, 'creds', 'extra.yaml.age'));
    expect((await m.text(['doctor'])).out).toContain('or without it');
    const plan = await m.run(['restore', old]), done = await m.run(['restore', old, '--apply', '--expect', plan.json.hash]);
    expect([plan.json.new, plan.json.unreadable_total, done.exit, done.json.restored]).toEqual([IDS, 1, 1, IDS]);
  }, 60_000);

  test('at a terminal it names rotate first and does nothing without a yes, and elsewhere it says so and goes on', async () => {
    const { m, out } = await stored(), before = tree(m.root), asked: string[] = [];
    const answer = (say: string) => ({ person: true, ask: async (question: string) => { asked.push(question); return say; } });
    expect((await m.run(['init', '--start-over', '--recovery-out', out], answer('no'))).json.code).toBe('custody_owner_needed');
    expect([asked.length, asked[0]!.includes('Run gbrain custody recovery rotate, not init --start-over'), tree(m.root)]).toEqual([1, true, before]);
    expect((await m.run(['init', '--start-over', '--recovery-out', out], answer('yes'))).exit).toBe(0);
    const next = await stored(), said = await next.m.text(['init', '--start-over', '--recovery-out', next.out]);
    expect([said.exit, said.err.includes('Run gbrain custody recovery rotate, not init --start-over')]).toEqual([0, true]);
  }, 60_000);
});

test.each(['SIGTERM', 'SIGHUP'] as const)('after %s outside a held part nothing new begins, so nothing is left', signal => {
  const m = machine(), folder = join(m.root, 'left');
  for (let turn = 0; turn < 5; turn++) { const done = child('custody-early-stop-child.ts', m, [signal, folder]); expect([done.status === 0, existsSync(folder)]).toEqual([false, false]); }
});
