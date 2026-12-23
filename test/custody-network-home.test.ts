/** Only the credential commands refuse a home on a network disk. Everything else works there as before. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts'), NETWORK = ['--preload', join(import.meta.dir, 'helpers', 'on-network-disk.ts')];
let root: string, home: string, notes: string;
function cli(disk: string[], input: string, ...args: string[]): { exit: number | null; out: string } {
  const done = spawnSync(process.execPath, ['--no-env-file', ...disk, CLI, ...args], { env: { PATH: process.env.PATH!, HOME: root, GBRAIN_HOME: home, XDG_CONFIG_HOME: join(root, 'config') }, cwd: root, input });
  return { exit: done.status, out: `${done.stdout}${done.stderr}` };
}
const works = (args: string[], says = '', input = ''): string => { const { exit, out } = cli(NETWORK, input, ...args); expect([args, exit, out.includes(says) || out]).toEqual([args, 0, true]); return out; };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'custody-network-')); home = join(root, 'home'); notes = join(root, 'notes');
  for (const folder of [home, notes]) mkdirSync(folder);
  writeFileSync(join(notes, 'harbour.md'), '---\ntitle: Harbour\ntype: note\n---\nThe lighthouse keeper counts seven boats.\n');
  for (const words of [['init'], ['config', 'user.email', 'a@example.com'], ['config', 'user.name', 'a'], ['add', '.'], ['commit', '-m', 'a note']]) spawnSync('git', ['-C', notes, ...words]);
  for (const args of [['init', '--pglite', '--no-embedding'], ['sources', 'add', 'notes', '--path', notes]]) { const done = cli([], '', ...args); if (done.exit !== 0) throw new Error(`${args.join(' ')}: ${done.out}`); }
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('an existing home on a network disk syncs, searches, writes, exports and backs up as before', () => {
  works(['sync', '--source', 'notes', '--no-embed']);
  works(['search', 'lighthouse keeper', '--source', 'notes'], 'harbour');
  works(['put', 'bridge'], '', '---\ntitle: Bridge\ntype: note\n---\nThe bridge opens at noon.\n');
  works(['get', 'bridge'], 'opens at noon');
  works(['export', '--dir', join(root, 'exported')]);
  works(['backup', 'create', '--output', join(root, 'brain.backup')]);
  expect(existsSync(join(root, 'brain.backup'))).toBe(true);
  works(['backup', 'restore', join(root, 'brain.backup'), '--into', join(root, 'restored')]);
  expect(cli(NETWORK, '', 'doctor', '--json').exit).toBe(cli([], '', 'doctor', '--json').exit);
}, 300_000);

test('there the credential commands refuse, say why and what to do, and write nothing', () => {
  const before = readdirSync(root), { exit, out } = cli(NETWORK, '', 'custody', 'init', '--recovery-out', join(root, 'r.key'), '--json');
  expect([exit, out.includes('custody_destination_unsafe'), out.includes('network_disk'), out.includes('Nothing was written'), out.includes('this computer\'s own disk')]).toEqual([2, true, true, true, true]);
  expect([readdirSync(root), readdirSync(join(home, '.gbrain')).filter(name => name.startsWith('custody'))]).toEqual([before, []]);
}, 60_000);
