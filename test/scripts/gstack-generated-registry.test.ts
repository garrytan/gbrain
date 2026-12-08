import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARTIFACTS } from '../../scripts/regen-all.ts';

const ROOT = join(import.meta.dir, '..', '..');
const registry = JSON.parse(readFileSync(join(ROOT, '.gstack/generated.json'), 'utf8')) as {
  entries: Array<{ id: string; command: string | null; outputs: string[]; inputs?: string[] }>;
};

describe('.gstack/generated.json', () => {
  test('registers the aggregate outputs a base merge rewrites, so a review carries across it', () => {
    const outputs = registry.entries.flatMap(e => e.outputs);
    for (const f of ['skills/skills.lock.json', 'src/core/skills/bundled-skills.generated.ts', 'llms.txt', 'llms-full.txt']) expect(outputs).toContain(f);
  });

  test('every entry runs the same command regen:all runs for that artifact', () => {
    const commands = new Set(ARTIFACTS.map(a => a.regen.join(' ')));
    for (const e of registry.entries) expect(commands.has(e.command ?? '')).toBe(true);
  });

  test('the append-only lock history is not registered, so a conflict on it is never resolved by taking one side', () => {
    expect(registry.entries.flatMap(e => e.outputs)).not.toContain('skills/skills.lock.history.json');
  });

  test('git tracks the registry', () => {
    const ignore = readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n');
    expect(ignore).toContain('!.gstack/generated.json');
  });
});
