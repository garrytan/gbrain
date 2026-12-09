import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/rust-addon-required.yml', import.meta.url), 'utf8');

test('Part 5 required native lanes enable the PostgreSQL arm before Bun starts', () => {
  for (const name of ['typed-belief-privacy', 'legacy-digest', 'legacy-secrets', 'legacy-product', 'reachable-historical']) {
    const line = workflow.split('\n').find(line => line.trimStart().startsWith(`lane part5-${name} `));
    expect(line, name).toBeDefined();
    expect(line, name).toContain('"$pg ');
  }
});
