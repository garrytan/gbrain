import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const master = '8c0b5c12a9f811c8eca1035b396b59d9e6ef72b2';

// Keep the entire pre-existing flag parser and its error strings, not a second
// implementation of flag behavior. Only the new --rust set entry may differ.
test('all non-Rust init flags and validation error bytes match pinned master', () => {
  const verified = Bun.spawnSync(['git', 'rev-parse', '--verify', `${master}^{commit}`], { cwd: root });
  expect(verified.exitCode).toBe(0);
  const tree = Bun.spawnSync(['git', 'ls-tree', master, '--', 'src/commands/init.ts'], { cwd: root });
  expect(tree.exitCode).toBe(0);
  expect(tree.stdout.toString()).toContain('src/commands/init.ts');
  const baseline = Bun.spawnSync(['git', 'show', `${master}:src/commands/init.ts`], { cwd: root });
  expect(baseline.exitCode).toBe(0);
  const current = readFileSync(resolve(root, 'src/commands/init.ts'), 'utf8');
  function parser(source: string): string {
    const start = source.indexOf('const INIT_BOOLEAN_FLAGS =');
    const end = source.indexOf('\n}', source.indexOf('function failInitFlag(', start)) + 2;
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end).replace("  '--rust',\n", '');
  }
  expect(parser(current)).toBe(parser(baseline.stdout.toString()));
});
