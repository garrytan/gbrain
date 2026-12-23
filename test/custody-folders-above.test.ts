/** Nothing readable is written where another user could swap a folder above it. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { __setChangeStepForTest } from '../src/core/custody/change.ts';
import { isOwnGroup, listSharesChange, safeFolder } from '../src/core/custody/owner-only.ts';
import { shellPath } from '../src/core/custody/shown.ts';
import { cleanMachines, machine, memoryStorage, owner, piped, tree, type Machine } from './helpers/custody-home.ts';

const VALUE = 'synthetic value of a deploy file 4417';
const made: string[] = [];
let umask: number | null = null;
afterEach(() => { __setChangeStepForTest(null); if (umask !== null) process.umask(umask); umask = null; cleanMachines(); for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true }); });

const folder = (path: string, mode: number): string => { mkdirSync(path, { recursive: true }); chmodSync(path, mode); return path; };
const checkout = (m: Machine): string => { const path = join(m.root, 'checkout'); mkdirSync(join(path, '.git'), { recursive: true }); return path; };
const store = async (): Promise<{ m: Machine; key: string }> => {
  const m = machine(), { key } = await m.init();
  expect((await m.run(['put', 'deploy', '--type', 'secret_file', '--stdin'], piped(VALUE))).exit).toBe(0);
  return { m, key };
};
/** What gbrain says to a file at `path`. */
function answer(path: string): { reason: string | null; message: string; next: string } {
  try { safeFolder(dirname(path), 'out'); return { reason: null, message: '', next: '' }; }
  catch (error) { const { message, reason, suggestion } = error as Error & { reason: string; suggestion: string }; return { reason, message, next: suggestion }; }
}

describe('another user swaps a folder while a command runs', () => {
  const commands: Array<[string, (out: string) => string[]]> = [
    ['init', out => ['init', '--recovery-out', out]],
    ['recovery rotate', out => ['recovery', 'rotate', '--recovery-out', out]],
    ['machine-key new', out => ['machine-key', 'new', '--recovery-key-stdin', '--machine-key', out]],
    ['get --out', out => ['get', 'deploy', '--out', out]],
  ];
  for (const [name, args] of commands) test(`${name} writes nothing through a link that appears at a missing folder`, async () => {
    const { m, key } = name === 'init' ? { m: machine(), key: '' } : await store();
    const inside = checkout(m), shared = folder(join(m.root, 'shared'), 0o1777), link = join(shared, 'new');
    const before = tree(m.root);
    let swapped = false;
    __setChangeStepForTest(() => { if (!swapped) { swapped = true; symlinkSync(inside, link); } });
    const done = await m.run(args(join(link, 'the.key')), name === 'machine-key new' ? piped(key) : owner);
    __setChangeStepForTest(null);
    expect(readdirSync(inside)).toEqual(['.git']);
    expect([done.exit, done.json.code, done.json.reason, tree(m.root)]).toEqual([2, 'custody_destination_unsafe', 'new_folder_in_shared_place', before]);
    expect(done.out).toContain(`mkdir -m 700 ${shellPath(join(realpathSync(shared), 'new'))}`);
  }, 60_000);

  for (const [name, args] of commands) test(`${name} follows no link that was there before, in a folder that others can change`, async () => {
    const { m, key } = name === 'init' ? { m: machine(), key: '' } : await store();
    const mine = folder(join(m.root, 'mine'), 0o700), shared = folder(join(m.root, 'shared'), 0o777), deps = name === 'machine-key new' ? piped(key) : owner;
    symlinkSync(mine, join(shared, 'link')); symlinkSync(join(shared, 'link'), join(m.root, 'own'));
    const before = tree(m.root);
    for (const way of [join(shared, 'link'), join(m.root, 'own')]) {
      const done = await m.run(args(join(way, 'the.key')), deps);
      expect([readdirSync(mine), done.exit, done.json.reason]).toEqual([[], 2, 'folder_open_to_others']);
    }
    expect(tree(m.root)).toBe(before);
  }, 60_000);

  test('a trial restore makes its folder only where nobody else can change one', async () => {
    const { m, key } = await store(), { target } = memoryStorage(), shared = folder(join(m.root, 'shared'), 0o777), mine = folder(join(shared, 'mine'), 0o700), at = process.cwd();
    expect((await m.run(['backup'], { target })).exit).toBe(0);
    symlinkSync(mine, join(shared, 'link')); symlinkSync(join(shared, 'link'), join(m.root, 'own'));
    const confirm = (temporary: string) => { m.env.TMPDIR = temporary; return m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), target }); };
    try {
      process.chdir(mine);
      for (const way of [mine, join(shared, 'link'), join(m.root, 'own'), '.']) { const done = await confirm(way); expect([way, done.exit, done.json.reason, done.json.fix ?? done.out]).toEqual([way, 2, 'folder_open_to_others', expect.stringContaining('TMPDIR')]); }
      expect(readdirSync(mine)).toEqual([]);
      chmodSync(shared, 0o755);
      for (const way of [mine, join(m.root, 'own'), '.']) expect([way, (await confirm(way)).json.restore_proven]).toEqual([way, true]);
    } finally { process.chdir(at); }
  }, 60_000);

  test('recovery rotate says where the new key is, by the real path', async () => {
    const { m } = await store(), mine = folder(join(m.root, 'mine'), 0o700);
    symlinkSync(mine, join(m.root, 'own'));
    const said = await m.text(['recovery', 'rotate', '--recovery-out', join(m.root, 'own', 'new.key')], owner), path = join(realpathSync(mine), 'new.key');
    expect([said.exit, said.out.includes(`written to ${path}`), existsSync(path)]).toEqual([0, true, true]);
    expect((await m.run(['recovery', 'rotate', '--recovery-out', join(mine, 'next.key')], owner)).json.recovery_out).toBe(join(realpathSync(mine), 'next.key'));
  }, 60_000);

  test('restore --write-files writes no readable file through a folder that was swapped', async () => {
    const { m: from, key } = await store(), backup = join(from.root, 'copies', 'store.age');
    expect((await from.run(['backup', '--out', backup])).exit).toBe(0);
    const m = machine(), inside = checkout(m), shared = folder(join(m.root, 'shared'), 0o777), out = join(shared, 'readable');
    const args = ['restore', backup, '--recovery-key-stdin', '--write-files', out], before = tree(m.root);
    const plan = await m.run(args, piped(key));
    let swapped = false;
    __setChangeStepForTest(() => { if (!swapped && existsSync(join(out, 'files'))) { swapped = true; renameSync(out, `${out}-aside`); mkdirSync(out); symlinkSync(inside, join(out, 'files')); } });
    await m.run([...args, '--apply', '--expect', plan.json.hash ?? '0'], piped(key));
    __setChangeStepForTest(null);
    expect(readdirSync(inside)).toEqual(['.git']);
    expect([plan.exit, plan.json.reason, tree(m.root)]).toEqual([2, 'folder_open_to_others', before]);
    expect(plan.json.message).toContain(shellPath(realpathSync(shared)));
  }, 60_000);
});

describe('which folders are refused', () => {
  const root = (): string => { const path = realpathSync(mkdtempSync(join(tmpdir(), 'custody-above-'))); made.push(path); return path; };

  test('one that others can write to, wherever it is on the way, and it is named', () => {
    const at = root(), open = folder(join(at, 'open'), 0o777), below = folder(join(open, 'mine'), 0o700);
    for (const path of [join(open, 'a'), join(below, 'a'), join(below, 'new', 'a')]) {
      const { reason, message, next } = answer(path);
      expect([path, reason, message.includes(`${shellPath(open)}, so`), message.includes('Nothing was written'), next.includes(`chmod go-w ${shellPath(open)}`), next.includes(`chmod +t ${shellPath(open)}`)]).toEqual([path, 'folder_open_to_others', true, true, true, process.platform !== 'darwin']);
    }
    if (process.platform !== 'darwin') { chmodSync(open, 0o1777); expect(answer(join(below, 'new', 'a')).reason).toBeNull(); }
    chmodSync(open, 0o755);
    expect(answer(join(below, 'new', 'a')).reason).toBeNull();
    expect(readdirSync(below)).toEqual([]);
  });

  test('one that belongs to another user', () => {
    const at = root(), user = spyOn(process, 'geteuid').mockReturnValue(process.geteuid!() + 1);
    try {
      const { reason, message } = answer(join(at, 'a'));
      expect(reason).toBe('folder_of_another_user');
      expect(message).toContain('belongs to another user');
    } finally { user.mockRestore(); }
    expect(answer(join(at, 'a')).reason).toBeNull();
  });

  test('a missing one below a folder such as /tmp, and the way around it works', () => {
    const shared = folder(join(root(), 'shared'), 0o1777), missing = join(shared, 'it is', 'deep');
    const { reason, next } = answer(join(missing, 'a'));
    expect(reason).toBe('new_folder_in_shared_place');
    const line = next.match(/mkdir -m 700 .*?(?= and run)/)![0];
    expect(spawnSync('bash', ['-c', line]).status).toBe(0);
    expect(answer(join(missing, 'a')).reason).toBeNull();
    expect(answer(join(shared, 'a')).reason).toBeNull();
  });

  test('a missing one that the settings here would open to others', () => {
    const at = root(), new2 = join(at, 'one', 'two', 'a');
    umask = process.umask(0);
    expect(answer(new2).reason).toBeNull();
    chmodSync(at, 0o755);
    const { reason, next } = answer(new2);
    expect([reason, next.includes(`mkdir -m 700 ${shellPath(join(at, 'one'))}`)]).toEqual(['new_folder_open_to_others', true]);
    mkdirSync(join(at, 'one'), { mode: 0o700 });
    expect(answer(new2).reason).toBeNull();
    process.umask(0o022);
    expect(answer(join(at, 'other', 'two', 'a')).reason).toBeNull();
  });

  test('a link on the way is followed, and the place behind it is looked at too', () => {
    const at = root(), good = folder(join(at, 'good'), 0o755), open = folder(join(at, 'open'), 0o777), below = folder(join(open, 'mine'), 0o700);
    symlinkSync(good, join(at, 'to-good')); symlinkSync(below, join(at, 'to-open')); symlinkSync(join(at, 'nowhere'), join(at, 'to-nothing'));
    expect(['to-good', 'to-open', 'to-nothing'].map(name => answer(join(at, name, 'a')).reason)).toEqual([null, 'folder_open_to_others', null]);
    expect(safeFolder(join(at, 'to-good', 'x'), 'out')).toBe(join(good, 'x'));
  });

  test('every link of a chain is looked at, and so is the folder that each one is in', () => {
    const at = root(), good = folder(join(at, 'good'), 0o755), open = folder(join(at, 'open'), 0o777);
    symlinkSync(good, join(open, 'hop')); symlinkSync(join(open, 'hop'), join(at, 'first')); symlinkSync('../open/../good', join(good, 'around')); symlinkSync('round', join(at, 'round'));
    expect(['first', 'good/around', 'round'].map(name => [answer(join(at, name, 'a')).reason, answer(join(at, name, 'a')).message.includes(shellPath(name === 'round' ? join(at, name) : open))])).toEqual([['folder_open_to_others', true], ['folder_open_to_others', true], ['folder_unknown', true]]);
    chmodSync(open, 0o755);
    expect(safeFolder(join(at, 'first'), 'out')).toBe(good);
    expect(safeFolder(join(at, 'good', 'around', 'new'), 'out')).toBe(join(good, 'new'));
  });

  test.if(process.platform === 'linux' && process.getuid!() === process.getgid!())('a folder that the user\'s own group may change is accepted, one with an access list is not', () => {
    const at = folder(join(root(), 'home'), 0o775);
    expect(answer(join(at, 'new', 'a')).reason).toBeNull();
    if (spawnSync('setfacl', ['-m', 'u:12345:rwx', at]).status === 0) expect(answer(join(at, 'a')).reason).toBe('folder_open_to_others');
  });

  test('a link that goes back up from a folder that is missing leads nowhere', () => {
    const at = root(), open = folder(join(at, 'open'), 0o777);
    for (const [name, to] of [['back', 'missing/../../open'], ['far', `${at}/missing/../open/new`]] as const) {
      symlinkSync(to, join(at, name));
      expect([name, answer(join(at, name, 'a')).reason]).toEqual([name, 'folder_unknown']);
    }
    expect(readdirSync(open)).toEqual([]);
  });

  test('a group that has no name can be anybody\'s', () => {
    expect([isOwnGroup(1234567, 7654321), isOwnGroup(process.getuid!(), 7654321)]).toEqual([false, false]);
  });

  const other = process.getgroups!().find(group => group !== 0 && group !== process.getuid!());
  test.if(process.platform === 'linux' && other !== undefined)('a folder that another group may change is refused', () => {
    const at = folder(join(root(), 'team'), 0o755);
    chownSync(at, -1, other!);
    expect(answer(join(at, 'a')).reason).toBeNull();
    chmodSync(at, 0o775);
    expect(answer(join(at, 'a')).reason).toBe('folder_open_to_others');
  });

  test.if(process.platform === 'darwin')('a real access list on macOS', () => {
    const at = folder(join(root(), 'shared'), 0o755), list = (...words: string[]): void => { expect(spawnSync('chmod', [...words, at]).status).toBe(0); };
    list('+a', 'everyone deny delete');
    expect(answer(join(at, 'a')).reason).toBeNull();
    list('+a', 'group:staff allow add_file,delete_child');
    expect(answer(join(at, 'a')).reason).toBe('folder_open_to_others');
    list('-N');
    expect(answer(join(at, 'new', 'a')).reason).toBeNull();
  });

  test('an access list of macOS counts when it lets somebody else change the folder', () => {
    const list = (...rows: string[]): string => ['!#acl 1', ...rows, ''].join('\n'), id = 'ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C';
    expect(listSharesChange('', 501)).toBe(false);
    expect(listSharesChange(list(`group:${id}:everyone:12:deny:delete`), 501)).toBe(false);
    expect(listSharesChange(list(`user:${id}:me:501:allow:write,delete_child`, `user:${id}:root:0:allow:write`), 501)).toBe(false);
    expect(listSharesChange(list(`group:${id}:staff:20:allow:read,execute`), 501)).toBe(false);
    for (const right of ['write', 'append', 'delete', 'delete_child', 'writesecurity', 'chown']) expect([right, listSharesChange(list(`group:${id}:everyone:12:deny:delete`, `group:${id}:staff:20:allow,directory_inherit:read,${right}`), 501)]).toEqual([right, true]);
  });
});

describe('what keeps working', () => {
  test('a new file straight in the temporary folder, and one below several missing folders at home', async () => {
    const m = machine(), key = join(realpathSync(tmpdir()), `${basename(m.root)}.key`), deep = join(m.home, 'a', 'b', 'c', 'value');
    made.push(key);
    expect((await m.run(['init', '--recovery-out', key])).exit).toBe(0);
    expect((await m.run(['put', 'deploy', '--type', 'secret_file', '--stdin'], piped(VALUE))).exit).toBe(0);
    expect((await m.run(['get', 'deploy', '--out', deep], owner)).exit).toBe(0);
    expect(readFileSync(deep, 'utf8')).toBe(VALUE);
  }, 60_000);

  test('a store below a folder that others can write to is still read, backed up and restored from', async () => {
    const { m, key } = await store(), backup = join(m.root, 'copies', 'store.age'), out = join(m.root, 'value');
    chmodSync(m.home, 0o777);
    for (const args of [['status'], ['list'], ['backup', '--out', backup], ['get', 'deploy', '--out', out]]) expect([args[0], (await m.run(args, owner)).exit]).toEqual([args[0], args[0] === 'status' ? expect.any(Number) : 0]);
    expect(readFileSync(out, 'utf8')).toBe(VALUE);
    const next = machine(), readable = join(next.root, 'readable'), args = ['restore', backup, '--recovery-key-stdin', '--write-files', readable];
    const plan = await next.run(args, piped(key));
    expect((await next.run([...args, '--apply', '--expect', plan.json.hash], piped(key))).exit).toBe(0);
    expect(readFileSync(join(readable, 'files', 'deploy'), 'utf8')).toBe(VALUE);
    expect(dirname(readable)).toBe(next.root);
  }, 60_000);
});
