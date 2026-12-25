/** What the tests of a stopped, killed or failing `gbrain custody` command share: commands that end at one step, and the looks at what they leave. */
import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { cleanMachines, findLeaks, folderStorage, machine, piped, tree, type Answer, type Machine } from './custody-home.ts';
import { withEnv } from './with-env.ts';

// A restart can give a disk another number. So for every command here except the ones that are stopped or killed, each disk has another number than it had for them.
export const afterRestart = (path: string) => { const stat = statSync(path, { bigint: true }); stat.dev += 1n; return stat; };
export const CHILD = join(import.meta.dir, 'custody-stop-child.ts'), CLI = join(import.meta.dir, '..', '..', 'src', 'cli.ts');
export const CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
export const big = (label: string): Buffer => Buffer.from(`${label}\n`.repeat(Math.ceil(700_000 / (label.length + 1))));
export const values = [big('a synthetic secret line, number one'), big('a synthetic secret line, number two')];
export const environment = (m: Machine): Record<string, string> => Object.fromEntries(Object.entries({ ...process.env, ...m.env, NODE_ENV: undefined }).filter((item): item is [string, string] => item[1] !== undefined));
/** Files get no name until they are complete. `NAMED` is a disk that can't do that: keys still go there, readable secrets don't. */
export const PLAIN: string[] = [], NAMED = ['named'];
export const run = (m: Machine, how: string, which: number | string, args: string[], input: string, more: Record<string, string> = {}) => spawnSync(process.execPath, [CHILD, how, String(which), ...args], { env: { ...environment(m), ...more }, input });
/** A trial restore in a temporary folder of its own. */
export const confirmIn = (temporary: string, m: Machine, key: string, storage: string): Promise<Answer> => withEnv({ TMPDIR: temporary }, () => m.run(['recovery', 'confirm', '--recovery-key-stdin'], { ...piped(key), target: folderStorage(storage) }));
export const KILL = join(import.meta.dir, 'custody-kill-child.ts');
export const kill = (m: Machine, at: string, args: string[], input: string, disk = PLAIN, more: Record<string, string> = {}): { signal: string | null; steps: string[]; exit: number } => {
  // With no umask, a file that is created open and restricted afterwards would show.
  const done = spawnSync('bash', ['-c', 'umask 000; exec "$@"', 'bash', process.execPath, KILL, ...disk, at, ...args], { env: { ...environment(m), ...more }, input });
  return done.signal ? { signal: done.signal, steps: [], exit: -1 } : { signal: null, ...JSON.parse(done.stdout.toString()) };
};

/** A second machine that is about to restore two large files from a backup. `folder` is where they go. */
export async function ready(): Promise<{ m: Machine; key: string; folder: string; args: string[]; apply: () => Promise<string[]> }> {
  const a = machine(); const { key } = await a.init();
  for (const [at, value] of values.entries()) await a.run(['put', `file-${at}`, '--type', 'secret_file', '--stdin'], piped(value));
  const file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
  const m = machine(), folder = join(m.root, 'opened'), args = ['restore', file, '--recovery-key-stdin', '--write-files', folder];
  return { m, key, folder, args, apply: async () => [...args, '--apply', '--expect', (await m.run(args, piped(key))).json.hash] };
}
export const readable = (m: Machine): string[] => findLeaks(m.root, [Buffer.from('a synthetic secret line, number one'), Buffer.from('a synthetic secret line, number two')]);
/** The record of a restore that was cut short stays, so it has tests of its own. */
export const unfinished = (m: Machine): string[] => existsSync(join(m.gbrain, 'custody-unfinished')) ? readdirSync(join(m.gbrain, 'custody-unfinished')).filter(name => { const record = join(m.gbrain, 'custody-unfinished', name.replace(/(?:lock|made)$/, 'json')); return !existsSync(record) || !readFileSync(record, 'utf8').includes('"restore"'); }) : [];
export const cutShort = async (m: Machine): Promise<any[]> => (await m.run(['status'])).json.leftovers.filter((item: any) => item.kind === 'restore');
export const get = (m: Machine, id: string, key: string, out: string): Promise<Answer> => m.run(['get', id, '--recovery-key-stdin', '--out', out], piped(key));

/** Every file with readable text. Whatever the step, each is the owner's alone from the moment it has a name. */
export const found = (m: Machine): string[] => {
  const files = findLeaks(m.root, [Buffer.from('readable text of')]).sort();
  expect(files.map(path => (statSync(path).mode & 0o777).toString(8))).toEqual(files.map(() => '600'));
  return files;
};

/** Runs the line that gbrain prints for deleting `path`, exactly as it stands. It names nothing outside that path. */
export const followLine = async (m: Machine, path: string): Promise<void> => {
  const said = await m.text(['status']), line = (said.out + said.err).split('\n').flatMap(row => row.match(/\brm(?:dir)? (?:-r )?-- .*?(?=\. The encrypted copies stay|\. To stop|$)/g) ?? []).find(item => item.includes(path));
  if (!line) throw new Error(`No line deletes ${path}.`);
  expect(line.match(/\/[^\s']+/g)!.every(word => word.startsWith(path) || path.startsWith(`${word}/`))).toBe(true);
  expect(spawnSync('bash', ['-c', `cd / && ${line}`], { encoding: 'utf8' })).toMatchObject({ status: 0, stderr: '' });
  expect(existsSync(path)).toBe(false);
};
/** `status`, `doctor` and `list` name each thing that is left, and change nothing at all. */
export const named = async (m: Machine, left: Array<{ kind: string; path: string; keep?: string }>): Promise<void> => {
  const before = tree(m.root), all = (await m.run(['status'])).json;
  // `output` and `moved` say more about where the things came from. They are checked here and don't belong to the row.
  for (const { path, output, moved } of all.leftovers) { expect([typeof output, output?.startsWith('/') ?? true]).toEqual([output === undefined ? 'undefined' : 'string', true]); for (const item of moved ?? []) expect([existsSync(item.path), item.path.startsWith(`${path}/`), item.path.endsWith(`-${basename(item.was)}`)]).toEqual([true, true, true]); }
  expect(all.leftovers.filter((item: any) => item.kind !== 'restore').map(({ output, moved, ...item }: any) => item).toSorted((a: any, b: any) => a.path < b.path ? -1 : 1)).toEqual(left.map(item => ({ keep: null, ...item })).toSorted((a, b) => a.path < b.path ? -1 : 1));
  for (const command of ['status', 'list', 'doctor']) { const said = await m.text([command]); for (const { path } of left) expect([command, (said.out + said.err).includes(path)]).toEqual([command, true]); }
  expect(tree(m.root)).toBe(before);
};

/** A backup of two small files, and the recovery key that opens it. */
export const twoSmall = async (): Promise<{ key: string; bytes: Buffer }> => {
  const a = machine(); const { key } = await a.init();
  for (const id of ['one', 'two']) await a.run(['put', id, '--type', 'secret_file', '--stdin'], piped(`readable text of ${id}`));
  const file = join(a.root, 'o', 'b.age'); await a.run(['backup', '--out', file]);
  const bytes = readFileSync(file); cleanMachines();
  return { key, bytes };
};
/** The files that hold a private key, whole or cut off, each private from the moment it has a name. */
export const keyFiles = (m: Machine): string[] => {
  const files = findLeaks(m.root, [Buffer.from('AGE-SECRET-KEY-PQ-1')]).filter(path => /AGE-SECRET-KEY-PQ-1[A-Z0-9]{20}/.test(readFileSync(path, 'latin1'))).sort();
  expect(files.map(path => (statSync(path).mode & 0o777).toString(8))).toEqual(files.map(() => '600'));
  return files;
};
export const whole = (path: string): boolean => /^AGE-SECRET-KEY-[A-Z0-9-]+\n$/.test(readFileSync(path, 'latin1'));

/** On a disk without unnamed files a kill can leave a new key file empty. Nothing shows whose it is, so gbrain leaves it to the owner. */
export const bare = (path: string): { keep?: string } => statSync(path).size === 0 ? { keep: 'cut_off' } : {};
