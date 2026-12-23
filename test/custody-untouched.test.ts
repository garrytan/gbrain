/** No command writes, replaces or deletes the file that programs read, whatever it does and wherever it is killed. */
import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { __trustFoldersAboveForTest } from '../src/core/custody/native.ts';
import { cleanMachines, machine, owner, type Answer, type Machine } from './helpers/custody-home.ts';

afterEach(() => { __trustFoldersAboveForTest(null); cleanMachines(); });

interface Home { m: Machine; path: string; keyFile: string }
const native = (m: Machine): string => join(m.home, 'keys', 'demo');
function facts(path: string): unknown[] {
  const stat = lstatSync(path, { bigint: true });
  return [readFileSync(path, 'latin1'), stat.ino, stat.dev, stat.mode, stat.nlink, stat.uid, stat.gid, stat.mtimeNs, stat.ctimeNs, readdirSync(join(path, '..'))];
}
async function ok(m: Machine, args: string[], deps = {}): Promise<Answer> { const done = await m.run(args, deps); if (done.exit !== 0) throw new Error(`${args.join(' ')}: ${done.out}${done.err}`); return done; }
/** A credential that programs read from a file of their own, with an older version. */
async function home(values: string[]): Promise<Home> {
  const m = machine(), path = native(m); __trustFoldersAboveForTest(m.root);
  const { keyFile } = await m.init();
  mkdirSync(join(path, '..'), { mode: 0o700 });
  for (const value of values) {
    writeFileSync(`${path}.new`, value, { mode: 0o600 }); renameSync(`${path}.new`, path);
    if (value === values[0]) await ok(m, ['put', 'demo', '--type', 'secret_file', '--from-file', path, '--source', path]); else await ok(m, ['reload']);
  }
  return { m, path, keyFile };
}
const withKey = ({ keyFile }: Home): string[] => ['--recovery-key-file', keyFile];
const planned = async ({ m }: Home, args: string[]): Promise<string[]> => [...args, '--apply', '--expect', (await ok(m, args)).json.hash];
/** Everything that was moved aside, not yet restored. */
async function moved(h: Home): Promise<string[]> {
  await ok(h.m, ['init', '--start-over', '--use-existing', ...withKey(h)]);
  return ['restore', join(h.m.gbrain, (await ok(h.m, ['status'])).json.old_stores[0].name), ...withKey(h)];
}
const COMMANDS: Record<string, (h: Home) => Promise<string[]> | string[]> = {
  'put --replace --source': h => ['put', 'demo', '--type', 'secret_file', '--replace', '--accept-loss', '--from-file', h.path, '--source', h.path],
  'put --replace with another value': h => { const other = join(h.m.root, 'other'); writeFileSync(other, 'the third value', { mode: 0o600 }); return ['put', 'demo', '--type', 'secret_file', '--replace', '--accept-loss', '--from-file', other, '--source', h.path]; },
  'put --replace without --source': h => ['put', 'demo', '--type', 'secret_file', '--replace', '--accept-loss', '--from-file', h.path],
  'reload of a new version': h => { writeFileSync(`${h.path}.new`, 'the third value', { mode: 0o600 }); renameSync(`${h.path}.new`, h.path); return ['reload']; },
  'backup --out': h => ['backup', '--out', join(h.m.root, 'saved', 'one.age')],
  'backup --to-storage': h => { h.m.env.CUSTODY_TEST_STORAGE = join(h.m.root, 'storage'); mkdirSync(h.m.env.CUSTODY_TEST_STORAGE); return ['backup', '--to-storage']; },
  'get --out onto it': h => ['get', 'demo', ...withKey(h), '--previous', '--out', h.path],
  'recovery rotate': h => ['recovery', 'rotate', ...withKey(h), '--recovery-out', join(h.m.root, 'new-recovery.key')],
  'machine-key new': h => ['machine-key', 'new', ...withKey(h), '--machine-key', join(h.m.root, 'new-machine', 'key')],
  'init --start-over': h => ['init', '--start-over', '--use-existing', ...withKey(h)],
  'restore': async h => planned(h, await moved(h)),
  'restore --write-files': async h => planned(h, [...await moved(h), '--write-files', join(h.m.root, 'written')]),
  'accept': async h => { await ok(h.m, await planned(h, await moved(h))); return planned(h, ['accept', 'demo', '--owner-checked', ...withKey(h)]); },
  'remove': h => planned(h, ['remove', 'demo', '--accept-loss']),
};

test.each(Object.keys(COMMANDS))('%s leaves the file as it is, also when it is killed', async name => {
  const child = join(import.meta.dir, 'helpers', 'custody-kill-child.ts');
  async function once(step: number): Promise<{ steps: number; exit: number | null }> {
    const h = await home(name.startsWith('reload') ? ['the first value'] : ['the first value', 'the second value']), args = await COMMANDS[name]!(h), before = facts(h.path);
    const env = Object.fromEntries(Object.entries({ ...process.env, ...h.m.env }).filter((item): item is [string, string] => item[1] !== undefined));
    const done = spawnSync(process.execPath, [child, String(step), ...args, '--json'], { env }), said = done.stdout.toString();
    expect([step, facts(h.path)]).toEqual([step, before]);
    for (const next of [['status'], ['backup', '--out', join(h.m.root, 'later', 'one.age')]]) await h.m.run(next);
    expect([step, facts(h.path)]).toEqual([step, before]);
    cleanMachines();
    if (done.signal === 'SIGKILL') return { steps: step, exit: null };
    const { seen, exit } = JSON.parse(said.slice(said.lastIndexOf('{"seen"')));
    return { steps: seen, exit };
  }
  const { steps, exit } = await once(0);
  // Refused before anything is touched.
  expect([name, exit]).toEqual([name, name === 'get --out onto it' || name === 'put --replace with another value' ? 2 : 0]);
  for (let step = 1; step <= steps; step += Math.max(1, Math.floor(steps / 12))) expect([step, (await once(step)).exit]).toEqual([step, null]);
}, 240_000);

test('an edit of the description leaves the file as it is, and a value typed there is refused', async () => {
  const { m, path } = await home(['the first value']), before = facts(path);
  const type = (text: string) => ({ ...owner, open: async (_name: string, old: string | Uint8Array) => ({ end: 'closed' as const, text: Buffer.from(`${text}${Buffer.from(old as Uint8Array).toString()}`), why: null, left: { folder: null, processes: [] } }) });
  expect((await m.run(['edit', 'demo'], type('description: changed\n'))).exit).toBe(0);
  expect((await m.run(['edit', 'demo'], { ...type('value: another\n'), ask: async (question: string) => question.includes('Open the text again') ? 'no' : 'yes' })).json.code).toBe('custody_edit_invalid');
  expect(facts(path)).toEqual(before);
});
