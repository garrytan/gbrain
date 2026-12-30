/**
 * Two changes that each add a flag must merge in Git without a conflict in
 * cli-flag-registry.generated.ts, in either order, and the merged file must be
 * what the generator writes for both together. The registry here is made up,
 * so where each row lands never depends on the real command surface.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderRegistryModule } from '../scripts/generate-flag-registry.ts';
import { flagTable } from '../src/core/cli-flag-rows.ts';

type Table = Record<string, string[]>;
const names = ['access', 'doctor', 'embed', 'import', 'repair', 'serve', 'sources', 'sync'];
const base: Table = Object.fromEntries(names.map(name => [name, ['--brain', '--dry-run', '--help', '--json', '--source', '--yes']]));
const routes: Table = Object.fromEntries(names.map(name => [name, ['--brain']]));
type Change = Array<[command: string, flag: string]>;

function render(...changes: Change[]): string {
  const registry: Table = structuredClone(base);
  const routing: Table = structuredClone(routes);
  for (const [command, flag] of changes.flat()) {
    if (flag.startsWith('@')) (routing[command] ??= []).push(flag.slice(1));
    else (registry[command] ??= []).push(flag);
  }
  return renderRegistryModule(registry, routing);
}

const dir = mkdtempSync(join(tmpdir(), 'gbrain-flag-merge-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function gitMerge(ours: string, theirs: string): { conflicts: number | null; text: string } {
  const paths = [ours, render(), theirs].map((text, i) => { const path = join(dir, String(i)); writeFileSync(path, text); return path; });
  const r = spawnSync('git', ['merge-file', '-p', ...paths], { encoding: 'utf8' });
  return { conflicts: r.status, text: r.stdout };
}

describe('two changes that each add a flag', () => {
  const pairs: Array<[string, Change, Change]> = [
    ['neighbouring flags on one command', [['sync', '--since-alpha']], [['sync', '--since-beta']]],
    ['one flag each on neighbouring commands', [['serve', '--port']], [['sources', '--kind']]],
    ['a shared module reaching several commands', [['doctor', '--pace'], ['embed', '--pace'], ['sync', '--pace']], [['doctor', '--full'], ['sync', '--full']]],
    ['two new commands', [['think', '--help'], ['think', '@--brain']], [['whoami', '--help'], ['whoami', '@--brain']]],
  ];
  for (const [name, first, second] of pairs) {
    test(`${name}: merge in either order`, () => {
      for (const [ours, theirs] of [[first, second], [second, first]] as const) {
        const merged = gitMerge(render(ours), render(theirs));
        expect(merged.conflicts).toBe(0);
        expect(merged.text).toBe(render(first, second));
      }
    });
  }
});

describe('flagTable', () => {
  const rows = '\nsync --yes\n@sync --brain\nsync-status --json\nsync --all\n';

  test('reads one command\'s rows, sorted, whatever order they are written in', () => {
    const table = flagTable(rows, '');
    expect(table.sync).toEqual(['--all', '--yes']);
    expect(table['sync-status']).toEqual(['--json']);
    expect(Object.keys(table)).toEqual(['sync', 'sync-status']);
    expect(flagTable(rows, '@').sync).toEqual(['--brain']);
  });

  test('knows no other command, so an unknown one is not validated', () => {
    const table = flagTable(rows, '');
    for (const command of ['syn', '@sync', 'sync --yes', '']) expect(table[command]).toBeUndefined();
    expect('@sync' in table).toBe(false);
    expect('sync' in table).toBe(true);
  });
});
