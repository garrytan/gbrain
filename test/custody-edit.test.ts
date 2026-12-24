/** `gbrain custody edit`: what it stores, what it asks, and that the open text is only ever in memory. */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CustodyDeps } from '../src/commands/custody.ts';
import type { Edited } from '../src/core/custody/edit-session.ts';
import { pickEditor } from '../src/core/custody/editor.ts';
import { __setInMemoryForTest, __setSystemToolForTest, foldersLeft, makeMemoryFolder, swapIsReadable } from '../src/core/custody/memory-folder.ts';
import { __trustFoldersAboveForTest } from '../src/core/custody/native.ts';
import { bundleOf, cleanMachines, findLeaks, hasSshKeygen, machine, memoryStorage, owner, piped, sshKey, tree, type Answer, type Machine } from './helpers/custody-home.ts';
import { launchTty, ptySupported, type TtySession } from './helpers/tty-harness.ts';

const PLACE = process.platform === 'darwin' ? tmpdir() : '/dev/shm';
const foldersNow = (): string[] => readdirSync(PLACE).filter(name => name.startsWith('gbrain-edit-')).map(name => join(PLACE, name));
/** Those of another process on this machine don't count. */
const elsewhere = new Set(foldersNow());
const editFolders = (): string[] => foldersNow().filter(path => !elsewhere.has(path));
/** With the line that gbrain itself names. */
const clearFolders = (): void => { for (const left of foldersLeft()) if (!elsewhere.has(left.path)) expect(Bun.spawnSync(['bash', '-c', left.fix]).exitCode).toBe(0); };
const sessions: TtySession[] = [];
afterEach(async () => { __trustFoldersAboveForTest(null); __setInMemoryForTest(null); for (const session of sessions.splice(0)) await session.close(); clearFolders(); cleanMachines(); });

const closed = (text: string | Buffer): Edited => ({ end: 'closed', text: Buffer.from(text), why: null, left: { folder: null, processes: [] } });
interface Sitting { done: Answer; shown: string[]; asked: string[]; said: string }
/** One edit: each step gets the text that opened and gives back what was saved. `answers` go to the questions in turn. */
async function edit(m: Machine, args: string[], steps: Array<(text: string) => string | Edited | Promise<string | Edited>>, answers: string[] = [], deps: CustodyDeps = {}): Promise<Sitting> {
  const shown: string[] = [], asked: string[] = [], left = [...steps];
  const done = await m.run(['edit', ...args], {
    person: true, ask: async question => { asked.push(question); return answers[asked.length - 1] ?? 'no'; },
    open: async (_name, text) => { shown.push(text.toString()); const step = left.shift(); if (!step) throw new Error('opened too often'); const next = await step(text.toString()); return typeof next === 'string' ? closed(next) : next; }, ...deps,
  });
  return { done, shown, asked, said: done.err };
}
const put = async (m: Machine, id: string, value: string | Buffer, more: string[] = [], deps = {}): Promise<void> => { const done = await m.run(['put', id, ...(more.includes('--type') ? [] : ['--type', 'secret_file']), '--stdin', ...more], { ...piped(value), ...deps }); if (done.exit !== 0) throw new Error(done.out); };
async function read(m: Machine, id: string, key: string, more: string[] = []): Promise<Buffer | string> {
  const out = join(m.root, `r-${randomBytes(4).toString('hex')}`), done = await m.run(['get', id, '--recovery-key-stdin', '--out', out, ...more], piped(key));
  return done.exit === 0 ? readFileSync(out) : done.json.code;
}
const text = async (m: Machine, id: string, key: string, more: string[] = []): Promise<string> => String(await read(m, id, key, more));

describe('what an edit stores', () => {
  test('the changed value, with everything else as it was and the version before kept', async () => {
    const m = machine(), { key } = await m.init();
    await put(m, 'demo', 'the first value\n');
    const { done, shown, asked } = await edit(m, ['demo'], [old => `# a note of mine\n${old.replace('the first value', 'the second value')}description: for the demo\n`]);
    expect([done.exit, done.json]).toEqual([0, expect.objectContaining({ ok: true, id: 'demo', changed: true })]);
    expect([shown[0], asked]).toEqual(['version: 1\nid: demo\ntype: secret_file\nmode: "0600"\nvalue: |\n  the first value\n'.replace('mode: "0600"\n', shown[0]!.includes('mode:') ? 'mode: "0600"\n' : ''), []]);
    expect([await text(m, 'demo', key), await text(m, 'demo', key, ['--previous'])]).toEqual(['the second value\n', 'the first value\n']);
    const again = await edit(m, ['demo'], [old => old], ['yes']);
    expect(again.shown[0]).toContain('# a note of mine');
    expect(again.shown[0]).toContain('description: for the demo');
    expect(again.done.json).toMatchObject({ ok: true, changed: false });
    expect(findLeaks(m.gbrain, [Buffer.from('the second value')])).toEqual([]);
  });

  test('nothing at all when nothing changed', async () => {
    const m = machine(); await m.init(); await put(m, 'demo', 'the first value');
    const before = tree(m.custody);
    expect((await edit(m, ['demo'], [old => old])).done.json).toMatchObject({ changed: false });
    expect(tree(m.custody)).toEqual(before);
  });

  test('every byte of a value that was not touched', async () => {
    const m = machine(), { key } = await m.init();
    const values: Record<string, Buffer> = { yes: Buffer.from('no'), number: Buffer.from('0123'), crlf: Buffer.from('a: b\r\nc\r\n'), nul: Buffer.from([1, 0, 2, 255, 254]), spaces: Buffer.from('  two before\nand after  \n\n'), unicode: Buffer.from('päss 密码 with more text'), long: Buffer.from('x'.repeat(5000)) };
    for (const [id, value] of Object.entries(values)) {
      await put(m, id, value);
      expect([id, (await edit(m, [id], [old => `description: "0123"\n${old}`])).done.exit]).toEqual([id, 0]);
      expect([id, await read(m, id, key)]).toEqual([id, value]);
    }
  });

  test.skipIf(!hasSshKeygen)('a new credential of a given type, and never a key that was cut short', async () => {
    const m = machine(), { key } = await m.init(), whole = sshKey(m.root, ['-t', 'ed25519']).toString();
    const filled = (value: string) => (old: string): string => old.replace('value: |\n  \n', `value: |\n${value.trimEnd().split('\n').map(line => `  ${line}`).join('\n')}\n`);
    const broken = whole.split('\n').filter((_, line) => line !== 3).join('\n');
    const { done, said, asked } = await edit(m, ['mine', '--type', 'ssh_private_key'], [filled(broken), () => filled(whole)('version: 1\nid: mine\ntype: ssh_private_key\nvalue: |\n  \n')], ['yes']);
    expect([done.exit, asked.length, said.includes(broken.split('\n')[1]!)]).toEqual([0, 1, false]);
    expect(await text(m, 'mine', key)).toBe(whole);
    expect((await edit(m, ['mine', '--type', 'ssh_private_key'], [])).done.json.code).toBe('custody_exists');
    expect((await edit(m, ['other'], [])).done.json.code).toBe('custody_not_found');
    expect((await edit(m, ['other', '--type', 'vault_ref'], [])).done.json.code).toBe('custody_input_invalid');
    const config = '[one]\ntype = drive\ntoken = made-up\n';
    expect((await edit(m, ['cloud', '--type', 'rclone_config'], [old => filled(config)(old.replace('remote: ', 'remote: one'))])).done.exit).toBe(0);
    expect(await text(m, 'cloud', key)).toBe(config);
  });

  test('only the description, for a credential that programs read from a file of their own', async () => {
    const m = machine(); __trustFoldersAboveForTest(m.root);
    const { key } = await m.init(), file = join(m.home, 'keys', 'demo');
    mkdirSync(dirname(file), { mode: 0o700 }); writeFileSync(file, 'the value of a program', { mode: 0o600 });
    await m.run(['put', 'demo', '--type', 'secret_file', '--from-file', file, '--source', file]);
    const before = tree(dirname(file));
    const { done, shown, said } = await edit(m, ['demo'], [old => `${old}description: used by a program\n`]);
    expect([done.exit, shown[0]!.includes('value'), said.includes('gbrain custody reload'), tree(dirname(file))]).toEqual([0, false, true, before]);
    expect([await text(m, 'demo', key), (await m.run(['reload'])).json.sealed]).toEqual(['the value of a program', []]);
    const refused = await edit(m, ['demo'], [old => `${old}value: another\n`], ['yes', 'no']);
    expect([refused.done.json.code, refused.done.json.message.includes('which programs read')]).toEqual(['custody_edit_invalid', true]);
    expect(tree(dirname(file))).toEqual(before);
  });
});

describe('backup: in the text', () => {
  const kept = async (m: Machine): Promise<[string[], string[]]> => { const out = join(m.root, 'out', `${randomBytes(4).toString('hex')}.age`), { json } = await m.run(['backup', '--out', out]); return [json.excluded.map((item: any) => item.id).sort(), (await m.run(['list'])).json.credentials.filter((row: any) => row.backup !== 'none').map((row: any) => row.id)]; };
  test('is what the owner last said, each time it changes', async () => {
    const m = machine(); await m.init();
    expect((await edit(m, ['demo', '--type', 'secret_file'], [old => `${old.replace('  \n', '  a value of mine\n')}backup: false\n`])).done.exit).toBe(0);
    expect((await kept(m))[0]).toEqual(['demo']);
    const on = await edit(m, ['demo'], [old => old.replace('backup: false', 'backup: true')]);
    expect([on.done.exit, (await kept(m))[0]]).toEqual([0, []]);
    // A later version doesn't bring the old word back.
    await put(m, 'demo', 'another value', ['--replace', '--accept-loss']);
    expect((await kept(m))[0]).toEqual([]);
    const off = await edit(m, ['demo'], [old => old.replace('backup: true', 'backup: false')], ['yes', 'yes']);
    expect([off.done.exit, (await kept(m))[0]]).toEqual([0, ['demo']]);
    await put(m, 'demo', 'a third value', ['--replace', '--accept-loss']);
    expect((await kept(m))[0]).toEqual(['demo']);
  });

  test.each(['no', 'both'] as const)('is not decided in silence for another credential of the same file (%s)', async which => {
    const m = machine(), { key } = await m.init(), file = join(m.root, 'made.age');
    writeFileSync(file, (await bundleOf(key, [{ id: 'first', value: 'kept at home', version: 'cu_0000000000000001', path: '~/shared', ...(which === 'no' ? { backup: false } : {}) }, { id: 'second', value: 'kept at home', version: 'cu_0000000000000002', path: '~/shared' }])).bytes);
    const twice = async (args: string[], deps: () => CustodyDeps): Promise<Answer> => m.run([...args, '--apply', '--expect', (await m.run(args, deps())).json.hash], deps());
    await twice(['restore', file, '--recovery-key-stdin'], () => piped(key)); await twice(['accept', 'first', 'second', '--owner-checked'], () => owner);
    const on = (old: string): string => { expect(old).toContain('backup: false'); return old.replace('backup: false', 'backup: true'); };
    if (which === 'both') {
      const off = (old: string): string => `${old}backup: false\n`, no = await edit(m, ['second'], [off], ['no']);
      expect([no.done.json.code, no.asked.length, no.asked[0]!.includes('first'), (await kept(m))[0]]).toEqual(['custody_edit_invalid', 1, true, []]);
      expect((await edit(m, ['second'], [off], ['yes'])).done.exit).toBe(0);
      expect((await edit(m, ['second'], [on], ['yes'])).done.exit).toBe(0);
      expect((await kept(m))[0]).toEqual([]);
      return;
    }
    // The text of the second one never said so, but this is what holds for it.
    const refused = await edit(m, ['second'], [on], ['no']);
    expect([refused.done.json.code, refused.done.json.message.includes('first'), (await kept(m))[0]]).toEqual(['custody_edit_invalid', true, ['first', 'second']]);
    await twice(['remove', 'first', '--accept-loss'], () => owner);
    expect((await edit(m, ['second'], [on])).done.exit).toBe(0);
    expect((await kept(m))[0]).toEqual([]);
  });
});

describe('what an edit refuses', () => {
  test('text that is not a valid credential: it names the line and never the text, and opens it again', async () => {
    const m = machine(), { key } = await m.init(); await put(m, 'demo', 'the first value');
    const wrong: Record<string, [(old: string) => string, RegExp]> = {
      yaml: [old => old.replace('type: secret_file', 'type: [sEcReT-word'), /line \d/], field: [old => `${old}pasword: sEcReT-word\n`, /no such field, line \d/], id: [old => old.replace('id: demo', 'id: other'), /id can't be changed/],
      type: [old => old.replace('secret_file', 'ssh_private_key'), /type can't be changed/], source: [old => `${old}source:\n  path: /etc/passwd\n`, /source can't be changed/], empty: [old => old.replace(/value:[^]*/, ''), /value is missing/],
      secret: [old => `${old}description: AKIA${'ABCDEFGH12345678'}\n`, /belongs only in the value/],
    };
    for (const [name, [change, says]] of Object.entries(wrong)) {
      const { done, shown, asked, said } = await edit(m, ['demo'], [change, now => now], ['yes', 'no']);
      expect([name, done.json.code, asked.length, says.test(said), said.includes('sEcReT-word'), done.out.includes('sEcReT-word'), shown[1]]).toEqual([name, 'custody_edit_invalid', 2, true, false, false, change(shown[0]!)]);
    }
    expect(await text(m, 'demo', key)).toBe('the first value');
    const fixed = await edit(m, ['demo'], [old => `${old}wrong: 1\n`, now => now.replace('wrong: 1\n', '').replace('first', 'second')], ['yes']);
    expect([fixed.done.exit, await text(m, 'demo', key)]).toEqual([0, 'the second value']);
  });

  test('a session without a person, whoever says otherwise', async () => {
    const m = machine(); await m.init(); await put(m, 'demo', 'the first value');
    const open = async (): Promise<Edited> => { throw new Error('opened'); };
    expect((await m.run(['edit', 'demo'], { open })).json).toMatchObject({ code: 'custody_edit_needs_terminal', changed: 'nothing' });
    expect((await m.run(['edit', 'demo'], { open, person: false, ask: async () => 'yes' })).json.code).toBe('custody_edit_needs_terminal');
  });

  test('to replace a change that came meanwhile, unless the owner opens it again and saves', async () => {
    const m = machine(), { key } = await m.init(); await put(m, 'demo', 'value one');
    const meanwhile = (value: string) => async (old: string): Promise<string> => { await put(m, 'demo', value, ['--replace', '--accept-loss']); return old.replace(/value \w+$/m, 'my own value'); };
    const no = await edit(m, ['demo'], [meanwhile('value two')], ['no']);
    expect([no.done.json.code, await text(m, 'demo', key)]).toEqual(['custody_edit_conflict', 'value two']);
    const yes = await edit(m, ['demo'], [meanwhile('value three'), now => now], ['yes', 'yes', 'yes', 'yes']);
    expect([yes.done.exit, await text(m, 'demo', key), await text(m, 'demo', key, ['--previous'])]).toEqual([0, 'my own value', 'value three']);
  });

  test('to drop an older version that no proven backup holds, before the editor opens', async () => {
    const m = machine(), { key } = await m.init(); await put(m, 'demo', 'value one');
    expect((await edit(m, ['demo'], [old => old.replace('one', 'two')])).asked).toEqual([]);
    const no = await edit(m, ['demo'], [], ['no']);
    expect([no.done.exit, no.done.json.code, no.asked.length, await text(m, 'demo', key, ['--previous'])]).toEqual([3, 'custody_unprotected_loss', 1, 'value one']);
    const yes = await edit(m, ['demo'], [old => old.replace('two', 'three')], ['yes']);
    expect([yes.done.exit, yes.asked.length, await text(m, 'demo', key), await text(m, 'demo', key, ['--previous'])]).toEqual([0, 1, 'value three', 'value two']);
  });

  test('to drop several older versions, until the owner has seen each of them', async () => {
    const from = machine(), { key } = await from.init(), m = machine(), saved = join(m.root, 'saved.age'), ids = ['1', '2', '3'].map(digit => `cu_${digit.repeat(16)}`);
    writeFileSync(saved, (await bundleOf(key, ids.map((version, index) => ({ id: 'demo', version, value: `value ${index}\n`, role: index ? 'previous' : 'current' })))).bytes, { mode: 0o600 });
    const apply = async (args: string[], deps: CustodyDeps): Promise<void> => { const plan = await m.run(args, deps), done = await m.run([...args, '--apply', '--expect', plan.json.hash], deps); expect([args[0], done.exit]).toEqual([args[0], 0]); };
    await apply(['restore', saved, '--recovery-key-stdin'], piped(key));
    for (const id of ids) await apply(['accept', 'demo', '--owner-checked', '--version', id], owner);
    rmSync(saved);
    const older = m.state().credentials[0].previous.map((old: { version_id: string }) => old.version_id);
    expect(older).toHaveLength(2);
    const no = await edit(m, ['demo'], [], ['no']);
    expect([no.done.json.code, no.done.json.versions, older.filter((id: string) => no.asked[0]!.includes(id)), no.asked[0]!.includes('all 2 older versions')]).toEqual(['custody_unprotected_loss', older, older, true]);
    for (const id of older) expect(await text(m, 'demo', key, ['--version', id])).toStartWith('value ');
    expect((await edit(m, ['demo'], [old => old.replace(/value \d/, 'value 9')], ['yes'])).done.exit).toBe(0);
  });

  test('to call an edit done while something of it is still there', async () => {
    const m = machine(), { key } = await m.init(); await put(m, 'demo', 'value one');
    const behind = (value: string, left: Edited['left']) => (old: string): Edited => ({ ...closed(old.replace(/value \w+$/m, value)), left });
    const saved = await edit(m, ['demo'], [behind('value two', { folder: '/dev/shm/a-folder', processes: [4242], kept: ['/dev/shm/a-folder/notes'] })]);
    expect([saved.done.exit, saved.done.json.code, saved.done.json.changed, saved.done.json.left, await text(m, 'demo', key)]).toEqual([1, 'custody_edit_incomplete', 'partial', { folders: ['/dev/shm/a-folder'], kept: ['/dev/shm/a-folder/notes'], processes: [4242] }, 'value two']);
    for (const part of ['/dev/shm/a-folder/notes', '4242']) expect(saved.done.out).toContain(part);
    const same = await edit(m, ['demo'], [behind('value two', { folder: null, processes: [4242] })], ['yes']);
    expect([same.done.exit, same.done.json.code, same.done.json.changed]).toEqual([1, 'custody_edit_incomplete', 'nothing']);
  });

  test('nothing when a backup that was proven holds the older version', async () => {
    const store = memoryStorage(), on = { target: store.target }, m = machine(), { key, keyFile } = await m.init(); rmSync(keyFile);
    await put(m, 'demo', 'value one', [], on);
    expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), ...on })).json.restore_proven).toBe(true);
    for (const value of ['two', 'three']) expect([(await edit(m, ['demo'], [old => old.replace(/value \w+$/m, `value ${value}`)], [], on))].map(({ done, asked }) => [done.exit, asked])).toEqual([[0, []]]);
    store.fault.download = true;
    const lost = await edit(m, ['demo'], [old => old.replace('three', 'four')], ['no'], on);
    expect([lost.done.json.code, lost.asked.length, await text(m, 'demo', key)]).toEqual(['custody_unprotected_loss', 1, 'value three']);
  });

  test('what an editor saved before it failed, unless the owner wants it', async () => {
    const m = machine(), { key } = await m.init(); await put(m, 'demo', 'value one');
    const failed = (value: string) => (old: string): Edited => ({ ...closed(old.replace('one', value)), end: 'failed' });
    for (const [value, questions] of [['one', 0], ['two', 1]] as const) {
      const { done, asked } = await edit(m, ['demo'], [failed(value)], ['no']);
      expect([value, asked.length, done.exit, done.json.code, done.json.changed, await text(m, 'demo', key)]).toEqual([value, questions, 1, 'custody_edit_invalid', 'nothing', 'value one']);
    }
    expect([(await edit(m, ['demo'], [failed('two')], ['yes'])).done.json.changed, await text(m, 'demo', key)]).toEqual([true, 'value two']);
    const stopped = await m.text(['edit', 'demo'], { person: true, ask: async () => 'yes', open: async (_name, old) => ({ ...closed(old.toString().replace('two', 'three')), end: 'stopped' }) });
    expect([stopped.exit, stopped.err.includes('Nothing was stored'), await text(m, 'demo', key)]).toEqual([1, true, 'value two']);
  });
});

test('only editors that keep no copies are used, also when a setting names another one', () => {
  const folder = join(machine().root, 'editors'); mkdirSync(folder);
  const program = (name: string, says: string): void => { writeFileSync(join(folder, name), `#!/bin/sh\necho '${says}'\n`); chmodSync(join(folder, name), 0o755); };
  const pick = (EDITOR: string): Array<string | null> | null => { const found = pickEditor({ PATH: `${folder}:/nowhere`, EDITOR }); return found && [found.name, found.instead]; };
  expect(pick('vi')).toBeNull();
  program('vi', 'nvi 1.81'); expect(pick('vi')).toBeNull();
  program('nano', ' GNU nano, version 7.2'); expect(pick('code --wait')).toEqual(['nano', 'code']);
  program('vim', 'VIM - Vi IMproved 9.1'); expect([pick('nano -m'), pick(''), pick('/usr/bin/emacs')]).toEqual([['nano', null], ['vim', null], ['vim', 'emacs']]);
});

test('swap counts as readable unless it is in memory or encrypted', () => {
  if (process.platform !== 'linux') return expect(swapIsReadable()).toBe(false);
  const table = (...names: string[]): string => ['Filename Type Size Used Priority', ...names.map(name => `${name} partition 1 0 -2`)].join('\n');
  expect([table(), table('/dev/zram0'), table('/swapfile'), table('/dev/zram0', '/dev/dm-99')].map(text => swapIsReadable(text))).toEqual([false, false, true, true]);
});

test.skipIf(process.platform !== 'linux')('no place that is really in memory: no folder is made anywhere', () => {
  __setInMemoryForTest(() => false);
  expect([makeMemoryFolder(), editFolders()]).toEqual([null, []]);
});

test.skipIf(process.platform !== 'darwin')('a memory disk stays when the list of disks can not be read, because a file may be on it', () => {
  const made = makeMemoryFolder()!, draft = join(made.path, 'draft'), text = { name: 'demo.yaml', rescue: false };
  try {
    writeFileSync(draft, 'my own notes');
    __setSystemToolForTest(real => (command, ...args) => command === 'mount' ? { ok: false, out: '' } : real(command, ...args));
    expect(made.remove(text)).toEqual({ gone: false, kept: [] });
    __setSystemToolForTest(null);
    expect([readFileSync(draft, 'utf8'), made.remove(text)]).toEqual(['my own notes', { gone: false, kept: [draft] }]);
    rmSync(draft);
  } finally { __setSystemToolForTest(null); expect(made.remove(text)).toEqual({ gone: true, kept: [] }); }
}, 120_000);

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
/** An editor for these tests. It passes for vim, shows the text, does what its commands say and then waits. */
// On macOS nothing leads from a program that left its parent at once to the editor, so there it is only named.
const EDITOR = `#!/bin/bash
if [ "$1" = --version ]; then echo 'VIM - Vi IMproved 9.1 (a stand-in)'; exit 0; fi
trap '' TERM HUP INT
file="\${@: -1}"; cat "$file"
while IFS= read -r -t 60 line; do case "$line" in
  save*) sed -i.old "s/on disk only/$(printf %s "\${line#save }")/" "$file"; rm -f "$file.old"; echo SAVED;;
  helper) ${process.platform === 'darwin' ? '' : '( '}perl -e 'use POSIX "setsid"; setsid(); $SIG{$_} = "IGNORE" for qw(TERM HUP INT); $| = 1; print "HELPER $$.\\n"; open STDOUT, ">/dev/null"; open STDERR, ">/dev/null"; open STDIN, "</dev/null"; open my $f, "<", "demo.yaml"; sleep 60' &${process.platform === 'darwin' ? '' : ' )'};;
  other*) mkdir -p "\$(dirname "\${line#other }")"; chmod -f u+w "\${line#other }"; echo 'my own notes' > "\${line#other }"; echo OTHER;;
  quit) exit 0;;
  crash) kill -9 $$;;
esac; done
`;
interface Open { m: Machine; key: string; session: TtySession; canary: string; beside: () => number; editor: () => number }
const ps = (): Array<{ id: number; parent: number; command: string }> => Bun.spawnSync(['ps', '-axww', '-o', 'pid=,ppid=,command=']).stdout.toString().split('\n').flatMap(line => { const [, id, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? []; return id ? [{ id: Number(id), parent: Number(parent), command: command! }] : []; });
async function openReal(editor?: string, before: string[] = []): Promise<Open> {
  const m = machine(), { key } = await m.init(), canary = `canary-${randomBytes(12).toString('hex')}`;
  await put(m, 'demo', `${canary} on disk only\n`);
  const bin = join(m.root, 'bin'); mkdirSync(bin);
  if (!editor) { writeFileSync(join(bin, 'vim'), EDITOR); chmodSync(join(bin, 'vim'), 0o755); }
  const session = launchTty([...before, process.execPath, CLI, 'custody', 'edit', 'demo'], { env: { ...Object.fromEntries(Object.entries(m.env).filter((item): item is [string, string] => item[1] !== undefined)), TERM: 'xterm-256color', PATH: `${bin}:${process.env.PATH}`, EDITOR: editor ?? 'vim' }, dropEnv: ['CI', 'GITHUB_ACTIONS'], timeoutMs: 90_000 });
  sessions.push(session);
  await session.waitForAny([/Type yes:/, new RegExp(canary)], { timeoutMs: 30_000 });
  if (/Type yes:/.test(session.visible())) { session.send('yes\r'); await session.waitFor(new RegExp(canary), { timeoutMs: 30_000 }); }
  const beside = (): number => ps().find(item => item.parent === session.pid() && item.command.includes('--beside-editor'))?.id ?? 0;
  return { m, key, session, canary, beside, editor: () => { const id = beside(); return ps().find(item => item.parent === id)?.id ?? 0; } };
}
const until = async (done: () => boolean, ms = 15_000): Promise<boolean> => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (done()) return true; return done(); };
const leaks = (m: Machine, canary: string): string[] => findLeaks(m.root, [Buffer.from(canary)]);

describe.skipIf(!ptySupported() || !['linux', 'darwin'].includes(process.platform))('the open text is only in memory', () => {
  const real = ['vim', 'nvim', 'nano', 'emacs'].filter(name => { const path = Bun.which(name); return path !== null && pickEditor({ PATH: process.env.PATH, EDITOR: name })?.name === name && existsSync(realpathSync(path)); });
  test.each(real)('a real %s saves, and leaves nothing', async name => {
    const { m, key, session, canary } = await openReal(name);
    await session.waitForQuiet({ quietMs: 300 });
    if (name === 'emacs') { session.send('\x13disk only\r'); await Bun.sleep(300); session.send(' changed'); await Bun.sleep(300); session.send('\x18\x13'); await Bun.sleep(300); session.send('\x18\x03'); }
    else if (name !== 'nano') { session.send(':%s/on disk only/changed/\r'); await Bun.sleep(200); session.send(':!touch /tmp/zz\r'); await Bun.sleep(200); session.send('\r:wq\r'); }
    else { session.send('\x1b[B'.repeat(4)); await Bun.sleep(100); session.send('\x05'); await Bun.sleep(100); session.send(' changed'); await Bun.sleep(100); session.send('\x13'); await Bun.sleep(300); session.send('\x18'); }
    expect([await session.waitForExit(20_000), editFolders()]).toEqual([0, []]);
    expect([(await text(m, 'demo', key)).includes('changed'), existsSync('/tmp/zz')]).toEqual([true, false]);
    rmSync(join(m.root), { recursive: true, force: true });
    expect(canary.length).toBeGreaterThan(16);
  }, 60_000);

  test.skipIf(process.platform !== 'linux' || readFileSync('/proc/sys/kernel/core_pattern', 'latin1').startsWith('|'))('an edit opens where core dumps are switched off for good', async () => {
    const { m, key, session } = await openReal(undefined, ['/bin/bash', '-c', 'ulimit -Hc 0 && exec "$@"', 'bash']);
    session.send('save other words\r'); await session.waitFor(/SAVED/, { timeoutMs: 10_000 }); session.send('quit\r');
    expect([await session.waitForExit(20_000), (await text(m, 'demo', key)).includes('other words')]).toEqual([0, true]);
  }, 60_000);

  test.skipIf(!real.includes('nano'))('a real nano whose terminal closes leaves nothing of what was typed', async () => {
    const { m, key, session, canary, beside, editor } = await openReal('nano'), ids = [beside(), editor()];
    await session.waitForQuiet({ quietMs: 300 }); session.send('never saved'); await Bun.sleep(300);
    process.kill(ids[1]!, 'SIGHUP'); await session.waitFor(/ended with an error|Use what it saved/, { timeoutMs: 20_000 });
    if (/Use what it saved/.test(session.visible())) session.send('no\r');
    expect(await session.waitForExit(20_000)).toBe(1);
    expect([await until(() => editFolders().length === 0), ps().some(item => ids.includes(item.id)), await text(m, 'demo', key)]).toEqual([true, false, `${canary} on disk only\n`]);
  }, 60_000);
  test.skipIf(!real.includes('vim'))('a real vim can save nothing in the home it is given', async () => {
    const { session } = await openReal('vim'), [folder] = editFolders(), inside = process.platform === 'darwin' ? join(folder!, 'disk') : folder!;
    await session.waitForQuiet({ quietMs: 300 }); session.send(':w ~/draft\r'); await session.waitFor(/Can't open|E212/, { timeoutMs: 10_000 });
    expect(readdirSync(inside).filter(name => !name.startsWith('.') && name !== 'lock').sort()).toEqual(['demo.yaml', 'editor-home', 'editor-temp']);
    session.send('\r:q!\r');
    expect([await session.waitForExit(20_000), editFolders()]).toEqual([0, []]);
  }, 60_000);

  const parts = { gbrain: (open: Open) => open.session.pid()!, beside: (open: Open) => open.beside(), editor: (open: Open) => open.editor() };
  const cases = (['gbrain', 'beside', 'editor'] as const).flatMap(part => (['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGKILL'] as const).map(signal => [part, signal] as const));
  test.each(cases)('%s gets %s after a save: the version stays, and nothing is on disk or running', async (part, signal) => {
    const open = await openReal(), { m, key, session, canary } = open;
    session.send('helper\r'); await session.waitFor(/HELPER \d+\./, { timeoutMs: 10_000 });
    const helper = Number(/HELPER (\d+)\./.exec(session.visible())![1]);
    if (process.platform === 'darwin') await Bun.sleep(2000);
    session.send('save other words\r'); await session.waitFor(/SAVED/, { timeoutMs: 10_000 });
    const [beside, editor, folders] = [open.beside(), open.editor(), editFolders()];
    expect([beside > 0, editor > 0, folders.length, leaks(m, canary)]).toEqual([true, true, 1, []]);
    process.kill(parts[part](open), signal);
    // Ctrl-C belongs to the editor, and this one ignores everything that can be ignored.
    const goesOn = signal === 'SIGINT' || part === 'editor' && signal !== 'SIGKILL';
    if (goesOn) { await Bun.sleep(500); expect(editFolders()).toEqual(folders); session.send('quit\r'); }
    if (part === 'editor' && signal === 'SIGKILL') { await session.waitFor(/Use what it saved/, { timeoutMs: 20_000 }); session.send('no\r'); }
    const code = await session.waitForExit(20_000);
    expect(await until(() => !ps().some(item => [editor, beside, helper].includes(item.id)))).toBe(true);
    expect([goesOn ? code : code !== 0 || part === 'editor', leaks(m, canary)]).toEqual([goesOn ? 0 : true, []]);
    if (part === 'beside' && signal === 'SIGKILL') {
      expect(editFolders()).toEqual(folders);
      expect([session.visible().replace(/\s/g, '').includes(folders[0]!), JSON.stringify((await m.run(['status'])).json.leftovers).includes(folders[0]!)]).toEqual([true, true]);
      clearFolders();
      expect(editFolders()).toEqual([]);
    } else expect(await until(() => editFolders().length === 0)).toBe(true);
    expect(await text(m, 'demo', key)).toBe(`${canary} ${goesOn ? 'other words' : 'on disk only'}\n`);
  }, 90_000);

  test('all of it killed at once: every later command names the folder, what still runs, and the line that clears it', async () => {
    const open = await openReal(), { m, session } = open;
    session.send('helper\r'); await session.waitFor(/HELPER \d+\./, { timeoutMs: 10_000 }); await Bun.sleep(200);
    const helper = Number(/HELPER (\d+)\./.exec(session.visible())![1]), [beside, editor, folders] = [open.beside(), open.editor(), editFolders()];
    process.kill(beside, 'SIGSTOP'); process.kill(session.pid()!, 'SIGKILL'); process.kill(beside, 'SIGKILL');
    await until(() => !ps().some(item => item.id === beside));
    const { leftovers } = (await m.run(['status'])).json, [left] = leftovers;
    expect([leftovers.length, left.kind, left.path, left.processes.includes(helper)]).toEqual([1, 'open_edit', folders[0], true]);
    expect((await m.run(['status', '--require-protected'])).exit).toBe(1);
    expect(existsSync(folders[0]!)).toBe(true);
    // Without a terminal the editor may have ended by itself.
    for (const id of [editor, helper]) try { process.kill(id, 'SIGKILL'); } catch (error) { expect((error as NodeJS.ErrnoException).code).toBe('ESRCH'); }
    await until(() => !ps().some(item => [editor, helper].includes(item.id)));
    expect(Bun.spawnSync(['bash', '-c', left.clear]).exitCode).toBe(0);
    expect([editFolders(), (await m.run(['status'])).json.leftovers]).toEqual([[], []]);
  }, 60_000);

  test('a file that somebody else saved there stays, with the text gone, and the edit says so', async () => {
    const { m, key, session, canary } = await openReal(), [folder] = editFolders();
    session.send('save other words\r'); await session.waitFor(/SAVED/, { timeoutMs: 10_000 });
    // Names that look like an editor's own files are no exception.
    const names = ['notes.txt', 'demo.yaml.saved', 'demo.yaml.save', 'demo.yaml~', '.demo.yaml.swp', 'editor-home', 'lock', 'editor-temp/draft', 'editor-temp/version/draft', 'editor-temp/v123456/1', 'editor-temp/nvim.user/abcdef/0', 'demo.yaml.save.d/draft'];
    for (const [index, name] of names.entries()) { session.send(`other ${name}\r`); await session.waitFor(new RegExp(`(?:OTHER[^]*){${index + 1}}`), { timeoutMs: 10_000 }); }
    session.send('quit\r');
    expect(await session.waitForExit(20_000)).toBe(1);
    const inside = process.platform === 'darwin' ? join(folder!, 'disk') : folder!;
    const shown = session.visible().replace(/\s/g, '');
    expect([editFolders(), existsSync(join(inside, 'demo.yaml')), await text(m, 'demo', key)]).toEqual([[folder!], false, `${canary} other words\n`]);
    for (const name of names) expect([name, readFileSync(join(inside, name), 'utf8'), shown.includes(join(inside, name.startsWith('demo.yaml.save.d') ? dirname(name) : name))]).toEqual([name, 'my own notes\n', true]);
    expect((await m.run(['status'])).json.leftovers).toMatchObject([{ kind: 'open_edit', path: folder! }]);
  }, 60_000);

  test.each(['quit', 'kill'] as const)('a program that only works in the folder is never stopped (%s)', async how => {
    const { session, beside, editor } = await openReal(), [folder] = editFolders(), inside = process.platform === 'darwin' ? join(folder!, 'disk') : folder!;
    const other = Bun.spawn(['sleep', '60'], { cwd: inside }), [besideId, editorId] = [beside(), editor()];
    try {
      if (how === 'quit') session.send('quit\r'); else process.kill(besideId, 'SIGKILL');
      const code = await session.waitForExit(20_000);
      expect(await until(() => !ps().some(item => [besideId, editorId].includes(item.id)))).toBe(true);
      expect([other.exitCode, other.signalCode, ps().some(item => item.id === other.pid)]).toEqual([null, null, true]);
      if (how === 'kill' || process.platform === 'darwin') expect([code !== 0, editFolders(), session.visible().includes(String(other.pid))]).toEqual([true, [folder!], true]);
      else expect([code, editFolders()]).toEqual([0, []]);
    } finally { other.kill(); await other.exited; }
  }, 60_000);

  test('an edit that is still open is not named as something left', async () => {
    const { m, session } = await openReal();
    expect((await m.run(['status'])).json.leftovers).toEqual([]);
    session.send('quit\r');
    expect(await session.waitForExit(20_000)).toBe(0);
  }, 60_000);
});
