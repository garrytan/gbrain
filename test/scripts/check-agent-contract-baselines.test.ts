/**
 * The checked-in per-rule baselines under scripts/agent-contract-baselines/
 * (for example scripts/agent-contract-baselines/stdio-inherit.tsv) match the
 * real tree, except for findings `bun run verify` only shows, so a change that
 * shrinks or grows a baseline row runs this lane.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expectCleanOrShown } from '../helpers/check-shown.ts';

const ROOT = resolve(import.meta.dir, '..', '..');

describe('agent-contract baselines', () => {
  test('scripts/check-agent-contract.ts finds nothing that blocks against the checked-in baselines', () => {
    expectCleanOrShown(['bun', join(ROOT, 'scripts', 'check-agent-contract.ts')]);
  }, 150_000);

  function expectWellFormed(baseline: string): void {
    const rows = readFileSync(join(ROOT, baseline), 'utf8')
      .split('\n').filter(line => line && !line.startsWith('#'));
    const paths = rows.map(row => row.split('\t')[0]);
    expect(new Set(paths).size).toBe(paths.length);
    for (const row of rows) expect(Number(row.split('\t')[1])).toBeGreaterThan(0);
  }

  test('stdio-inherit.tsv lists each file once with a positive count', () => {
    expectWellFormed('scripts/agent-contract-baselines/stdio-inherit.tsv');
  });

  test('hand-built-command.tsv lists each file once with a positive count', () => {
    expectWellFormed('scripts/agent-contract-baselines/hand-built-command.tsv');
  });

  test('marker-literal.tsv lists each file once with a positive count', () => {
    expectWellFormed('scripts/agent-contract-baselines/marker-literal.tsv');
  });
});
